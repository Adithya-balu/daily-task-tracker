/**
 * Task sources: external trackers (Team Task Tracker first) that Daily Focus pulls the tasks
 * assigned to you from. Shared by the server and the browser; no Node or DOM imports.
 * Design: docs/task-sources-design.md.
 */

/** What a status means, whatever the tracker calls it. */
export type StatusCategory = 'todo' | 'in_progress' | 'in_review' | 'blocked' | 'done'

/** A task in an external tracker, in the shape every adapter translates to. */
export type ExternalTask = {
  /** Stable id in the source. */
  externalId: string
  /** Human key, e.g. "PAY-123". */
  key?: string
  url: string
  title: string
  /** Written by other people: untrusted when it reaches Claude. */
  description: string
  statusCategory: StatusCategory
  /** The source's own label for the status, for display. */
  statusName: string
  priority?: 'high' | 'medium' | 'low'
  /** YYYY-MM-DD */
  dueDate?: string
  labels: string[]
  remoteProject?: { id: string; name: string }
  /** ISO; drives change detection. */
  updatedAt: string
}

export type ExternalComment = {
  id: string
  author: string
  body: string
  createdAt: string
  /** Set when an app (e.g. Daily Focus) posted it with an access token, rather than a person. */
  via?: string | null
}

export type TaskLinkKind = 'pull_request' | 'branch' | 'commit' | 'other'

export type SourceCapabilities = {
  comments: boolean
  /** Categories this source can move a task into; [] = status is read-only. */
  transitions: StatusCategory[]
  links: boolean
  maxCommentLength: number
}

export type SourceKind = 'ttt'

export const SOURCE_KIND_LABEL: Record<SourceKind, string> = {
  ttt: 'Team Task Tracker',
}

/** A connected source as the browser sees it. The token is never sent to the browser. */
export type SourceSummary = {
  id: string
  kind: SourceKind
  name: string
  baseUrl: string
  enabled: boolean
  pollSeconds: number
  /** Who the token belongs to, from the last successful connection test or sync. */
  account: { id: string; name: string } | null
  status: 'ok' | 'auth_error' | 'error' | 'never'
  lastSyncAt: number | null
  lastError: string | null
  /** Post Claude's plans and summaries without asking first. Off by default. */
  autoPostComments: boolean
}

/** A task assigned to you in a source, waiting in the inbox or already on your board. */
export type InboxItem = {
  sourceId: string
  kind: SourceKind
  task: ExternalTask
  /** The local task it became, once added to Today. */
  taskId: string | null
  dismissed: boolean
}

/** The source's fields on a linked task; the source owns them, Daily Focus only shows them. */
export type RemoteSnapshot = Pick<
  ExternalTask,
  'title' | 'description' | 'statusCategory' | 'statusName' | 'priority' | 'dueDate' | 'labels' | 'updatedAt'
>

/** How a local task points at the task it came from. */
export type TaskLink = {
  sourceId: string
  kind: SourceKind
  externalId: string
  key?: string
  url: string
  /** detached: no longer assigned to you, or gone from the source. Kept, but no longer synced. */
  state: 'active' | 'detached'
}

export function remoteSnapshot(t: ExternalTask): RemoteSnapshot {
  return {
    title: t.title,
    description: t.description,
    statusCategory: t.statusCategory,
    statusName: t.statusName,
    priority: t.priority,
    dueDate: t.dueDate,
    labels: t.labels,
    updatedAt: t.updatedAt,
  }
}

export const CATEGORY_LABEL: Record<StatusCategory, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
}

// ---- Writing back (the outbox) ----

/** What Daily Focus sends to a source: a comment, a status change, or a link. */
export type OutboundWrite =
  | { kind: 'comment'; body: string }
  | { kind: 'transition'; to: StatusCategory }
  | { kind: 'link'; url: string; title: string; linkKind: TaskLinkKind }

/**
 * A write waiting to go out (data/outbox.json). Its id is also the comment's clientRef, so a retry
 * after a lost response never posts twice. Delivered writes leave the outbox.
 */
export type OutboundEvent = OutboundWrite & {
  id: string
  sourceId: string
  externalId: string
  key?: string
  /** The local task it's about, for its activity log. */
  taskId: string | null
  /** Shown to you: "The approved plan", "Ready for review", "Your update"… */
  reason: string
  /**
   * pending: will be sent (retrying with backoff). awaiting_approval: a comment Claude wrote, waiting
   * for you to post or discard it. failed: gave up; retry or discard.
   */
  state: 'pending' | 'awaiting_approval' | 'failed'
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  createdAt: number
}
