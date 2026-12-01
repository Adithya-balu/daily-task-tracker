import { randomUUID } from 'node:crypto'
import type { DistributiveOmit, Effect, ServerEvent } from '../../src/lib/agentTypes'
import {
  remoteSnapshot,
  type ExternalComment,
  type ExternalTask,
  type InboxItem,
  type SourceKind,
  type SourceSummary,
} from '../../src/lib/sourceTypes'
import type { Store } from '../store'
import { createTttSource, normaliseBaseUrl } from './ttt'
import {
  SourceAuthError,
  SourceError,
  SourceRateLimited,
  SourceRequestError,
  secretAccount,
  type SecretStore,
  type SourceConfig,
  type TaskSource,
} from './types'

/**
 * Keeps each connected source in step with Daily Focus (docs/task-sources-design.md §6).
 *
 * - data/sources.json: the sources (no tokens; those are in the SecretStore).
 * - data/sourceItems.json: a mirror of what's assigned to you in each source. Items not yet on
 *   your board are the inbox; "Add to Today" creates a linked task and records its id here.
 *
 * Only tasks already on your board are changed, through effects the browser applies (the same
 * route Claude runs use): `remote` when the source's fields change, `remoteDone` when it was
 * finished there, `detach` when it's no longer assigned to you. Notes, plan and anything else
 * local are never touched, and nothing is sent to the source here.
 */

type StoredItem = { task: ExternalTask; taskId: string | null; dismissed: boolean }
type ItemMap = Record<string, Record<string, StoredItem>>

export type SourceFactory = (cfg: SourceConfig, token: string) => TaskSource

const DEFAULT_FACTORIES: Record<SourceKind, SourceFactory> = {
  ttt: (cfg, token) => createTttSource({ baseUrl: cfg.baseUrl, token }),
}

export const DEFAULT_POLL_SECONDS = 60
const MIN_POLL_SECONDS = 30
const MAX_BACKOFF_MS = 15 * 60_000

export { SourceError }

/** How many recent comments go into a workflow's prompt, and how much of each. */
const PROMPT_COMMENTS = 10
const PROMPT_COMMENT_CHARS = 2000

export type SourceHub = {
  emitEffect(effect: DistributiveOmit<Effect, 'id'>): void
  broadcast(event: ServerEvent): void
}

export class SourceManager {
  private configs: SourceConfig[]
  private items: ItemMap
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private failures = new Map<string, number>()
  private running = new Map<string, Promise<SourceSummary>>()
  private stopped = false
  private outbox: { dropSource(sourceId: string): void } | null = null

  constructor(
    private readonly store: Store,
    private readonly hub: SourceHub,
    private readonly secrets: SecretStore,
    private readonly factories: Record<SourceKind, SourceFactory> = DEFAULT_FACTORIES,
    private readonly now: () => number = Date.now,
  ) {
    this.configs = store.read<SourceConfig[]>('sources', [])
    this.items = store.read<ItemMap>('sourceItems', {})
  }

  // ---- reading ----

  summaries(): SourceSummary[] {
    return this.configs.map(summary)
  }

  /** Tasks assigned to you that aren't on your board yet and weren't dismissed, soonest due first. */
  inbox(): InboxItem[] {
    const out: InboxItem[] = []
    for (const cfg of this.configs) {
      for (const item of Object.values(this.items[cfg.id] ?? {})) {
        if (!item.taskId && !item.dismissed) out.push({ sourceId: cfg.id, kind: cfg.kind, ...item })
      }
    }
    return out.sort((a, b) => (a.task.dueDate ?? '9999').localeCompare(b.task.dueDate ?? '9999'))
  }

  /** The outbox sending this manager's writes; told when a source is removed. */
  attachOutbox(outbox: { dropSource(sourceId: string): void }): void {
    this.outbox = outbox
  }

  // ---- for the outbox ----

  exists(id: string): boolean {
    return this.configs.some((c) => c.id === id)
  }

  autoPostComments(id: string): boolean {
    return this.configs.find((c) => c.id === id)?.autoPostComments ?? false
  }

  /** An adapter for writing; throws SourceAuthError when no token is saved. */
  async openSource(id: string): Promise<TaskSource> {
    const cfg = this.config(id)
    return this.open(cfg, await this.token(cfg))
  }

  /** A write found the token refused: same as a refused sync. */
  refused(id: string, err: Error): void {
    const cfg = this.configs.find((c) => c.id === id)
    if (!cfg || cfg.status === 'auth_error') return
    this.recordFailure(cfg, err)
    this.clearTimer(id)
    this.saveConfigs()
    this.changed()
  }

  /** Recent comments by people (apps' own posts left out), oldest first, for a workflow prompt. */
  async recentComments(id: string, externalId: string): Promise<ExternalComment[]> {
    const source = await this.openSource(id)
    if (!source.listComments) return []
    const comments = (await source.listComments(externalId)).filter((c) => !c.via)
    return comments.slice(-PROMPT_COMMENTS).map((c) => ({ ...c, body: c.body.slice(0, PROMPT_COMMENT_CHARS) }))
  }

  // ---- lifecycle ----

