import { randomUUID } from 'node:crypto'
import { CATEGORY_LABEL, type OutboundEvent, type OutboundWrite } from '../../src/lib/sourceTypes'
import type { Store } from '../store'
import type { SourceHub } from './sync'
import { SourceAuthError, SourceError, SourceRateLimited, SourceRequestError, type TaskSource } from './types'

/**
 * Writes to sources, kept on disk (data/outbox.json) until they're delivered
 * (docs/task-sources-design.md §7). Survives restarts, sleep and network drops; every write is
 * idempotent on the source's side (comments by clientRef = event id, transitions by target, links
 * by URL), so retrying is always safe.
 *
 * - Claude's comments (plan, summary) wait for your approval unless the source allows auto-posting;
 *   status changes, links and comments you wrote go straight out.
 * - Writes about the same task go out in order: one waits while an earlier one is still retrying.
 * - Transient failures back off (30s doubling to 1h) and give up after 10 tries; a request the source
 *   refuses as invalid fails at once; a refused token pauses the source's writes without counting.
 * - Ids of delivered and discarded writes are remembered, so a write derived again later (e.g. after
 *   a restart replays workflow history) isn't sent or asked about twice.
 */

/** What the outbox needs from the source manager. */
export type OutboxAccess = {
  open(sourceId: string): Promise<TaskSource>
  exists(sourceId: string): boolean
  autoPostComments(sourceId: string): boolean
  /** The token was refused: show it on the source, stop polling. */
  refused(sourceId: string, err: Error): void
  /** A status change or link went out: check the source again so what you see catches up. */
  changed?(sourceId: string): void
}

type OutboxFile = { events: OutboundEvent[]; doneIds: string[] }

const MAX_ATTEMPTS = 10
const BASE_BACKOFF_MS = 30_000
const MAX_BACKOFF_MS = 60 * 60_000
const AUTH_PAUSE_MS = 5 * 60_000
const DRAIN_EVERY_MS = 30_000
const DONE_IDS_KEPT = 2000

export type NewOutbound = OutboundWrite & {
  sourceId: string
  externalId: string
  key?: string
  taskId: string | null
  reason: string
}

export class Outbox {
  private events: OutboundEvent[]
  private doneIds: string[]
  private timer: ReturnType<typeof setInterval> | null = null
  private draining: Promise<void> | null = null
  private again = false

  constructor(
    private readonly store: Store,
    private readonly access: OutboxAccess,
    private readonly hub: SourceHub,
    private readonly now: () => number = Date.now,
  ) {
    const file = store.read<OutboxFile>('outbox', { events: [], doneIds: [] })
    this.events = file.events
    this.doneIds = file.doneIds
  }

  list(): OutboundEvent[] {
    return [...this.events]
  }

