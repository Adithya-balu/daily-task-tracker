import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DistributiveOmit, Effect, ServerEvent } from '../../src/lib/agentTypes'
import type { ExternalTask } from '../../src/lib/sourceTypes'
import { Store } from '../store'
import { memorySecrets } from './keychain'
import { SourceManager } from './sync'
import { SourceAuthError, SourceTransientError, secretAccount, type TaskSource } from './types'

/** An in-memory tracker: `assigned` is what /me/tasks returns, `all` what get() can still see. */
function fakeTracker() {
  const state = {
    token: 'good-token',
    assigned: [] as ExternalTask[],
    all: new Map<string, ExternalTask>(),
    failNext: null as Error | null,
    failGet: null as Error | null,
  }
  const make = (token: string): TaskSource => {
    const guard = () => {
      if (token !== state.token) throw new SourceAuthError('This token is invalid, expired or revoked')
      if (state.failNext) {
        const err = state.failNext
        state.failNext = null
        throw err
      }
    }
    return {
      kind: 'ttt',
      capabilities: { comments: true, transitions: [], links: true, maxCommentLength: 5000 },
      me: async () => (guard(), { id: 'u1', name: 'Adithya' }),
      listAssigned: async () => (guard(), state.assigned.map((t) => ({ ...t }))),
      get: async (id) => {
        guard()
        if (state.failGet) throw state.failGet
        return state.all.get(id) ?? null
      },
      listProjects: async () => (guard(), [{ id: 'p1', name: 'Payments' }]),
    }
  }
  return { state, make }
}

const task = (id: string, over: Partial<ExternalTask> = {}): ExternalTask => ({
  externalId: id,
  key: `PAY-${id}`,
  url: `https://tasks.example.com/c/${id}`,
  title: `Task ${id}`,
  description: '',
  statusCategory: 'todo',
  statusName: 'To Do',
  labels: [],
  remoteProject: { id: 'p1', name: 'Payments' },
  updatedAt: '2026-11-01T00:00:00Z',
  ...over,
})

