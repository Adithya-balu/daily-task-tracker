import { describe, expect, it } from 'vitest'
import { ASK_WITHIN_MS, median, outcomeAction, summarize, type Outcome, type OutcomeRecord } from './outcomes'

const H = 60 * 60 * 1000
const now = 1_000 * H

const rec = (outcome: Outcome, over: Partial<OutcomeRecord> & { cost?: number; passes?: number; runs?: number } = {}): OutcomeRecord => ({
  taskId: `t-${Math.random()}`,
  title: 'T',
  projectId: null,
  outcome,
  claude: { workflowRuns: over.runs ?? 1, passes: over.passes ?? 1, gateRejections: 0, escalations: 0, manualRuns: 0, costUsd: over.cost ?? 0 },
  focusedSeconds: 1800,
  pomodoros: 1,
  startedAt: now - 10 * H,
  doneAt: now,
  recordedAt: now,
  ...over,
})

describe('which finished tasks to ask about', () => {
  const done = { status: 'done', completedAt: now - H }
  it('asks when Claude worked on it, records the baseline for linked tasks without Claude', () => {
    expect(outcomeAction(done, { usedClaude: true, recorded: false, now })).toBe('ask')
    expect(outcomeAction({ ...done, link: {} }, { usedClaude: false, recorded: false, now })).toBe('auto')
    expect(outcomeAction(done, { usedClaude: false, recorded: false, now })).toBeNull() // a personal to-do
  })
  it('leaves alone unfinished, already recorded and old tasks', () => {
    expect(outcomeAction({ ...done, status: 'in_progress' }, { usedClaude: true, recorded: false, now })).toBeNull()
    expect(outcomeAction(done, { usedClaude: true, recorded: true, now })).toBeNull()
    expect(outcomeAction({ ...done, completedAt: now - ASK_WITHIN_MS - 1 }, { usedClaude: true, recorded: false, now })).toBeNull()
  })
})

describe('summary figures', () => {
  it('compare tasks with Claude against the by-hand baseline', () => {
    const s = summarize([
      rec('as_is', { cost: 0.4, passes: 1, startedAt: now - 2 * H }),
      rec('as_is', { cost: 0.6, passes: 2, startedAt: now - 4 * H }),
      rec('after_fixes', { cost: 1.0, passes: 3, startedAt: now - 6 * H }),
      rec('redone', { cost: 2.0, passes: 3, startedAt: null }),
      rec('manual', { startedAt: now - 8 * H, focusedSeconds: 3600 }),
      rec('manual', { startedAt: now - 12 * H, focusedSeconds: 7200 }),
      rec('skipped', { cost: 99 }),
    ])
    expect(s.claude).toEqual({
      count: 4,
      counts: { as_is: 2, after_fixes: 1, redone: 1, abandoned: 0 },
      usedShare: 0.75,
      asIsShare: 0.5,
      medianCostUsd: 0.8,
      medianPasses: 2.5,
      medianLeadMs: 4 * H, // the task never started before done is left out
      medianFocusedSeconds: 1800,
    })
    expect(s.manual).toEqual({ count: 2, medianLeadMs: 10 * H, medianFocusedSeconds: 5400 })
  })

  it('only counts the chosen period, and says nothing when there is nothing', () => {
    const s = summarize([rec('as_is', { doneAt: now - 40 * 24 * H }), rec('redone')], now - 30 * 24 * H)
    expect(s.claude.count).toBe(1)
    expect(s.claude.usedShare).toBe(0)
    const empty = summarize([])
    expect(empty.claude).toMatchObject({ count: 0, usedShare: null, medianCostUsd: null, medianLeadMs: null })
  })

  it('leaves manual Claude runs out of the passes median', () => {
    expect(summarize([rec('as_is', { runs: 0, passes: 0 }), rec('as_is', { passes: 2 })]).claude.medianPasses).toBe(2)
  })

  it('takes medians of what is known', () => {
    expect(median([3, null, 1, undefined, 2])).toBe(2)
    expect(median([])).toBeNull()
  })
})
