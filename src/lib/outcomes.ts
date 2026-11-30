/**
 * Measuring whether Claude's work on real tickets pays off (docs/task-sources-design.md §9).
 * Shared by the server and the browser; no Node or DOM imports.
 */

/** How a finished task with Claude's work turned out, in your words. */
export type ClaudeOutcome = 'as_is' | 'after_fixes' | 'redone' | 'abandoned'
/**
 * manual: a linked task finished without Claude, recorded automatically as the baseline.
 * skipped: you chose not to say; left out of every figure.
 */
export type Outcome = ClaudeOutcome | 'manual' | 'skipped'

/** Ordered best to worst; the order of the breakdown bar and its colours. */
export const CLAUDE_OUTCOMES: readonly ClaudeOutcome[] = ['as_is', 'after_fixes', 'redone', 'abandoned']

export const OUTCOME_LABEL: Record<Outcome, string> = {
  as_is: 'Used as is',
  after_fixes: 'Used after my fixes',
  redone: 'Redone by hand',
  abandoned: 'Dropped',
  manual: 'Done by hand (no Claude)',
  skipped: 'Not recorded',
}

/** One finished task (data/outcomes.json), one per task; recording again replaces it. */
export type OutcomeRecord = {
  taskId: string
  title: string
  key?: string
  sourceId?: string
  projectId: string | null
  outcome: Outcome
  claude: {
    workflowRuns: number
    /** The latest run's workflow. */
    workflow?: string
    /** Passes through the workflow (1 = no loop back), summed over runs. */
    passes: number
    gateRejections: number
    escalations: number
    /** Runs started by hand from the Claude tab. */
    manualRuns: number
    /** Workflow stages plus manual runs (API-equivalent estimate). */
    costUsd: number
  }
  focusedSeconds: number
  pomodoros: number
  /** First moved to In progress (or Claude's first run); null if never started before done. */
  startedAt: number | null
  doneAt: number
  recordedAt: number
}

/** Finished more than this long ago when measuring arrived: not asked about. */
export const ASK_WITHIN_MS = 7 * 24 * 60 * 60 * 1000

/**
 * What to do about a task: `ask` how Claude's work turned out, record it automatically as the
 * by-hand baseline (`auto`: linked, no Claude), or nothing (unfinished, recorded, old, personal).
 */
export function outcomeAction(
  task: { status: string; completedAt: number | null; link?: unknown },
  ctx: { usedClaude: boolean; recorded: boolean; now: number },
): 'ask' | 'auto' | null {
  if (task.status !== 'done' || !task.completedAt || ctx.recorded) return null
  if (ctx.now - task.completedAt > ASK_WITHIN_MS) return null
  if (ctx.usedClaude) return 'ask'
  return task.link ? 'auto' : null
}

export function median(values: (number | null | undefined)[]): number | null {
  const xs = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (xs.length === 0) return null
  const mid = Math.floor(xs.length / 2)
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

const leadMs = (r: OutcomeRecord) => (r.startedAt ? r.doneAt - r.startedAt : null)

export type OutcomeSummary = {
  claude: {
    count: number
    counts: Record<ClaudeOutcome, number>
    /** Share whose work was used (as is or after fixes). */
    usedShare: number | null
    asIsShare: number | null
    medianCostUsd: number | null
    medianPasses: number | null
    medianLeadMs: number | null
    medianFocusedSeconds: number | null
  }
  manual: { count: number; medianLeadMs: number | null; medianFocusedSeconds: number | null }
}

/** Figures for tasks finished since `since` (ms); skipped ones are left out. */
export function summarize(records: OutcomeRecord[], since = 0): OutcomeSummary {
  const inRange = records.filter((r) => r.doneAt >= since && r.outcome !== 'skipped')
  const claude = inRange.filter((r): r is OutcomeRecord & { outcome: ClaudeOutcome } => CLAUDE_OUTCOMES.includes(r.outcome as ClaudeOutcome))
  const manual = inRange.filter((r) => r.outcome === 'manual')
  const counts = Object.fromEntries(CLAUDE_OUTCOMES.map((o) => [o, claude.filter((r) => r.outcome === o).length])) as Record<
    ClaudeOutcome,
    number
  >
  const share = (n: number) => (claude.length ? n / claude.length : null)
  return {
    claude: {
      count: claude.length,
      counts,
      usedShare: share(counts.as_is + counts.after_fixes),
      asIsShare: share(counts.as_is),
      medianCostUsd: median(claude.map((r) => r.claude.costUsd)),
      medianPasses: median(claude.filter((r) => r.claude.workflowRuns > 0).map((r) => r.claude.passes)),
      medianLeadMs: median(claude.map(leadMs)),
      medianFocusedSeconds: median(claude.map((r) => r.focusedSeconds)),
    },
    manual: {
      count: manual.length,
      medianLeadMs: median(manual.map(leadMs)),
      medianFocusedSeconds: median(manual.map((r) => r.focusedSeconds)),
    },
  }
}

/** Fewer finished tasks than this and the figures are anecdotes; the view says so. */
export const ENOUGH_TO_JUDGE = 10
