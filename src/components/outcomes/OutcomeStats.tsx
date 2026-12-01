import { useMemo, useState } from 'react'
import {
  CLAUDE_OUTCOMES,
  ENOUGH_TO_JUDGE,
  OUTCOME_LABEL,
  summarize,
  type ClaudeOutcome,
  type Outcome,
  type OutcomeRecord,
} from '../../lib/outcomes'
import type { Task } from '../../lib/types'

type Props = {
  records: OutcomeRecord[] | null
  tasks: Task[]
  onRecord: (task: Task, outcome: Outcome) => Promise<unknown>
  onOpen: (id: string) => void
}

const DAY = 24 * 60 * 60 * 1000
const RANGES = [
  { id: '7', label: '7 days', ms: 7 * DAY },
  { id: '30', label: '30 days', ms: 30 * DAY },
  { id: 'all', label: 'All time', ms: Infinity },
] as const

/** Fixed order and colour per outcome (tokens in index.css, validated in both themes). */
const SWATCH: Record<ClaudeOutcome, string> = {
  as_is: 'var(--outcome-1)',
  after_fixes: 'var(--outcome-2)',
  redone: 'var(--outcome-3)',
  abandoned: 'var(--outcome-4)',
}

const pct = (x: number | null) => (x === null ? '–' : `${Math.round(x * 100)}%`)
const usd = (x: number | null) => (x === null ? '–' : `$${x.toFixed(2)}`)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
function span(ms: number | null): string {
  if (ms === null) return '–'
  const h = ms / 3_600_000
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)}h`
  return `${(h / 24).toFixed(1)} days`
}
const focus = (s: number | null) => (s === null ? '–' : span(s * 1000))
const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

/**
 * "How Claude is doing": from the outcomes you recorded on finished tasks, how often Claude's work
 * was used, what it cost, and how long tasks took with Claude compared with linked tasks done by
 * hand (the baseline). Each figure is a median, so one runaway task doesn't skew it.
 */
export function OutcomeStats({ records, tasks, onRecord, onOpen }: Props) {
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>('30')
  const [now] = useState(() => Date.now())
  const since = now - RANGES.find((r) => r.id === range)!.ms
  const s = useMemo(() => summarize(records ?? [], since), [records, since])
  const recent = useMemo(
    () => (records ?? []).filter((r) => r.doneAt >= since && r.outcome !== 'skipped').slice(0, 15),
    [records, since],
  )
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])

  if (records === null) return null
  const c = s.claude

  return (
    <section className="mb-8 rounded-2xl border border-white/10 bg-white/[0.03] p-5" aria-label="How Claude is doing">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold text-white">How Claude is doing</h3>
        <span className="flex-1" />
        {RANGES.map((r) => (
          <button
            key={r.id}
            type="button"
            onClick={() => setRange(r.id)}
            aria-pressed={range === r.id}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
              range === r.id ? 'border-indigo-400/40 bg-indigo-500/15 text-indigo-200' : 'border-white/10 text-slate-400 hover:text-slate-200'
            }`}
          >
            {r.label}
          </button>
        ))}
      </div>
      <p className="mb-4 text-xs text-slate-500">
        From what you said about finished tasks Claude worked on, against linked tasks done by hand. Medians.
      </p>

      {c.count === 0 && s.manual.count === 0 ? (
        <p className="text-sm text-slate-400">
          Nothing recorded {range === 'all' ? 'yet' : 'in this period'}. When you finish a task Claude worked on, Today asks how it
          turned out.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label="Claude's work used" value={pct(c.usedShare)} sub={`of ${plural(c.count, 'task')} · ${pct(c.asIsShare)} as is`} />
            <Tile
              label="Claude cost per task"
              value={usd(c.medianCostUsd)}
              sub={c.medianPasses === null ? 'API-equivalent estimate' : `${c.medianPasses} workflow pass${c.medianPasses === 1 ? '' : 'es'}`}
            />
            <Tile label="Start to done, with Claude" value={span(c.medianLeadMs)} sub={`by hand: ${span(s.manual.medianLeadMs)} (${plural(s.manual.count, 'task')})`} />
            <Tile label="Your focused time, with Claude" value={focus(c.medianFocusedSeconds)} sub={`by hand: ${focus(s.manual.medianFocusedSeconds)}`} />
          </div>

          {c.count > 0 && (
            <div className="mt-5">
              <div
                className="flex h-2 gap-0.5 overflow-hidden rounded"
                role="img"
                aria-label={CLAUDE_OUTCOMES.map((o) => `${OUTCOME_LABEL[o]} ${c.counts[o]}`).join(', ')}
              >
                {CLAUDE_OUTCOMES.filter((o) => c.counts[o] > 0).map((o) => (
                  <div
                    key={o}
                    style={{ flexGrow: c.counts[o], background: SWATCH[o] }}
                    className="h-full"
                    title={`${OUTCOME_LABEL[o]}: ${c.counts[o]} (${pct(c.counts[o] / c.count)})`}
                  />
                ))}
              </div>
              <ul className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                {CLAUDE_OUTCOMES.map((o) => (
                  <li key={o} className="flex items-center gap-2 text-slate-300">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: SWATCH[o] }} aria-hidden="true" />
                    <span className="flex-1">{OUTCOME_LABEL[o]}</span>
                    <span className="tabular-nums text-slate-100">{c.counts[o]}</span>
                    <span className="w-10 text-right tabular-nums text-slate-500">{pct(c.counts[o] / c.count)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {c.count < ENOUGH_TO_JUDGE && (
            <p className="mt-4 text-xs text-amber-300/80">
              {plural(c.count, 'task')} with Claude so far: too few to judge. Around {ENOUGH_TO_JUDGE} or more makes these figures worth
              acting on.
            </p>
          )}

          {recent.length > 0 && (
            <div className="mt-5">
              <div className="mb-2 text-xs font-semibold uppercase tracking-widest text-slate-400">Recorded</div>
              <ul className="flex flex-col divide-y divide-white/5 text-sm">
                {recent.map((r) => {
                  const task = taskById.get(r.taskId)
                  const choices: Outcome[] = r.outcome === 'manual' ? ['manual', 'skipped'] : [...CLAUDE_OUTCOMES, 'skipped']
                  return (
                    <li key={r.taskId} className="flex items-center gap-3 py-1.5">
                      <span className="w-14 shrink-0 text-xs text-slate-500">{dateFmt.format(new Date(r.doneAt))}</span>
                      <button
                        type="button"
                        disabled={!task}
                        onClick={() => task && onOpen(task.id)}
                        className="min-w-0 flex-1 truncate text-left text-slate-200 enabled:hover:underline disabled:cursor-default"
                        title={task ? 'Open the task' : 'The task was deleted'}
                      >
                        {r.key ? <span className="mr-1.5 font-mono text-xs text-emerald-300">{r.key}</span> : null}
                        {r.title}
                      </button>
                      <span className="shrink-0 text-xs tabular-nums text-slate-500">{r.outcome === 'manual' ? '' : usd(r.claude.costUsd)}</span>
                      <select
                        value={r.outcome}
                        disabled={!task}
                        onChange={(e) => task && void onRecord(task, e.target.value as Outcome)}
                        aria-label={`Outcome of ${r.key ?? r.title}`}
                        className="shrink-0 rounded-lg border border-white/10 bg-transparent px-2 py-0.5 text-xs text-slate-300 outline-none"
                      >
                        {choices.map((o) => (
                          <option key={o} value={o}>
                            {OUTCOME_LABEL[o]}
                          </option>
                        ))}
                      </select>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="mt-0.5 text-2xl font-bold tabular-nums text-white">{value}</div>
      <div className="mt-0.5 text-xs text-slate-400">{sub}</div>
    </div>
  )
}
