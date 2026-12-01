import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DistributiveOmit, Effect, ServerEvent } from '../../src/lib/agentTypes'
import type { StatusCategory } from '../../src/lib/sourceTypes'
import { Store } from '../store'
import { Outbox, type NewOutbound } from './outbox'
import { SourceAuthError, SourceRequestError, SourceTransientError, type TaskSource } from './types'

/** A tracker that records writes; `failures` makes the next calls throw, in order. */
function fakeTracker(transitions: StatusCategory[] = ['todo', 'in_progress', 'in_review', 'done']) {
  const calls: string[] = []
  const failures: Error[] = []
  const maybeFail = () => {
    const err = failures.shift()
    if (err) throw err
  }
  const source: TaskSource = {
    kind: 'ttt',
    capabilities: { comments: true, transitions, links: true, maxCommentLength: 20 },
    me: async () => ({ id: 'u', name: 'U' }),
    listAssigned: async () => [],
    get: async () => null,
    listProjects: async () => [],
    comment: async (id, body, ref) => (maybeFail(), void calls.push(`comment ${id} ${ref} ${body}`)),
    transition: async (id, to) => (maybeFail(), void calls.push(`transition ${id} ${to}`)),
    link: async (id, l) => (maybeFail(), void calls.push(`link ${id} ${l.url}`)),
  }
  return { source, calls, failures }
}

let dir: string
let store: Store
let clock: number
let tracker: ReturnType<typeof fakeTracker>
let effects: DistributiveOmit<Effect, 'id'>[]
let refused: string[]
let changed: string[]
let autoPost: boolean
let outbox: Outbox

const hub = { emitEffect: (e: DistributiveOmit<Effect, 'id'>) => effects.push(e), broadcast: (_e: ServerEvent) => {} }
const make = () =>
  new Outbox(
    store,
    {
      open: async () => tracker.source,
      exists: (id) => id === 's1',
      autoPostComments: () => autoPost,
      refused: (id) => refused.push(id),
      changed: (id) => changed.push(id),
    },
    hub,
    () => clock,
  )

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-outbox-'))
  store = new Store(dir)
  clock = 1_000_000
  tracker = fakeTracker()
  effects = []
  refused = []
  changed = []
  autoPost = false
  outbox = make()
})
afterEach(() => {
  outbox.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

const on = (externalId = 'c1') => ({ sourceId: 's1', externalId, key: externalId.toUpperCase(), taskId: `t-${externalId}` })
const comment = (body: string, externalId = 'c1'): NewOutbound => ({ ...on(externalId), kind: 'comment', body, reason: 'Your update' })
const move = (to: StatusCategory, externalId = 'c1'): NewOutbound => ({ ...on(externalId), kind: 'transition', to, reason: 'Status' })

describe('outbox', () => {
  it('sends your writes straight away, clipped to the tracker limit, and logs them on the task', async () => {
    const e = outbox.enqueue(comment('A fairly long update that goes past twenty'))!
    await outbox.drain()
    expect(tracker.calls).toEqual([`comment c1 ${e.id} A fairly long update`])
    expect(outbox.list()).toEqual([])
    expect(effects).toEqual([{ target: 'tasks', kind: 'log', taskId: 't-c1', entry: { at: clock, kind: 'source', text: 'Posted your update to C1.' } }])
  })

  it("holds Claude's comments for your OK, unless the source auto-posts", async () => {
    const held = outbox.enqueue(comment('Plan text'), { fromClaude: true })!
    await outbox.drain()
    expect(held.state).toBe('awaiting_approval')
    expect(tracker.calls).toEqual([])

    outbox.approve(held.id, 'Edited plan')
    await outbox.drain()
    expect(tracker.calls).toEqual([`comment c1 ${held.id} Edited plan`])

    autoPost = true
    outbox.enqueue(comment('Summary'), { fromClaude: true })
    await outbox.drain()
    expect(tracker.calls).toHaveLength(2)
  })

  it('never queues the same write twice: queued, delivered or discarded', async () => {
    expect(outbox.enqueue(move('in_progress'), { id: 'run1:started' })).not.toBeNull()
    expect(outbox.enqueue(move('in_progress'), { id: 'run1:started' })).toBeNull()
    await outbox.drain()
    expect(outbox.enqueue(move('in_progress'), { id: 'run1:started' })).toBeNull()

    const plan = outbox.enqueue(comment('Plan'), { id: 'run1:plan', fromClaude: true })!
    outbox.discard(plan.id)
    expect(outbox.enqueue(comment('Plan'), { id: 'run1:plan', fromClaude: true })).toBeNull()
    // Remembered across restarts, too.
    expect(make().enqueue(move('in_progress'), { id: 'run1:started' })).toBeNull()
    expect(tracker.calls).toEqual(['transition c1 in_progress'])
    expect(changed).toEqual(['s1']) // a status change makes the source check again; comments don't
    expect(outbox.enqueue({ ...move('done'), sourceId: 'removed' })).toBeNull()
  })

  it('backs off on transient failures, keeps writes about one task in order, and lets others through', async () => {
    tracker.failures.push(new SourceTransientError('offline'))
    const first = outbox.enqueue(move('in_review'))!
    outbox.enqueue(comment('After the move'))
    outbox.enqueue(move('done', 'c2'))
    await outbox.drain()
    expect(first).toMatchObject({ attempts: 1, lastError: 'offline', nextAttemptAt: clock + 30_000 })
    expect(tracker.calls).toEqual(['transition c2 done'])

    await outbox.drain() // not due yet
    expect(tracker.calls).toHaveLength(1)
    clock += 30_000
    await outbox.drain()
    expect(tracker.calls.slice(1)).toEqual(['transition c1 in_review', expect.stringMatching(/^comment c1 .* After the move$/)])
  })

  it('gives up after 10 tries or at once on an invalid request, and can retry', async () => {
    for (let i = 0; i < 10; i++) tracker.failures.push(new SourceTransientError('down'))
    const e = outbox.enqueue(move('done'))!
    for (let i = 0; i < 10; i++) {
      await outbox.drain()
      clock += 60 * 60_000
    }
    expect(e).toMatchObject({ state: 'failed', attempts: 10 })

    outbox.retry(e.id)
    await outbox.drain()
    expect(tracker.calls).toEqual(['transition c1 done'])

    tracker.failures.push(new SourceRequestError("This token doesn't have the write scope"))
    const bad = outbox.enqueue(comment('Hi'))!
    await outbox.drain()
    expect(bad).toMatchObject({ state: 'failed', attempts: 0, lastError: "This token doesn't have the write scope" })
  })

  it('pauses on a refused token without using up tries', async () => {
    tracker.failures.push(new SourceAuthError('revoked'))
    const e = outbox.enqueue(move('done'))!
    await outbox.drain()
    expect(refused).toEqual(['s1'])
    expect(e).toMatchObject({ state: 'pending', attempts: 0, nextAttemptAt: clock + 5 * 60_000 })
  })

  it("skips statuses the tracker doesn't have, and survives restarts", async () => {
    tracker = fakeTracker(['todo', 'done'])
    outbox.enqueue(move('in_review'))
    await outbox.drain()
    expect(tracker.calls).toEqual([])
    expect(effects[0]).toMatchObject({ entry: { text: "Couldn't set In review (the tracker has no such status) on C1." } })

    const held = outbox.enqueue(comment('Later'), { fromClaude: true })!
    const again = make()
    expect(again.list().map((e) => e.id)).toEqual([held.id])
    again.dropSource('s1')
    expect(again.list()).toEqual([])
  })
})
