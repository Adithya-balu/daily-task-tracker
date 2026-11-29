import { memo, useState } from 'react'
import { CATEGORY_LABEL, SOURCE_KIND_LABEL, type InboxItem, type SourceSummary } from '../../lib/sourceTypes'
import { LinkChip } from './LinkChip'

type Props = {
  inbox: InboxItem[]
  sources: SourceSummary[]
  /** Creates the linked task; resolves when the server has recorded it. */
  onAdd: (item: InboxItem) => Promise<void>
  onDismiss: (item: InboxItem) => Promise<void>
  onSync: (sourceId: string) => Promise<void>
  onOpenConnections: () => void
}

const dueFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

/**
 * Tasks assigned to you in connected trackers that aren't on your board yet. Nothing lands on
 * Today by itself: you pick what to work on with "Add to Today", keeping one task at a time.
 */
export const AssignedInbox = memo(function AssignedInbox({ inbox, sources, onAdd, onDismiss, onSync, onOpenConnections }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const active = sources.filter((s) => s.enabled)
  if (active.length === 0) return null

  const problems = active.filter((s) => s.status === 'auth_error' || s.status === 'error')
  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="mb-6 rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-1 flex items-center gap-2">
        <div className="text-sm font-semibold text-slate-200">Assigned to you</div>
        {inbox.length > 0 && <span className="rounded-full bg-white/10 px-2 text-xs text-slate-300">{inbox.length}</span>}
        <span className="flex-1" />
        {active.map((s) => (
          <button
            key={s.id}
            type="button"
            disabled={busy !== null}
            onClick={() => act(`sync:${s.id}`, () => onSync(s.id))}
            className="rounded px-2 py-0.5 text-xs text-slate-400 transition hover:bg-white/10 hover:text-slate-200 disabled:opacity-50"
            title={`Check ${s.name} now${s.lastSyncAt ? ` (last checked ${new Date(s.lastSyncAt).toLocaleTimeString()})` : ''}`}
          >
            {busy === `sync:${s.id}` ? 'Checking…' : active.length > 1 ? `Refresh ${s.name}` : 'Refresh'}
          </button>
        ))}
      </div>
      <p className="mb-3 text-xs text-slate-500">
        From {active.map((s) => s.name).join(', ')}. Add one to Today when you're ready to work on it.
      </p>

      {problems.map((s) => (
        <div key={s.id} className="mb-3 flex items-center gap-3 rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <span className="min-w-0 flex-1">
            {s.status === 'auth_error'
              ? `${s.name} refused the access token, so it isn't being checked. Create a new token there and paste it in Connections.`
              : `Couldn't check ${s.name}: ${s.lastError ?? 'unknown error'}. Retrying in the background.`}
          </span>
          {s.status === 'auth_error' && (
            <button type="button" onClick={onOpenConnections} className="shrink-0 rounded-lg bg-amber-500/20 px-2 py-1 font-semibold hover:bg-amber-500/30">
              Connections
            </button>
          )}
        </div>
      ))}
      {error && <p className="mb-2 text-xs text-rose-300">{error}</p>}

      {inbox.length === 0 ? (
        <p className="text-sm text-slate-500">Nothing new assigned to you.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {inbox.map((item) => {
            const t = item.task
            const key = `${item.sourceId}:${t.externalId}`
            return (
              <li key={key} className="group flex items-center gap-3 rounded-lg bg-white/[0.03] px-3 py-2 text-sm">
                <LinkChip
                  link={{ sourceId: item.sourceId, kind: item.kind, externalId: t.externalId, key: t.key, url: t.url, state: 'active' }}
                  showStatus={false}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-slate-200" title={t.title}>
                    {t.title}
                  </span>
                  <span className="block truncate text-xs text-slate-500">
                    {[t.statusName || CATEGORY_LABEL[t.statusCategory], t.remoteProject?.name, t.dueDate && `due ${dueFmt.format(new Date(`${t.dueDate}T00:00:00`))}`]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => act(key, () => onAdd(item))}
                  className="shrink-0 rounded-lg bg-indigo-500/15 px-3 py-1 text-xs font-semibold text-indigo-200 transition hover:bg-indigo-500/25 disabled:opacity-50"
                >
                  {busy === key ? 'Adding…' : 'Add to Today'}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => act(`dismiss:${key}`, () => onDismiss(item))}
                  title={`Hide until it's assigned to you again (it stays in ${SOURCE_KIND_LABEL[item.kind]})`}
                  aria-label={`Hide ${t.key ?? t.title}`}
                  className="shrink-0 rounded px-1.5 text-slate-500 transition hover:text-rose-400 disabled:opacity-50"
                >
                  &times;
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
})
