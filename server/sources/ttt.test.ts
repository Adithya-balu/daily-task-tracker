import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTttSource, normaliseBaseUrl, toExternalTask } from './ttt'
import { SourceAuthError, SourceRateLimited, SourceRequestError, SourceTransientError } from './types'

/** A stand-in for TTT's /api/v1 that records requests and answers what each test sets up. */
type Reply = { status: number; body?: unknown; headers?: Record<string, string> }
let server: Server
let base = ''
let requests: { method: string; url: string; headers: IncomingMessage['headers']; body: unknown }[] = []
let replies: Record<string, Reply | ((req: IncomingMessage) => Reply)> = {}

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined })
    const found = replies[`${req.method} ${req.url}`]
    const reply = typeof found === 'function' ? found(req) : (found ?? { status: 404, body: { error: { code: 'not_found', message: 'Card not found' } } })
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers })
    res.end(reply.body === undefined ? '' : JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
beforeEach(() => {
  requests = []
  replies = {}
})

const card = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  key: 'PAY-12',
  url: 'https://tasks.example.com/projects/p1?card=c1',
  title: 'Refund retries',
  description: 'Retry failed refunds',
  priority: 'urgent',
  dueDate: '2026-12-05',
  status: { columnId: 'col2', name: 'Doing', category: 'in_progress' },
  type: { id: 't1', name: 'Bug' },
  project: { id: 'p1', key: 'PAY', name: 'Payments' },
  assignee: { id: 'u1', name: 'Adithya' },
  parent: null,
  sprintId: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-29T10:00:00.000Z',
  ...over,
})

const source = (token = 'ttt_pat_abc') => createTttSource({ baseUrl: base, token })

