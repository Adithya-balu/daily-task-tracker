import { memo, useState } from 'react'
import { CLAUDE_OUTCOMES, OUTCOME_LABEL, type Outcome } from '../../lib/outcomes'
import type { Task } from '../../lib/types'

type Props = {
  tasks: Task[]
  onRecord: (task: Task, outcome: Outcome) => Promise<unknown>
  onOpen: (id: string) => void
}

const SHOWN = 3

/**
 * Asks, in one click, how Claude's work on a finished task turned out. These answers are what
 * "How Claude is doing" in History is built from; Skip leaves the task out of the figures.
 */
export const OutcomePrompt = memo(function OutcomePrompt({ tasks, onRecord, onOpen }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (tasks.length === 0) return null

  const record = async (task: Task, outcome: Outcome) => {
    setBusy(task.id)
    setError(null)
    try {
      await onRecord(task, outcome)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="mb-6 flex flex-col gap-2" aria-label="How did Claude's work turn out?">
      {tasks.slice(0, SHOWN).map((task) => (
        <div key={task.id} className="rounded-xl border border-sky-500/20 bg-sky-500/10 px-3 py-2 text-sm text-sky-100">
          <div className="mb-2">
            Finished{' '}
            <button type="button" className="font-semibold underline decoration-dotted" onClick={() => onOpen(task.id)}>
              {task.link?.key ? `${task.link.key} ${task.title}` : task.title}
            </button>
            . How did Claude's work turn out?
          </div>
          <div className="flex flex-wrap gap-1.5">
            {CLAUDE_OUTCOMES.map((o) => (
              <button
                key={o}
                type="button"
                disabled={busy !== null}
                onClick={() => record(task, o)}
                className="rounded-lg bg-sky-500/20 px-2.5 py-1 text-xs font-semibold transition hover:bg-sky-500/30 disabled:opacity-50"
              >
                {OUTCOME_LABEL[o]}
              </button>
            ))}
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => record(task, 'skipped')}
              title="Leave this task out of the figures"
              className="rounded-lg px-2.5 py-1 text-xs text-sky-300 transition hover:bg-sky-500/20 disabled:opacity-50"
            >
              Skip
            </button>
          </div>
        </div>
      ))}
      {tasks.length > SHOWN && <p className="px-1 text-xs text-slate-500">{tasks.length - SHOWN} more after these.</p>}
      {error && <p className="px-1 text-xs text-rose-300">{error}</p>}
    </section>
  )
})
