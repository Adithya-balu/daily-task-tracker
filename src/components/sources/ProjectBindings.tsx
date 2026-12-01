import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { sourcesApi } from '../../lib/sourcesApi'
import type { SourceSummary } from '../../lib/sourceTypes'
import type { Project, ProjectBinding } from '../../lib/types'
import type { WorkflowSummary } from '../../lib/workflowTypes'
import { FieldLabel, inputClass } from '../ui'

type Props = {
  project: Project
  sources: SourceSummary[]
  onChange: (patch: Pick<Project, 'bindings' | 'defaultWorkflowId'>) => void
}

/**
 * Which projects in connected trackers belong to this local project: tasks from them get its
 * working folder, rules and test command when added to Today, and its default workflow.
 */
export function ProjectBindings({ project, sources, onChange }: Props) {
  const [remote, setRemote] = useState<Record<string, { id: string; name: string }[] | string>>({})
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([])
  const bindings = project.bindings ?? []

  useEffect(() => {
    for (const s of sources) {
      sourcesApi
        .projects(s.id)
        .then((list) => setRemote((r) => ({ ...r, [s.id]: list })))
        .catch((err: unknown) => setRemote((r) => ({ ...r, [s.id]: err instanceof Error ? err.message : String(err) })))
    }
    api<WorkflowSummary[]>('/workflows')
      .then((w) => setWorkflows(w.filter((x) => x.valid)))
      .catch(() => {})
  }, [sources])

  if (sources.length === 0) return null

  const toggle = (sourceId: string, p: { id: string; name: string }, on: boolean) => {
    const rest = bindings.filter((b) => !(b.sourceId === sourceId && b.remoteProjectId === p.id))
    const next: ProjectBinding[] = on ? [...rest, { sourceId, remoteProjectId: p.id, remoteProjectName: p.name }] : rest
    onChange({ bindings: next, defaultWorkflowId: project.defaultWorkflowId })
  }

  return (
    <div>
      <div className="mb-2 text-sm font-medium text-slate-300">Tasks from connected trackers</div>
      <p className="mb-3 text-xs text-slate-500">
        Tasks from the projects ticked here join this project when you add them to Today, so Claude works in this
        project's folder with its rules.
      </p>
      <div className="flex flex-col gap-3">
        {sources.map((s) => {
          const list = remote[s.id]
          return (
            <div key={s.id}>
              <FieldLabel>{s.name}</FieldLabel>
              {list === undefined && <p className="text-xs text-slate-500">Loading projects…</p>}
              {typeof list === 'string' && <p className="text-xs text-amber-300">Couldn't load projects: {list}</p>}
              {Array.isArray(list) && list.length === 0 && <p className="text-xs text-slate-500">No projects you can see.</p>}
              {Array.isArray(list) && (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {list.map((p) => {
                    const checked = bindings.some((b) => b.sourceId === s.id && b.remoteProjectId === p.id)
                    return (
                      <label key={p.id} className="flex items-center gap-2 text-sm text-slate-300">
                        <input type="checkbox" checked={checked} onChange={(e) => toggle(s.id, p, e.target.checked)} />
                        {p.name}
                      </label>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
        <label>
          <FieldLabel>Workflow for these tasks</FieldLabel>
          <select
            value={project.defaultWorkflowId ?? ''}
            onChange={(e) => onChange({ bindings, defaultWorkflowId: e.target.value || undefined })}
            className={inputClass}
          >
            <option value="">None (choose per task)</option>
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id}
                {w.description ? ` · ${w.description}` : ''}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs text-slate-500">
            Pre-selected on the task's Workflow tab. Starting it is always your call.
          </span>
        </label>
      </div>
    </div>
  )
}
