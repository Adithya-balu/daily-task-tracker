import { gateView, type StageRecord, type WorkflowRun } from '../../src/lib/workflowTypes'
import type { NewOutbound } from './outbox'

/**
 * What a workflow on a linked task reports back to its source (docs/task-sources-design.md §7):
 *
 * | Workflow                                  | Sent                                                 |
 * | starts                                    | status In progress                                   |
 * | plan approved at the gate                 | comment: the approved plan (needs your OK)           |
 * | reaches a gate showing the diff (merge)   | comment: what each stage did (needs your OK); In review |
 * | completes without such a gate             | the same summary and In review                       |
 *
 * Derived from the run's saved state every time the engine saves it, with ids built from the run,
 * so deriving again (later saves, a restart) never sends anything twice: the outbox ignores ids it
 * has seen. Nothing comes from your notes, resume note or session log, only from workflow output.
 * The branch is named but not linked: Daily Focus never pushes, so it has no URL yet.
 */
export type Milestone = { id: string; input: NewOutbound; fromClaude: boolean }

const STAGE_SUMMARY_CHARS = 400
const PLAN_CHARS = 4000

export function workflowMilestones(run: WorkflowRun): Milestone[] {
  const src = run.handoff.ticket.source
  if (!src?.sourceId || !src.externalId) return []
  const base = { sourceId: src.sourceId, externalId: src.externalId, key: src.key, taskId: run.taskId }
  const out: Milestone[] = [
    { id: `${run.id}:started`, fromClaude: false, input: { ...base, kind: 'transition', to: 'in_progress', reason: 'Workflow started' } },
  ]

  const plan = run.handoff.plan?.text.trim()
  if (run.handoff.planApproved && plan) {
    out.push({ id: `${run.id}:plan`, fromClaude: true, input: { ...base, kind: 'comment', body: planComment(run, plan), reason: 'The approved plan' } })
  }

  const reviewGates = run.stages.filter((r) => r.type === 'gate' && gateView(run, r.stage) === 'diff')
  const ready = (key: string, upTo: number) => {
    const body = summaryComment(run, run.stages.slice(0, upTo))
    out.push({ id: `${run.id}:ready:${key}`, fromClaude: true, input: { ...base, kind: 'comment', body, reason: 'The ready-for-review summary' } })
    out.push({ id: `${run.id}:review:${key}`, fromClaude: false, input: { ...base, kind: 'transition', to: 'in_review', reason: 'Ready for review' } })
  }
  for (const gate of reviewGates) ready(gate.id, run.stages.indexOf(gate))
  if (run.status === 'completed' && reviewGates.length === 0) ready('completed', run.stages.length)
  return out
}

function planComment(run: WorkflowRun, plan: string): string {
  const text = plan.length > PLAN_CHARS ? `${plan.slice(0, PLAN_CHARS)}\n…` : plan
  return [`**Plan approved** (Daily Focus, \`${run.workflow.name}\` workflow, written by Claude):`, text].join('\n\n')
}

/** What each stage before `records`' end did, for the ready-for-review comment. */
export function summaryComment(run: WorkflowRun, records: StageRecord[]): string {
  const work = records.filter((r) => r.type !== 'gate' && r.status === 'succeeded')
  const lines = work.map((r) => {
    const loop = r.loopIndex > 0 ? ` (pass ${r.loopIndex + 1})` : ''
    const outcome = r.outcome ? `: ${r.outcome}` : ''
    const summary = r.summary.trim().replace(/\s+/g, ' ')
    const clipped = summary.length > STAGE_SUMMARY_CHARS ? `${summary.slice(0, STAGE_SUMMARY_CHARS)}…` : summary
    return `- ${r.stage}${loop}${outcome}${clipped ? ` — ${clipped}` : ''}`
  })
  const cost = records.reduce((sum, r) => sum + (r.costUsd || 0), 0)
  const passes = records.reduce((max, r) => Math.max(max, r.loopIndex), 0) + 1
  return [
    `**Ready for review** (Daily Focus, \`${run.workflow.name}\` workflow):`,
    lines.length ? lines.join('\n') : '- (no stage summaries)',
    `Branch \`${run.branch}\`, on the developer's machine; not pushed yet. ${passes} pass${passes === 1 ? '' : 'es'}, about $${cost.toFixed(2)} of Claude usage.`,
  ].join('\n\n')
}

/** Queues every milestone of the task's runs; already-seen ids are ignored by the outbox. */
export function reportWorkflowProgress(
  runs: WorkflowRun[],
  enqueue: (input: NewOutbound, opts: { id: string; fromClaude: boolean }) => unknown,
): void {
  for (const run of runs) {
    for (const m of workflowMilestones(run)) enqueue(m.input, { id: m.id, fromClaude: m.fromClaude })
  }
}
