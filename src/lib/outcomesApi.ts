import { api } from './api'
import type { Outcome, OutcomeRecord } from './outcomes'
import type { Task } from './types'

/** The local server's /api/outcomes. The Claude figures are added by the server. */
export const outcomesApi = {
  list: async () => (await api<{ outcomes: OutcomeRecord[] }>('/outcomes')).outcomes,
  record: (task: Task, outcome: Outcome) =>
    api<OutcomeRecord>('/outcomes', {
      method: 'POST',
      body: {
        outcome,
        taskId: task.id,
        title: task.title,
        key: task.link?.key,
        sourceId: task.link?.sourceId,
        projectId: task.projectId,
        focusedSeconds: task.focusedSeconds,
        pomodoros: task.pomodorosCompleted,
        startedAt: task.startedAt ?? null,
        doneAt: task.completedAt ?? Date.now(),
      },
    }),
}