  start(): void {
    this.stop()
    this.timer = setInterval(() => void this.drain(), DRAIN_EVERY_MS)
    this.timer.unref?.()
    void this.drain()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Queues a write. `id` makes it idempotent: a write with an id already queued, delivered or
   * discarded is ignored (returns null). Comments Claude wrote need approval unless auto-posting.
   */
  enqueue(input: NewOutbound, opts: { id?: string; fromClaude?: boolean } = {}): OutboundEvent | null {
    const id = opts.id ?? randomUUID()
    if (this.doneIds.includes(id) || this.events.some((e) => e.id === id)) return null
    if (!this.access.exists(input.sourceId)) return null
    const needsApproval = input.kind === 'comment' && !!opts.fromClaude && !this.access.autoPostComments(input.sourceId)
    const event = {
      ...input,
      id,
      state: needsApproval ? 'awaiting_approval' : 'pending',
      attempts: 0,
      nextAttemptAt: this.now(),
      lastError: null,
      createdAt: this.now(),
    } as OutboundEvent
    this.events.push(event)
    this.save()
    if (event.state === 'pending') void this.drain()
    return event
  }

  /** Posts a comment that was waiting for you; `body` replaces Claude's text if you edited it. */
  approve(id: string, body?: string): void {
    const e = this.find(id)
    if (e.state !== 'awaiting_approval') return
    if (e.kind === 'comment' && body !== undefined && body.trim()) e.body = body.trim()
    e.state = 'pending'
    e.nextAttemptAt = this.now()
    this.save()
    void this.drain()
  }

  retry(id: string): void {
    const e = this.find(id)
    if (e.state !== 'failed') return
    Object.assign(e, { state: 'pending', attempts: 0, nextAttemptAt: this.now(), lastError: null })
    this.save()
    void this.drain()
  }

  discard(id: string): void {
    this.find(id)
    this.events = this.events.filter((e) => e.id !== id)
    this.remember(id)
    this.save()
  }

  /** A source was removed: its writes can't go anywhere. */
  dropSource(sourceId: string): void {
    const before = this.events.length
    this.events = this.events.filter((e) => e.sourceId !== sourceId)
    if (this.events.length !== before) this.save()
  }

  /** Sends every due write, one at a time; runs again if more arrived meanwhile. */
  drain(): Promise<void> {
    if (this.draining) {
      this.again = true
      return this.draining
    }
    this.draining = (async () => {
      do {
        this.again = false
        await this.drainOnce()
      } while (this.again)
    })().finally(() => {
      this.draining = null
    })
    return this.draining
  }

  private async drainOnce(): Promise<void> {
    const queue = [...this.events].sort((a, b) => a.createdAt - b.createdAt)
    const blocked = new Set<string>()
    for (const e of queue) {
      const task = `${e.sourceId}:${e.externalId}`
      if (e.state !== 'pending') continue
      // An earlier write about this task is still retrying: keep the order.
      if (blocked.has(task) || e.nextAttemptAt > this.now()) {
        blocked.add(task)
        continue
      }
      if (!this.events.includes(e)) continue // discarded meanwhile
      const delivered = await this.deliver(e)
      if (!delivered) blocked.add(task)
    }
  }

  private async deliver(e: OutboundEvent): Promise<boolean> {
    let what: string
    try {
      const source = await this.access.open(e.sourceId)
      what = await send(source, e)
    } catch (err) {
      this.failed(e, err)
      return false
    }
    this.events = this.events.filter((x) => x.id !== e.id)
    this.remember(e.id)
    this.save()
    if (e.kind !== 'comment') this.access.changed?.(e.sourceId)
    if (e.taskId) {
      this.hub.emitEffect({ target: 'tasks', kind: 'log', taskId: e.taskId, entry: { at: this.now(), kind: 'source', text: `${what} ${e.key ?? 'the ticket'}.` } })
    }
    return true
  }

  private failed(e: OutboundEvent, err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    e.lastError = message
    if (err instanceof SourceAuthError) {
      // Not this write's fault: wait for a new token without using up its tries.
      this.access.refused(e.sourceId, err)
      e.nextAttemptAt = this.now() + AUTH_PAUSE_MS
    } else if (err instanceof SourceRateLimited) {
      e.nextAttemptAt = this.now() + err.retryAfterMs
    } else if (err instanceof SourceRequestError) {
      e.state = 'failed'
    } else {
      e.attempts += 1
      if (e.attempts >= MAX_ATTEMPTS) e.state = 'failed'
      else e.nextAttemptAt = this.now() + Math.min(BASE_BACKOFF_MS * 2 ** (e.attempts - 1), MAX_BACKOFF_MS)
    }
    this.save()
  }

  private find(id: string): OutboundEvent {
    const e = this.events.find((x) => x.id === id)
    if (!e) throw new SourceError(404, 'That update was already sent or discarded')
    return e
  }

  private remember(id: string) {
    this.doneIds.push(id)
    if (this.doneIds.length > DONE_IDS_KEPT) this.doneIds = this.doneIds.slice(-DONE_IDS_KEPT)
  }

  private save() {
    this.store.write('outbox', { events: this.events, doneIds: this.doneIds } satisfies OutboxFile)
    this.hub.broadcast({ type: 'sources' })
  }
}

/** Sends one write; returns what happened, for the task's activity log. */
async function send(source: TaskSource, e: OutboundEvent): Promise<string> {
  const cap = source.capabilities
  switch (e.kind) {
    case 'comment':
      if (!cap.comments || !source.comment) return 'Skipped a comment (the tracker takes none) on'
      await source.comment(e.externalId, e.body.slice(0, cap.maxCommentLength), e.id)
      return `Posted ${e.reason.toLowerCase()} to`
    case 'transition':
      if (!cap.transitions.includes(e.to) || !source.transition) return `Couldn't set ${CATEGORY_LABEL[e.to]} (the tracker has no such status) on`
      await source.transition(e.externalId, e.to)
      return `Moved to ${CATEGORY_LABEL[e.to]}:`
    case 'link':
      if (cap.links && source.link) {
        await source.link(e.externalId, { url: e.url, title: e.title, kind: e.linkKind })
        return `Linked ${e.title} to`
      }
      if (cap.comments && source.comment) {
        await source.comment(e.externalId, `${e.title}\n${e.url}`, e.id)
        return `Posted the link ${e.title} to`
      }
      return 'Skipped a link (the tracker takes none) on'
  }
}
