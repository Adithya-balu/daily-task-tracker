import { memo, useState } from 'react'
import { sourcesApi } from '../../lib/sourcesApi'
import { CATEGORY_LABEL, type OutboundEvent, type SourceSummary } from '../../lib/sourceTypes'

type Props = {
  events: OutboundEvent[]
  sources: SourceSummary[]
  onChanged: () => void
  onOpenTask: (taskId: string) => void
}

const what = (e: OutboundEvent) =>
  e.kind === 'comment' ? 'Comment' : e.kind === 'transition' ? `Status → ${CATEGORY_LABEL[e.to]}` : `Link: ${e.title}`

/**
 * Updates on their way to your trackers. Comments Claude wrote wait here for your OK (you can edit
 * them first); updates that couldn't be sent can be retried. Pending ones are just counted.
 */
export const OutboxStrip = memo(function OutboxStrip({ events, sources, onChanged, onOpenTask }: Props) {
  const waiting = events.filter((e) => e.state === 'awaiting_approval')
  const failed = events.filter((e) => e.state === 'failed')
  const sending = events.filter((e) => e.state === 'pending')
  if (!waiting.length && !failed.length && !sending.length) return null
  const sourceName = (id: string) => sources.find((s) => s.id === id)?.name ?? 'the tracker'

  return (
    <section className="mb-6 flex flex-col gap-2" aria-label="Updates for your trackers">
      {waiting.map((e) => (
        <Approval key={e.id} event={e} where={sourceName(e.sourceId)} onChanged={onChanged} onOpenTask={onOpenTask} />
      ))}
      {failed.map((e) => (
        <Row key={e.id} onChanged={onChanged} id={e.id}>
          <strong>Couldn't send to {e.key ?? sourceName(e.sourceId)}</strong> ({what(e)}): {e.lastError}
        </Row>
      ))}
      {sending.length > 0 && (
        <p className="px-1 text-xs text-slate-500">
          Sending {sending.length} update{sending.length === 1 ? '' : 's'} to {[...new Set(sending.map((e) => sourceName(e.sourceId)))].join(', ')}
          {sending.some((e) => e.lastError) && ` (retrying: ${sending.find((e) => e.lastError)!.lastError})`}…
        </p>
      )}
    </section>
  )
})

function Approval({ event, where, onChanged, onOpenTask }: { event: OutboundEvent; where: string; onChanged: () => void; onOpenTask: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState(event.kind === 'comment' ? event.body : '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-xl border border-violet-500/20 bg-violet-500/10 px-3 py-2 text-sm text-violet-100">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">
          <strong>{event.reason}</strong> is ready to post to{' '}
          {event.taskId ? (
            <button type="button" className="underline decoration-dotted" onClick={() => onOpenTask(event.taskId!)}>
              {event.key ?? 'the ticket'}
            </button>
          ) : (
            (event.key ?? 'the ticket')
          )}{' '}
          in {where}. Claude wrote it; check it first.
        </span>
        <button type="button" onClick={() => setOpen((o) => !o)} className="rounded-lg px-2 py-1 text-xs hover:bg-violet-500/20" aria-expanded={open}>
          {open ? 'Hide' : 'Read / edit'}
        </button>
        <button
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => act(() => sourcesApi.post(event.id, event.kind === 'comment' && text !== event.body ? text : undefined))}
          className="rounded-lg bg-violet-500/30 px-3 py-1 text-xs font-semibold hover:bg-violet-500/40 disabled:opacity-50"
        >
          Post
        </button>
        <button type="button" disabled={busy} onClick={() => act(() => sourcesApi.discard(event.id))} className="rounded-lg px-2 py-1 text-xs text-violet-300 hover:bg-violet-500/20">
          Discard
        </button>
      </div>
      {open && (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={Math.min(14, Math.max(4, text.split('\n').length + 1))}
          aria-label={`${event.reason} for ${event.key ?? 'the ticket'}`}
          className="mt-2 w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-violet-400/50"
        />
      )}
      {error && <p className="mt-1 text-xs text-rose-300">{error}</p>}
    </div>
  )
}

/** A write that gave up: retry it or let it go. */
function Row({ id, children, onChanged }: { id: string; children: React.ReactNode; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  return (
    <div className="flex items-center gap-2 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
      <span className="min-w-0 flex-1">{children}</span>
      <button type="button" disabled={busy} onClick={() => act(() => sourcesApi.retry(id))} className="rounded-lg bg-white/10 px-3 py-1 text-xs font-semibold hover:bg-white/15">
        Retry
      </button>
      <button type="button" disabled={busy} onClick={() => act(() => sourcesApi.discard(id))} className="rounded-lg px-2 py-1 text-xs hover:bg-white/10">
        Discard
      </button>
    </div>
  )
}
