import { useCallback, useEffect, useState } from 'react'
import type { Outcome, OutcomeRecord } from '../lib/outcomes'
import { outcomesApi } from '../lib/outcomesApi'
import type { Task } from '../lib/types'

/** Recorded outcomes of finished tasks, and recording a new one. */
export function useOutcomes() {
  const [records, setRecords] = useState<OutcomeRecord[] | null>(null)

  const reload = useCallback(() => {
    outcomesApi.list().then(setRecords, () => setRecords((r) => r ?? []))
  }, [])
  useEffect(reload, [reload])

  const record = useCallback(async (task: Task, outcome: Outcome) => {
    const saved = await outcomesApi.record(task, outcome)
    setRecords((rs) => [saved, ...(rs ?? []).filter((r) => r.taskId !== saved.taskId)])
    return saved
  }, [])

  return { records, record, reload }
}

export type UseOutcomes = ReturnType<typeof useOutcomes>
