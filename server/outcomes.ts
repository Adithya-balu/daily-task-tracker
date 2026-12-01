import type { AgentState } from '../src/lib/agentTypes'
import { type Outcome, type OutcomeRecord } from '../src/lib/outcomes'
import type { WorkflowRun } from '../src/lib/workflowTypes'
import type { Store } from './store'

/**
 * data/outcomes.json: one record per finished task, for the "How Claude is doing" figures in
 * History. The browser says how it turned out and sends what it knows about the task; the Claude
 * figures (runs, passes, rejections, cost) come from the server's own workflow and run records.
 */

const OUTCOMES: readonly Outcome[] = ['as_is', 'after_fixes', 'redone', 'abandoned', 'manual', 'skipped']
export const isOutcome = (v: unknown): v is Outcome => typeof v === 'string' && (OUTCOMES as readonly string[]).includes(v)

/** What the browser knows about the task when you record its outcome. */
export type TaskFacts = {
  taskId: string
  title: string
  key?: string
  sourceId?: string
  projectId: string | null
  focusedSeconds: number
  pomodoros: number
  /** When it first went In progress, if the browser saw that. */
  startedAt: number | null
  doneAt: number
}

/** Claude's share of a task, from its workflow runs and its manual runs. */
export function claudeFigures(runs: WorkflowRun[], agent: AgentState | undefined): OutcomeRecord['claude'] & { firstRunAt: number | null } {
  const stageCost = runs.reduce((sum, run) => sum + run.stages.reduce((s, r) => s + (r.costUsd || 0), 0), 0)
  const passes = runs.reduce((sum, run) => sum + run.stages.reduce((max, r) => Math.max(max, r.loopIndex + 1), run.stages.length ? 1 : 0), 0)
  const rejections = runs.reduce(
    (sum, run) => sum + run.stages.filter((r) => r.type === 'gate' && r.outcome === 'rejected').length,
    0,
  )
  const escalations = runs.filter((run) => run.status === 'escalated' || run.escalation).length
  const starts = [...runs.map((r) => r.startedAt), ...(agent?.runs ?? []).map((r) => r.startedAt)].filter((t) => t > 0)
  return {
    workflowRuns: runs.length,
    // Runs are kept newest first.
    workflow: runs[0]?.workflow.name,
    passes,
    gateRejections: rejections,
    escalations,
    manualRuns: agent?.totals.runs ?? 0,
    costUsd: Math.round((stageCost + (agent?.totals.costUsd ?? 0)) * 10_000) / 10_000,
    firstRunAt: starts.length ? Math.min(...starts) : null,
  }
}

export class OutcomeStore {
  private records: OutcomeRecord[]

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
  ) {
    this.records = store.read<OutcomeRecord[]>('outcomes', [])
  }

  list(): OutcomeRecord[] {
    return [...this.records].sort((a, b) => b.doneAt - a.doneAt)
  }

  /** Records (or changes) a task's outcome. */
  record(facts: TaskFacts, outcome: Outcome, runs: WorkflowRun[], agent: AgentState | undefined): OutcomeRecord {
    const { firstRunAt, ...claude } = claudeFigures(runs, agent)
    const startedAt = facts.startedAt ?? firstRunAt
    const record: OutcomeRecord = {
      taskId: facts.taskId,
      title: facts.title,
      key: facts.key,
      sourceId: facts.sourceId,
      projectId: facts.projectId,
      outcome,
      claude,
      focusedSeconds: facts.focusedSeconds,
      pomodoros: facts.pomodoros,
      startedAt: startedAt && startedAt <= facts.doneAt ? startedAt : null,
      doneAt: facts.doneAt,
      recordedAt: this.now(),
    }
    this.records = [...this.records.filter((r) => r.taskId !== facts.taskId), record]
    this.store.write('outcomes', this.records)
    return record
  }
}