describe('TTT adapter', () => {
  it('sends the token, and maps cards to the normalised shape', async () => {
    replies['GET /api/v1/me/tasks'] = { status: 200, body: { items: [card()], nextCursor: null } }
    const [task] = await source().listAssigned()
    expect(requests[0].headers.authorization).toBe('Bearer ttt_pat_abc')
    expect(task).toEqual({
      externalId: 'c1',
      key: 'PAY-12',
      url: 'https://tasks.example.com/projects/p1?card=c1',
      title: 'Refund retries',
      description: 'Retry failed refunds',
      statusCategory: 'in_progress',
      statusName: 'Doing',
      priority: 'high', // urgent has no local equivalent
      dueDate: '2026-12-05',
      labels: ['Bug'],
      remoteProject: { id: 'p1', name: 'Payments' },
      updatedAt: '2026-11-29T10:00:00.000Z',
    })
    expect(toExternalTask(card({ dueDate: null }) as Parameters<typeof toExternalTask>[0]).dueDate).toBeUndefined()
  })

  it('polls with If-None-Match and reuses the last list on 304', async () => {
    let calls = 0
    replies['GET /api/v1/me/tasks'] = (req) => {
      calls++
      if (req.headers['if-none-match'] === 'W/"v1"') return { status: 304 }
      return { status: 200, body: { items: [card()] }, headers: { ETag: 'W/"v1"' } }
    }
    const s = source()
    const first = await s.listAssigned()
    const second = await s.listAssigned()
    expect(calls).toBe(2)
    expect(requests[1].headers['if-none-match']).toBe('W/"v1"')
    expect(second).toBe(first)
  })

  it('reads who the token is, projects, a card, and its comments', async () => {
    replies['GET /api/v1/me'] = { status: 200, body: { user: { id: 'u1', name: 'Adithya', email: 'a@x' }, token: {} } }
    replies['GET /api/v1/projects'] = { status: 200, body: { items: [{ id: 'p1', key: 'PAY', name: 'Payments', columns: [] }] } }
    replies['GET /api/v1/cards/c1'] = { status: 200, body: { ...card(), subtasks: [], links: [] } }
    replies['GET /api/v1/cards/c1/comments'] = {
      status: 200,
      body: { items: [{ id: 'm1', body: 'Looks good', author: { id: 'u2', name: 'Bea' }, via: null, createdAt: 'x', updatedAt: 'x' }] },
    }
    const s = source()
    expect(await s.me()).toEqual({ id: 'u1', name: 'Adithya' })
    expect(await s.listProjects()).toEqual([{ id: 'p1', name: 'Payments' }])
    expect((await s.get('c1'))?.key).toBe('PAY-12')
    expect(await s.get('gone')).toBeNull()
    expect(await s.listComments!('c1')).toEqual([{ id: 'm1', author: 'Bea', body: 'Looks good', createdAt: 'x', via: null }])
  })

  it('writes comments with a clientRef, transitions by category, and links', async () => {
    replies['POST /api/v1/cards/c1/comments'] = { status: 201, body: {} }
    replies['POST /api/v1/cards/c1/transition'] = { status: 200, body: {} }
    replies['POST /api/v1/cards/c1/links'] = { status: 201, body: {} }
    const s = source()
    await s.comment!('c1', 'x'.repeat(6000), 'df:1')
    await s.transition!('c1', 'in_review')
    await s.link!('c1', { url: 'https://github.com/a/b/pull/1', title: 'PR', kind: 'pull_request' })
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ['POST', '/api/v1/cards/c1/comments'],
      ['POST', '/api/v1/cards/c1/transition'],
      ['POST', '/api/v1/cards/c1/links'],
    ])
    expect((requests[0].body as { body: string; clientRef: string }).body).toHaveLength(5000)
    expect(requests[0].body).toMatchObject({ clientRef: 'df:1' })
    expect(requests[1].body).toEqual({ category: 'in_review' })
    expect(requests[2].body).toEqual({ url: 'https://github.com/a/b/pull/1', title: 'PR', kind: 'pull_request' })
    await expect(s.transition!('gone', 'done')).rejects.toBeInstanceOf(SourceRequestError)
  })

  it('sorts failures into auth, rate limit, transient and request errors', async () => {
    const s = source()
    replies['GET /api/v1/me'] = { status: 401, body: { error: { code: 'unauthorized', message: 'This token is invalid, expired or revoked' } } }
    await expect(s.me()).rejects.toThrow(new SourceAuthError('This token is invalid, expired or revoked'))

    replies['GET /api/v1/me/tasks'] = { status: 429, body: { error: { message: 'Slow down' } }, headers: { 'Retry-After': '42' } }
    const limited = await s.listAssigned().catch((e: unknown) => e)
    expect(limited).toBeInstanceOf(SourceRateLimited)
    expect((limited as SourceRateLimited).retryAfterMs).toBe(42_000)

    replies['GET /api/v1/projects'] = { status: 503 }
    await expect(s.listProjects()).rejects.toBeInstanceOf(SourceTransientError)

    replies['POST /api/v1/cards/c1/links'] = { status: 400, body: { error: { message: 'Use an http or https URL' } } }
    await expect(s.link!('c1', { url: 'x', title: 'x', kind: 'other' })).rejects.toThrow(new SourceRequestError('Use an http or https URL'))

    const offline = createTttSource({ baseUrl: 'http://127.0.0.1:1', token: 't' })
    await expect(offline.me()).rejects.toBeInstanceOf(SourceTransientError)
  })

  it('says so when the address is not a Team Task Tracker', async () => {
    await expect(source().me()).rejects.toThrow(/doesn't look like a Team Task Tracker/)
  })
})

describe('normaliseBaseUrl', () => {
  it('takes https anywhere and http only on this machine', () => {
    expect(normaliseBaseUrl(' https://tasks.example.com/ ')).toBe('https://tasks.example.com')
    expect(normaliseBaseUrl('https://example.com/ttt//')).toBe('https://example.com/ttt')
    expect(normaliseBaseUrl('http://localhost:4000')).toBe('http://localhost:4000')
    expect(normaliseBaseUrl('http://127.0.0.1:5180/')).toBe('http://127.0.0.1:5180')
    for (const bad of ['http://tasks.example.com', 'ftp://x', 'tasks.example.com', 'https://u:p@x.com', 'https://x.com/?a=1']) {
      expect(() => normaliseBaseUrl(bad)).toThrow(SourceRequestError)
    }
  })
})