  /** Starts polling every enabled source; the first sync runs straight away. */
  start(): void {
    this.stopped = false
    for (const cfg of this.configs) if (cfg.enabled && cfg.status !== 'auth_error') this.schedule(cfg.id, 0)
  }

  stop(): void {
    this.stopped = true
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }

  // ---- managing sources ----

  /** Checks the address and token by asking who they belong to, then saves the source. */
  async add(input: { kind: SourceKind; name: string; baseUrl: string; token: string; pollSeconds?: number }): Promise<SourceSummary> {
    if (!this.factories[input.kind]) throw new SourceError(400, `Unknown source kind: ${input.kind}`)
    const token = input.token.trim()
    if (!token) throw new SourceError(400, 'Paste an access token')
    const cfg: SourceConfig = {
      id: randomUUID(),
      kind: input.kind,
      name: input.name.trim() || 'Team Task Tracker',
      baseUrl: this.checkedUrl(input.baseUrl),
      enabled: true,
      pollSeconds: clampPoll(input.pollSeconds),
      account: null,
      status: 'never',
      lastSyncAt: null,
      lastError: null,
      autoPostComments: false,
      createdAt: this.now(),
    }
    cfg.account = await this.checkConnection(cfg, token)
    cfg.status = 'ok'
    await this.secrets.set(secretAccount(cfg.id), token)
    this.configs.push(cfg)
    this.saveConfigs()
    this.schedule(cfg.id, 0)
    return summary(cfg)
  }

  /** Changes settings; a new address or token is checked before anything is saved. */
  async update(
    id: string,
    patch: {
      name?: string
      baseUrl?: string
      token?: string
      enabled?: boolean
      pollSeconds?: number
      autoPostComments?: boolean
    },
  ): Promise<SourceSummary> {
    const cfg = this.config(id)
    const next: SourceConfig = { ...cfg }
    if (patch.name !== undefined) next.name = patch.name.trim() || cfg.name
    if (patch.baseUrl !== undefined) next.baseUrl = this.checkedUrl(patch.baseUrl)
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.pollSeconds !== undefined) next.pollSeconds = clampPoll(patch.pollSeconds)
    if (patch.autoPostComments !== undefined) next.autoPostComments = patch.autoPostComments