let dir: string
let store: Store
let effects: DistributiveOmit<Effect, 'id'>[]
let events: ServerEvent[]
let tracker: ReturnType<typeof fakeTracker>
let secrets: ReturnType<typeof memorySecrets>
let manager: SourceManager

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-sources-'))
  store = new Store(dir)
  effects = []
  events = []
  tracker = fakeTracker()
  secrets = memorySecrets()
  manager = new SourceManager(
    store,
    { emitEffect: (e) => effects.push(e), broadcast: (e) => events.push(e) },
    secrets,
    { ttt: (_cfg, token) => tracker.make(token) },
    () => 1_000,
  )
})
afterEach(() => {
  manager.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Puts tasks in the tracker: assigned ones are listed and visible. */
function assign(...tasks: ExternalTask[]) {
  tracker.state.assigned = tasks
  for (const t of tasks) tracker.state.all.set(t.externalId, t)
}

async function connected() {
  const s = await manager.add({ kind: 'ttt', name: 'Work TTT', baseUrl: 'https://tasks.example.com/', token: 'good-token' })
  manager.stop() // drive syncs by hand
  return s
}

describe('connecting a source', () => {
  it('checks the token, keeps it out of data/, and reports who it belongs to', async () => {
    const s = await connected()
    expect(s).toMatchObject({ name: 'Work TTT', baseUrl: 'https://tasks.example.com', account: { name: 'Adithya' }, status: 'ok', enabled: true, pollSeconds: 60 })
    expect(await secrets.get(secretAccount(s.id))).toBe('good-token')
    const onDisk = fs.readFileSync(path.join(dir, 'data', 'sources.json'), 'utf8')
    expect(onDisk).not.toContain('good-token')
    expect(manager.summaries()[0]).not.toHaveProperty('token')
  })

  it('refuses a bad token or address without saving anything', async () => {
    await expect(manager.add({ kind: 'ttt', name: '', baseUrl: 'https://x.com', token: 'wrong' })).rejects.toThrow(/token was refused/)
    await expect(manager.add({ kind: 'ttt', name: '', baseUrl: 'http://tasks.example.com', token: 'good-token' })).rejects.toThrow(/https/)
    await expect(manager.add({ kind: 'ttt', name: '', baseUrl: 'https://x.com', token: '  ' })).rejects.toThrow(/Paste an access token/)
    expect(manager.summaries()).toEqual([])
    expect(secrets.all().size).toBe(0)
  })

  it('replaces a token only after checking it', async () => {
    const s = await connected()
    await expect(manager.update(s.id, { token: 'wrong' })).rejects.toThrow(/refused/)
    expect(await secrets.get(secretAccount(s.id))).toBe('good-token')
    tracker.state.token = 'new-token'
    await manager.update(s.id, { token: 'new-token', name: 'Renamed' })
    expect(await secrets.get(secretAccount(s.id))).toBe('new-token')
    expect(manager.summaries()[0].name).toBe('Renamed')
  })
})

describe('syncing', () => {
  it('fills the inbox, soonest due first, and leaves accepted and dismissed items out', async () => {
    const s = await connected()
    assign(task('1', { dueDate: '2026-12-10' }), task('2', { dueDate: '2026-12-01' }), task('3'))
    await manager.sync(s.id)
    expect(manager.inbox().map((i) => i.task.externalId)).toEqual(['2', '1', '3'])
    expect(events.some((e) => e.type === 'sources')).toBe(true)

    manager.accept(s.id, '2', 'local-2')
    manager.dismiss(s.id, '3')
    await manager.sync(s.id)
    expect(manager.inbox().map((i) => i.task.externalId)).toEqual(['1'])
    expect(effects).toEqual([])
    expect(() => manager.accept(s.id, 'nope', 'x')).toThrow(/no longer assigned/)
  })

  it('tells linked tasks about changes, and ignores changes to tasks still in the inbox', async () => {
    const s = await connected()
    assign(task('1'), task('2'))
    await manager.sync(s.id)
    manager.accept(s.id, '1', 'local-1')

    assign(task('1', { title: 'Renamed', statusCategory: 'in_review', statusName: 'Review', updatedAt: '2026-11-02T00:00:00Z' }), task('2', { title: 'Also renamed', updatedAt: '2026-11-02T00:00:00Z' }))
    await manager.sync(s.id)
    expect(effects).toEqual([
      {
        target: 'tasks',
        kind: 'remote',
        taskId: 'local-1',
        remote: expect.objectContaining({ title: 'Renamed', statusCategory: 'in_review', statusName: 'Review' }),
      },
    ])
    expect(manager.inbox()[0].task.title).toBe('Also renamed')

    effects = []
    await manager.sync(s.id) // nothing changed
    expect(effects).toEqual([])
  })

  it('says why a linked task left the list: done there, reassigned, or gone', async () => {
    const s = await connected()
    assign(task('done'), task('moved'), task('gone'), task('unlinked'))
    await manager.sync(s.id)
    for (const id of ['done', 'moved', 'gone']) manager.accept(s.id, id, `local-${id}`)

    tracker.state.assigned = []
    tracker.state.all.set('done', task('done', { statusCategory: 'done', statusName: 'Done' }))
    tracker.state.all.set('moved', task('moved', { statusName: 'In Progress', statusCategory: 'in_progress' }))
    tracker.state.all.delete('gone')
    await manager.sync(s.id)

    expect(effects).toEqual([
      { target: 'tasks', kind: 'remoteDone', taskId: 'local-done', remote: expect.objectContaining({ statusCategory: 'done' }) },
      { target: 'tasks', kind: 'detach', taskId: 'local-moved', remote: expect.objectContaining({ statusName: 'In Progress' }) },
      { target: 'tasks', kind: 'detach', taskId: 'local-gone' },
    ])
    expect(manager.inbox()).toEqual([])
  })

  it('changes nothing when a call fails part-way, and backs off', async () => {
    const s = await connected()
    assign(task('1'))
    await manager.sync(s.id)
    manager.accept(s.id, '1', 'local-1')

    tracker.state.assigned = []
    tracker.state.failGet = new SourceTransientError("Can't reach tasks.example.com")
    const failed = await manager.sync(s.id)
    expect(failed).toMatchObject({ status: 'error', lastError: "Can't reach tasks.example.com" })
    expect(effects).toEqual([])

    tracker.state.failGet = null
    await manager.sync(s.id)
    expect(effects.map((e) => e.kind)).toEqual(['detach'])
  })

  it('stops polling when the token is refused, until it works again', async () => {
    const s = await connected()
    tracker.state.token = 'rotated'
    const refused = await manager.sync(s.id)
    expect(refused).toMatchObject({ status: 'auth_error', lastError: 'This token is invalid, expired or revoked' })

    tracker.state.token = 'good-token'
    expect(await manager.test(s.id)).toMatchObject({ status: 'ok', lastError: null })
  })

  it('removing a source detaches its tasks and forgets the token', async () => {
    const s = await connected()
    assign(task('1'), task('2'))
    await manager.sync(s.id)
    manager.accept(s.id, '1', 'local-1')
    await manager.remove(s.id)
    expect(effects).toEqual([{ target: 'tasks', kind: 'detach', taskId: 'local-1' }])
    expect(manager.summaries()).toEqual([])
    expect(manager.inbox()).toEqual([])
    expect(secrets.all().size).toBe(0)
  })

  it('keeps sources and the inbox across restarts', async () => {
    const s = await connected()
    assign(task('1'))
    await manager.sync(s.id)
    const again = new SourceManager(store, { emitEffect: () => {}, broadcast: () => {} }, secrets, { ttt: (_c, t) => tracker.make(t) })
    expect(again.summaries().map((x) => x.id)).toEqual([s.id])
    expect(again.inbox().map((i) => i.task.externalId)).toEqual(['1'])
  })
})
