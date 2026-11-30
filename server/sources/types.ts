import type {
  ExternalComment,
  ExternalTask,
  SourceCapabilities,
  SourceKind,
  StatusCategory,
  TaskLinkKind,
} from '../../src/lib/sourceTypes'

/**
 * One external tracker. The core never sees an adapter's own types: adapters translate to the
 * normalised model in src/lib/sourceTypes.ts, and the core only uses what `capabilities` allows.
 */
export interface TaskSource {
  readonly kind: SourceKind
  readonly capabilities: SourceCapabilities
  /** Who the token belongs to; also the "test connection" call. */
  me(): Promise<{ id: string; name: string }>
  /** Open tasks assigned to the token's user. */
  listAssigned(): Promise<ExternalTask[]>
  /** null = gone, or no longer visible to this user. */
  get(externalId: string): Promise<ExternalTask | null>
  /** Projects in the source, for binding them to local projects. */
  listProjects(): Promise<{ id: string; name: string }[]>
  listComments?(externalId: string): Promise<ExternalComment[]>
  /** `ref` is stable per write: posting twice with the same ref must not duplicate. */
  comment?(externalId: string, body: string, ref: string): Promise<void>
  transition?(externalId: string, to: StatusCategory): Promise<void>
  link?(externalId: string, link: { url: string; title: string; kind: TaskLinkKind }): Promise<void>
}

/** An error for the local API to answer with `status` (bad input, unknown source…). */
export class SourceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Stop and ask the user: the token is wrong, expired or revoked. */
export class SourceAuthError extends Error {}
/** Try again after `retryAfterMs`. */
export class SourceRateLimited extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message)
  }
}
/** Network trouble or a server error: retry with backoff. */
export class SourceTransientError extends Error {}
/** The source refused the request as invalid: retrying won't help. */
export class SourceRequestError extends Error {}

/** Server-side record of a source (data/sources.json). Never holds the token. */
export type SourceConfig = {
  id: string
  kind: SourceKind
  name: string
  baseUrl: string
  enabled: boolean
  pollSeconds: number
  account: { id: string; name: string } | null
  status: 'ok' | 'auth_error' | 'error' | 'never'
  lastSyncAt: number | null
  lastError: string | null
  /** Post Claude's plans and summaries without asking. Missing on older configs = false. */
  autoPostComments?: boolean
  createdAt: number
}

/** Where source tokens live: the macOS Keychain in the app, memory in tests. */
export interface SecretStore {
  get(account: string): Promise<string | null>
  set(account: string, secret: string): Promise<void>
  delete(account: string): Promise<void>
}

export const secretAccount = (sourceId: string) => `source:${sourceId}`

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