    const token = patch.token?.trim()
    if (token || next.baseUrl !== cfg.baseUrl) {
      const useToken = token || (await this.token(cfg))
      next.account = await this.checkConnection(next, useToken)
      next.status = 'ok'
      next.lastError = null
      if (token) await this.secrets.set(secretAccount(id), token)
    }
    Object.assign(cfg, next)
    this.saveConfigs()
    this.clearTimer(id)
    if (cfg.enabled && cfg.status !== 'auth_error') this.schedule(id, 0)
    return summary(cfg)
  }

  /** Forgets the source and its token. Tasks already on your board stay, marked as no longer synced. */
  async remove(id: string): Promise<void> {
    this.config(id)
    this.clearTimer(id)
    for (const item of Object.values(this.items[id] ?? {})) {
      if (item.taskId) this.hub.emitEffect({ target: 'tasks', kind: 'detach', taskId: item.taskId })
    }
    delete this.items[id]
    this.outbox?.dropSource(id)
    this.configs = this.configs.filter((c) => c.id !== id)
    this.saveConfigs()
    this.saveItems()
    await this.secrets.delete(secretAccount(id))
    this.changed()
  }

  async test(id: string): Promise<SourceSummary> {
    const cfg = this.config(id)
    try {
      cfg.account = await this.checkConnection(cfg, await this.token(cfg))
      const wasRefused = cfg.status === 'auth_error'
      cfg.status = 'ok'
      cfg.lastError = null
      // Polling stopped when the token was refused; it works again, so pick it back up.
      if (wasRefused && cfg.enabled) this.schedule(id, 0)
    } catch (err) {
      this.recordFailure(cfg, err)
      throw err
    } finally {
      this.saveConfigs()
      this.changed()
    }
    return summary(cfg)
  }

  async listProjects(id: string) {
    const cfg = this.config(id)
    return this.open(cfg, await this.token(cfg)).listProjects()
  }

  // ---- inbox ----

  /** The browser added this item to Today as task `taskId`. */
  accept(sourceId: string, externalId: string, taskId: string): void {
    const item = this.item(sourceId, externalId)
    item.taskId = taskId
    item.dismissed = false
    this.saveItems()
    this.changed()
  }

  /** Hides an item from the inbox until it's assigned to you again. */
  dismiss(sourceId: string, externalId: string): void {
    this.item(sourceId, externalId).dismissed = true
    this.saveItems()
    this.changed()
  }

  // ---- syncing ----

  /** Syncs one source now (one at a time per source); also what the timer calls. */
  sync(id: string): Promise<SourceSummary> {
    const already = this.running.get(id)
    if (already) return already
    const run = this.syncOnce(id).finally(() => this.running.delete(id))
    this.running.set(id, run)
    return run
  }

  private async syncOnce(id: string): Promise<SourceSummary> {
    const cfg = this.config(id)
    this.clearTimer(id)
    let delay = cfg.pollSeconds * 1000
    try {
      const source = this.open(cfg, await this.token(cfg))
      const assigned = await source.listAssigned()
      const known = this.items[id] ?? {}
      const next: Record<string, StoredItem> = {}
      const effects: DistributiveOmit<Effect, 'id'>[] = []

      for (const task of assigned) {
        const prev = known[task.externalId]
        next[task.externalId] = { task, taskId: prev?.taskId ?? null, dismissed: prev?.dismissed ?? false }
        if (prev?.taskId && prev.task.updatedAt !== task.updatedAt) {
          effects.push({ target: 'tasks', kind: 'remote', taskId: prev.taskId, remote: remoteSnapshot(task) })
        }
      }
      // Gone from the list: finished there, given to someone else, or deleted. Only linked tasks
      // need telling, and the source says which it was.
      for (const [externalId, prev] of Object.entries(known)) {
        if (next[externalId] || !prev.taskId) continue
        const now = await source.get(externalId)
        if (now?.statusCategory === 'done') {
          effects.push({ target: 'tasks', kind: 'remoteDone', taskId: prev.taskId, remote: remoteSnapshot(now) })
        } else {
          effects.push({ target: 'tasks', kind: 'detach', taskId: prev.taskId, ...(now ? { remote: remoteSnapshot(now) } : {}) })
        }
      }

      // Only now that every call has succeeded: a failure part-way leaves the mirror as it was.
      this.items[id] = next
      this.saveItems()
      for (const e of effects) this.hub.emitEffect(e)
      cfg.status = 'ok'
      cfg.lastSyncAt = this.now()
      cfg.lastError = null
      this.failures.delete(id)
    } catch (err) {
      delay = this.recordFailure(cfg, err)
    }
    this.saveConfigs()
    this.changed()
    if (cfg.enabled && cfg.status !== 'auth_error') this.schedule(id, delay)
    return summary(cfg)
  }

  /** Records why a call failed; returns how long to wait before trying again. */
  private recordFailure(cfg: SourceConfig, err: unknown): number {
    const message = err instanceof Error ? err.message : String(err)
    cfg.lastError = message
    if (err instanceof SourceAuthError) {
      // Polling stops until the token is replaced, tested or synced by hand.
      cfg.status = 'auth_error'
      return 0
    }
    cfg.status = 'error'
    if (err instanceof SourceRateLimited) return Math.max(err.retryAfterMs, cfg.pollSeconds * 1000)
    const n = (this.failures.get(cfg.id) ?? 0) + 1
    this.failures.set(cfg.id, n)
    return Math.min(cfg.pollSeconds * 1000 * 2 ** n, MAX_BACKOFF_MS)
  }

  // ---- helpers ----

  private schedule(id: string, delayMs: number) {
    if (this.stopped) return
    this.clearTimer(id)
    const timer = setTimeout(() => {
      this.timers.delete(id)
      void this.sync(id).catch(() => {})
    }, delayMs)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  private clearTimer(id: string) {
    const t = this.timers.get(id)
    if (t) clearTimeout(t)
    this.timers.delete(id)
  }

  private config(id: string): SourceConfig {
    const cfg = this.configs.find((c) => c.id === id)
    if (!cfg) throw new SourceError(404, 'No such source')
    return cfg
  }

  private item(sourceId: string, externalId: string): StoredItem {
    const item = this.items[sourceId]?.[externalId]
    if (!item) throw new SourceError(404, 'That task is no longer assigned to you')
    return item
  }

  private checkedUrl(raw: string) {
    try {
      return normaliseBaseUrl(raw)
    } catch (err) {
      throw new SourceError(400, err instanceof Error ? err.message : String(err))
    }
  }

  private async token(cfg: SourceConfig): Promise<string> {
    const token = await this.secrets.get(secretAccount(cfg.id))
    if (!token) throw new SourceAuthError('No token saved for this source; paste one in Connections')
    return token
  }

  private open(cfg: SourceConfig, token: string): TaskSource {
    return this.factories[cfg.kind](cfg, token)
  }

  private async checkConnection(cfg: SourceConfig, token: string) {
    try {
      return await this.open(cfg, token).me()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof SourceAuthError) throw new SourceError(400, `The token was refused: ${message}`)
      if (err instanceof SourceRequestError) throw new SourceError(400, message)
      throw new SourceError(502, message)
    }
  }

  private saveConfigs() {
    this.store.write('sources', this.configs)
  }

  private saveItems() {
    this.store.write('sourceItems', this.items)
  }

  private changed() {
    this.hub.broadcast({ type: 'sources' })
  }
}

function summary(cfg: SourceConfig): SourceSummary {
  const { id, kind, name, baseUrl, enabled, pollSeconds, account, status, lastSyncAt, lastError } = cfg
  return { id, kind, name, baseUrl, enabled, pollSeconds, account, status, lastSyncAt, lastError, autoPostComments: cfg.autoPostComments ?? false }
}

function clampPoll(seconds: number | undefined) {
  const n = Math.round(Number(seconds) || DEFAULT_POLL_SECONDS)
  return Math.min(3600, Math.max(MIN_POLL_SECONDS, n))
}
