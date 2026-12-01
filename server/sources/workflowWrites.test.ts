import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StageRecord, WorkflowRun } from '../../src/lib/workflowTypes'
import { Store } from '../store'
import { Outbox } from './outbox'
import { reportWorkflowProgress, workflowMilestones } from './workflowWrites'

const record = (over: Partial<StageRecord>): StageRecord =>
  ({
    id: `r-${over.stage}-${over.loopIndex ?? 0}`,
    type: 'agent',
    loopIndex: 0,
    attempt: 1,
    status: 'succeeded',
    outcome: 'done',
    summary: '',
    issues: [],
    startedAt: 0,
    endedAt: 1,
    durationMs: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    runId: null,
    sessionId: null,
    ...over,
  }) as StageRecord

function run(over: Partial<WorkflowRun> = {}, linked = true): WorkflowRun {
  return {
    id: 'run1',
    taskId: 'task1',
    workflow: { name: 'standard-dev', version: 1 },
    definition: {
      workflow: 'standard-dev',
      version: 1,
      description: '',
      stages: {
        analysis: { type: 'agent', agent: 'coder', mode: 'plan', next: { done: 'plan_approval' } },
        plan_approval: { type: 'gate', show: 'plan', next: { approved: 'implement' } },
        implement: { type: 'agent', agent: 'coder', mode: 'implement', next: { done: 'review' } },
        review: { type: 'agent', agent: 'reviewer', next: { approved: 'merge_approval' } },
        merge_approval: { type: 'gate', show: 'diff', next: { approved: 'done' } },
      },
    },
    status: 'running',
    currentStage: 'analysis',
    branch: 'daily-focus/refunds-ab12',
    handoff: {
      ticket: {
        title: 'Refunds',
        notes: 'PRIVATE NOTES',
        references: [],
        plan: [],
        projectRules: '',
        ciCommand: '',
        workingDir: '/x',
        addDirs: [],
        ...(linked ? { source: { system: 'Team Task Tracker', sourceId: 's1', externalId: 'c1', key: 'PAY-12', url: 'u', description: 'd' } } : {}),
      },
      plan: null,
      planApproved: false,
      summaries: [],
      feedback: [],
    },
    stages: [],
    ...over,
  } as unknown as WorkflowRun
}

const ids = (r: WorkflowRun) => workflowMilestones(r).map((m) => m.id)

describe('workflow milestones', () => {
  it('report nothing for tasks without a linked ticket', () => {
    expect(workflowMilestones(run({}, false))).toEqual([])
  })

  it('move the card to In progress when the run starts', () => {
    expect(workflowMilestones(run())).toEqual([
      {
        id: 'run1:started',
        fromClaude: false,
        input: { sourceId: 's1', externalId: 'c1', key: 'PAY-12', taskId: 'task1', kind: 'transition', to: 'in_progress', reason: 'Workflow started' },
      },
    ])
  })

  it('post the approved plan, for your OK', () => {
    const r = run({ handoff: { ...run().handoff, plan: { text: '1. Add retries\n2. Test', steps: [] }, planApproved: true } })
    const plan = workflowMilestones(r).find((m) => m.id === 'run1:plan')!
    expect(plan.fromClaude).toBe(true)
    expect(plan.input).toMatchObject({ kind: 'comment', reason: 'The approved plan' })
    expect((plan.input as { body: string }).body).toContain('1. Add retries')
    // An unapproved plan isn't posted.
    expect(ids(run({ handoff: { ...r.handoff, planApproved: false } }))).toEqual(['run1:started'])
  })

  it('post a summary and move to In review when the run waits at the merge gate', () => {
    const stages = [
      record({ stage: 'analysis', summary: 'Planned it.', costUsd: 0.1 }),
      record({ stage: 'plan_approval', type: 'gate', outcome: 'approved' }),
      record({ stage: 'implement', summary: 'Added exponential backoff to refunds.', costUsd: 0.25 }),
      record({ stage: 'review', outcome: 'changes_requested', summary: 'Missing a test.', costUsd: 0.05 }),
      record({ stage: 'implement', loopIndex: 1, summary: 'Added the test.', costUsd: 0.1 }),
      record({ stage: 'review', loopIndex: 1, outcome: 'approved', summary: 'Looks good.', costUsd: 0.05 }),
      record({ stage: 'merge_approval', type: 'gate', status: 'waiting', outcome: null }),
    ]
    const r = run({ status: 'awaiting_gate', currentStage: 'merge_approval', stages })
    const m = workflowMilestones(r)
    expect(m.map((x) => x.id)).toEqual(['run1:started', 'run1:ready:r-merge_approval-0', 'run1:review:r-merge_approval-0'])
    const body = (m[1].input as { body: string }).body
    expect(body).toContain('- implement (pass 2): done — Added the test.')
    expect(body).toContain('- review (pass 2): approved — Looks good.')
    expect(body).toContain('Branch `daily-focus/refunds-ab12`')
    expect(body).toContain('2 passes, about $0.55')
    expect(body).not.toContain('PRIVATE NOTES')
    expect(m[2].input).toMatchObject({ kind: 'transition', to: 'in_review' })
  })

  it('post the summary on completion when the workflow has no merge gate', () => {
    const r = run({ status: 'completed', currentStage: null, stages: [record({ stage: 'implement', summary: 'Fixed.' })] })
    expect(ids(r)).toEqual(['run1:started', 'run1:ready:completed', 'run1:review:completed'])
  })
})

describe('reporting progress through the outbox', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-wfw-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('queues each milestone once, however often the run is saved', () => {
    const outbox = new Outbox(
      new Store(dir),
      { open: async () => ({}) as never, exists: () => true, autoPostComments: () => false, refused: () => {} },
      { emitEffect: () => {}, broadcast: () => {} },
    )
    const r = run({ handoff: { ...run().handoff, plan: { text: 'Plan', steps: [] }, planApproved: true } })
    const enqueue = (input: Parameters<Outbox['enqueue']>[0], opts: { id: string; fromClaude: boolean }) => outbox.enqueue(input, opts)
    reportWorkflowProgress([r], enqueue)
    reportWorkflowProgress([r], enqueue)
    expect(outbox.list().map((e) => [e.id, e.state])).toEqual([
      ['run1:started', 'pending'],
      ['run1:plan', 'awaiting_approval'],
    ])
    outbox.stop()
  })
})
