import type { ExternalComment, ExternalTask, StatusCategory, TaskLinkKind } from '../../src/lib/sourceTypes'
import {
  SourceAuthError,
  SourceRateLimited,
  SourceRequestError,
  SourceTransientError,
  type FetchLike,
  type TaskSource,
} from './types'

/**
 * Team Task Tracker, through its public API (Team-Task-Tracker/docs/integration-api-v1.md).
 * Everything is fetched with the user's personal access token; TTT applies their permissions.
 */

/** TTT's card, as /api/v1 returns it (the fields this adapter reads). */
type CardV1 = {
  id: string
  key: string
  url: string
  title: string
  description: string
  priority: 'low' | 'medium' | 'high' | 'urgent'
  dueDate: string | null
  status: { columnId: string; name: string; category: StatusCategory }
  type: { id: string; name: string }
  project: { id: string; key: string; name: string }
  updatedAt: string
}
type CommentV1 = { id: string; body: string; author: { id: string; name: string }; via: string | null; createdAt: string }
type List<T> = { items: T[] }

const TIMEOUT_MS = 15_000
/** TTT's comment limit. */
const MAX_COMMENT = 5000

/**
 * https anywhere, or plain http to this machine (a TTT dev server). Returns the URL without a
 * trailing slash, or throws with a message for the settings form.
 */
export function normaliseBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new SourceRequestError('Enter the address of your Team Task Tracker, like https://tasks.example.com')
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new SourceRequestError('Use https (plain http only works for localhost)')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new SourceRequestError('Enter just the address, without a login, query or #fragment')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

const PRIORITY: Record<CardV1['priority'], ExternalTask['priority']> = {
  urgent: 'high',
  high: 'high',
  medium: 'medium',
  low: 'low',
}

export function toExternalTask(c: CardV1): ExternalTask {
  return {
    externalId: c.id,
    key: c.key,
    url: c.url,
    title: c.title,
    description: c.description,
    statusCategory: c.status.category,
    statusName: c.status.name,
    priority: PRIORITY[c.priority],
    dueDate: c.dueDate ?? undefined,
    labels: [c.type.name],
    remoteProject: { id: c.project.id, name: c.project.name },
    updatedAt: c.updatedAt,
  }
}

export function createTttSource(opts: { baseUrl: string; token: string; fetch?: FetchLike }): TaskSource {
  const base = normaliseBaseUrl(opts.baseUrl)
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init))
  // The last /me/tasks answer, so an unchanged list costs a 304 and no parsing.
  let cache: { etag: string; tasks: ExternalTask[] } | null = null

  async function call(method: 'GET' | 'POST', path: string, body?: unknown, etag?: string): Promise<Response> {
    let res: Response
    try {
      res = await doFetch(`${base}/api/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      })
    } catch (err) {
      throw new SourceTransientError(`Can't reach ${base}: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (res.ok || res.status === 304 || res.status === 404) return res

    const message = await errorMessage(res)
    if (res.status === 401) throw new SourceAuthError(message || 'The token is invalid, expired or revoked')
    if (res.status === 429) {
      const seconds = Number(res.headers.get('retry-after'))
      throw new SourceRateLimited(message || 'Too many requests', Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000)
    }
    if (res.status >= 500) throw new SourceTransientError(message || `Team Task Tracker answered ${res.status}`)
    throw new SourceRequestError(message || `Team Task Tracker answered ${res.status}`)
  }

  async function json<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T | null> {
    const res = await call(method, path, body)
    if (res.status === 404) return null
    return (await res.json()) as T
  }

  const cardPath = (externalId: string) => `/cards/${encodeURIComponent(externalId)}`

  return {
    kind: 'ttt',
    capabilities: {
      comments: true,
      transitions: ['todo', 'in_progress', 'in_review', 'blocked', 'done'],
      links: true,
      maxCommentLength: MAX_COMMENT,
    },

    async me() {
      const body = await json<{ user: { id: string; name: string } }>('GET', '/me')
      if (!body) throw new SourceRequestError(`${base} doesn't look like a Team Task Tracker (no /api/v1)`)
      return { id: body.user.id, name: body.user.name }
    },

    async listAssigned() {
      const res = await call('GET', '/me/tasks', undefined, cache?.etag)
      if (res.status === 304 && cache) return cache.tasks
      if (res.status === 404) throw new SourceRequestError(`${base} doesn't look like a Team Task Tracker (no /api/v1)`)
      const tasks = ((await res.json()) as List<CardV1>).items.map(toExternalTask)
      const etag = res.headers.get('etag')
      cache = etag ? { etag, tasks } : null
      return tasks
    },

    async get(externalId) {
      const card = await json<CardV1>('GET', cardPath(externalId))
      return card ? toExternalTask(card) : null
    },

    async listProjects() {
      const body = await json<List<{ id: string; name: string }>>('GET', '/projects')
      return (body?.items ?? []).map((p) => ({ id: p.id, name: p.name }))
    },

    async listComments(externalId) {
      const body = await json<List<CommentV1>>('GET', `${cardPath(externalId)}/comments`)
      return (body?.items ?? []).map(
        (c): ExternalComment => ({ id: c.id, author: c.author.name, body: c.body, createdAt: c.createdAt, via: c.via ?? null }),
      )
    },

    // TTT makes all three idempotent: comments by clientRef, transitions by target, links by URL.
    async comment(externalId, body, ref) {
      if (!(await json('POST', `${cardPath(externalId)}/comments`, { body: body.slice(0, MAX_COMMENT), clientRef: ref }))) {
        throw new SourceRequestError('The card is gone or no longer visible to you')
      }
    },

    async transition(externalId, to) {
      if (!(await json('POST', `${cardPath(externalId)}/transition`, { category: to }))) {
        throw new SourceRequestError('The card is gone or no longer visible to you')
      }
    },

    async link(externalId, link: { url: string; title: string; kind: TaskLinkKind }) {
      if (!(await json('POST', `${cardPath(externalId)}/links`, { url: link.url, title: link.title.slice(0, 200), kind: link.kind }))) {
        throw new SourceRequestError('The card is gone or no longer visible to you')
      }
    },
  }
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } | string }
    return typeof body.error === 'string' ? body.error : (body.error?.message ?? '')
  } catch {
    return ''
  }
}
