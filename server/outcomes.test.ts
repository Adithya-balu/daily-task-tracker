import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentState } from '../src/lib/agentTypes'
import type { StageRecord, WorkflowRun } from '../src/lib/workflowTypes'
import { claudeFigures, isOutcome, OutcomeStore } from './outcomes'
import { Store } from './store'

const stage = (over: Partial<StageRecord>): StageRecord => ({ type: 'agent', loopIndex: 0, costUsd: 0, outcome: 'done', ...over }) as StageRecord
const run = (over: Partial<WorkflowRun>): WorkflowRun =>
  ({ status: 'completed', escalation: null, workflow: { name: 'standard-dev', version: 1 }, startedAt: 500, stages: [], ...over }) as WorkflowRun
const agent = { runs: [{ startedAt: 300 }], totals: { runs: 2, costUsd: 0.25 } } as unknown as AgentState

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-outcomes-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('Claude figures for a task', () => {
  it('add up workflow stages and manual runs, passes, rejections and escalations', () => {
    const runs = [
      run({
        workflow: { name: 'bugfix', version: 2 },
        stages: [
          stage({ costUsd: 0.5 }),
          stage({ type: 'gate', outcome: 'rejected' }),
          stage({ loopIndex: 1, costUsd: 0.25 }),
          stage({ type: 'gate', loopIndex: 1, outcome: 'approved' }),
        ],
      }),
      run({ status: 'escalated', stages: [stage({ costUsd: 0.1 })], startedAt: 200 }),
    ]
    expect(claudeFigures(runs, agent)).toEqual({
      workflowRuns: 2,
      workflow: 'bugfix',
      passes: 3, // 2 in the first run, 1 in the second
      gateRejections: 1,
      escalations: 1,
      manualRuns: 2,
      costUsd: 1.1,
      firstRunAt: 200,
    })
    expect(claudeFigures([], undefined)).toMatchObject({ workflowRuns: 0, passes: 0, costUsd: 0, firstRunAt: null })
  })
})

describe('the outcome store', () => {
  const facts = { taskId: 't1', title: 'Refunds', key: 'PAY-12', sourceId: 's1', projectId: null, focusedSeconds: 1500, pomodoros: 1, startedAt: null, doneAt: 1000 }

  it('records one outcome per task, replacing it when changed, and keeps it across restarts', () => {
    const outcomes = new OutcomeStore(new Store(dir), () => 2000)
    const first = outcomes.record(facts, 'after_fixes', [run({ stages: [stage({ costUsd: 0.5 })] })], undefined)
    // Never seen In progress in the browser: the first Claude run stands in for the start.
    expect(first).toMatchObject({ outcome: 'after_fixes', startedAt: 500, claude: { costUsd: 0.5 }, recordedAt: 2000 })
    outcomes.record(facts, 'as_is', [], undefined)
    const again = new OutcomeStore(new Store(dir))
    expect(again.list().map((r) => [r.taskId, r.outcome])).toEqual([['t1', 'as_is']])
  })

  it("doesn't trust a start after the finish", () => {
    const outcomes = new OutcomeStore(new Store(dir))
    expect(outcomes.record({ ...facts, startedAt: 5000 }, 'manual', [], undefined).startedAt).toBeNull()
  })

  it('knows the outcomes', () => {
    expect(['as_is', 'after_fixes', 'redone', 'abandoned', 'manual', 'skipped'].every(isOutcome)).toBe(true)
    expect(isOutcome('great')).toBe(false)
  })
})
