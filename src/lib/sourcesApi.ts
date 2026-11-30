import { api } from './api'
import type { InboxItem, OutboundEvent, OutboundWrite, SourceKind, SourceSummary, TaskLink } from './sourceTypes'

/** The local server's /api/sources: connected trackers and the tasks they assign you. */
export const sourcesApi = {
  list: () => api<{ sources: SourceSummary[]; inbox: InboxItem[]; outbox: OutboundEvent[] }>('/sources'),
  add: (body: { kind: SourceKind; name: string; baseUrl: string; token: string }) =>
    api<SourceSummary>('/sources', { method: 'POST', body }),
  update: (
    id: string,
    body: { name?: string; baseUrl?: string; token?: string; enabled?: boolean; pollSeconds?: number; autoPostComments?: boolean },
  ) =>
    api<SourceSummary>(`/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  remove: (id: string) => api<{ ok: true }>(`/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  test: (id: string) => api<SourceSummary>(`/sources/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  sync: (id: string) => api<SourceSummary>(`/sources/${encodeURIComponent(id)}/sync`, { method: 'POST', body: {} }),
  projects: async (id: string) =>
    (await api<{ projects: { id: string; name: string }[] }>(`/sources/${encodeURIComponent(id)}/projects`)).projects,
  accept: (sourceId: string, externalId: string, taskId: string) =>
    api<{ ok: true }>(`/sources/${encodeURIComponent(sourceId)}/items/${encodeURIComponent(externalId)}/accept`, {
      method: 'POST',
      body: { taskId },
    }),
  /** Sends something you did to the task's tracker (queued, retried until it gets there). */
  send: (taskId: string, link: TaskLink, write: OutboundWrite) =>
    api<OutboundEvent | null>('/outbox', {
      method: 'POST',
      body: { ...write, taskId, sourceId: link.sourceId, externalId: link.externalId, key: link.key },
    }),
  post: (id: string, body?: string) => api(`/outbox/${encodeURIComponent(id)}/post`, { method: 'POST', body: body === undefined ? {} : { body } }),
  retry: (id: string) => api(`/outbox/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }),
  discard: (id: string) => api(`/outbox/${encodeURIComponent(id)}/discard`, { method: 'POST', body: {} }),
  dismiss: (sourceId: string, externalId: string) =>
    api<{ ok: true }>(`/sources/${encodeURIComponent(sourceId)}/items/${encodeURIComponent(externalId)}/dismiss`, {
      method: 'POST',
      body: {},
    }),
}
