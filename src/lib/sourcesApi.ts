import { api } from './api'
import type { InboxItem, SourceKind, SourceSummary } from './sourceTypes'

/** The local server's /api/sources: connected trackers and the tasks they assign you. */
export const sourcesApi = {
  list: () => api<{ sources: SourceSummary[]; inbox: InboxItem[] }>('/sources'),
  add: (body: { kind: SourceKind; name: string; baseUrl: string; token: string }) =>
    api<SourceSummary>('/sources', { method: 'POST', body }),
  update: (id: string, body: { name?: string; baseUrl?: string; token?: string; enabled?: boolean; pollSeconds?: number }) =>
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
  dismiss: (sourceId: string, externalId: string) =>
    api<{ ok: true }>(`/sources/${encodeURIComponent(sourceId)}/items/${encodeURIComponent(externalId)}/dismiss`, {
      method: 'POST',
      body: {},
    }),
}
