import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import type { RunRequest } from '../src/lib/agentTypes'
import type { Ticket } from '../src/lib/workflowTypes'
import { AgentHub, HttpError, resolveDir } from './agents'
import { openSSE, readBody, rejectUnsafe, sendJSON } from './http'
import { CLIENT_KEYS, Store, isClientKey } from './store'
import { macKeychain, memorySecrets } from './sources/keychain'
import { SourceError, SourceManager } from './sources/sync'
import { SourceAuthError, SourceRateLimited, SourceRequestError } from './sources/types'
import { openInTerminal, openInVSCode, terminalClosed } from './terminal'
import type { AiConfigStore } from './workflow/aiStore'
import { WorkflowError, type WorkflowEngine } from './workflow/engine'
import { createWorkflowEngine } from './workflow/runners'

/**
 * Local API for Daily Focus, mounted on the Vite dev server under /api.
 * Stores app state as JSON files in data/, runs Claude Code for tasks, and
 * drives tasks through multi-agent workflows (workflows/).
 */
export function dailyFocusApi(): Plugin {
  return {
    name: 'daily-focus-api',
    apply: 'serve',
    configureServer(server) {
      const store = new Store(server.config.root)
      const hub = new AgentHub(store)
      const { engine, ai } = createWorkflowEngine(server.config.root, store, hub)
      // Tokens live in the macOS Keychain; elsewhere only in memory (re-enter them after a restart).
      const sources = new SourceManager(store, hub, process.platform === 'darwin' ? macKeychain() : memorySecrets())
      sources.start()
      server.httpServer?.on('close', () => {
        hub.shutdown()
        sources.stop()
      })

      server.middlewares.use('/api', (req, res) => {
        handle(store, hub, engine, ai, sources, req, res).catch((err: unknown) => {
          if (res.headersSent) return
          if (err instanceof HttpError || err instanceof WorkflowError || err instanceof SourceError) {
            sendJSON(res, err.status, { error: err.message })
          } else if (err instanceof SourceAuthError || err instanceof SourceRequestError) sendJSON(res, 400, { error: err.message })
          else if (err instanceof SourceRateLimited) sendJSON(res, 429, { error: err.message })
          else sendJSON(res, 500, { error: err instanceof Error ? err.message : String(err) })
        })
      })
    },
  }
}

async function handle(
  store: Store,
  hub: AgentHub,
  engine: WorkflowEngine,
  ai: AiConfigStore,
  sources: SourceManager,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const problem = rejectUnsafe(req)
  if (problem) return sendJSON(res, 403, { error: `Forbidden: ${problem}` })

  // Mounted at /api, so req.url is the remainder, e.g. "/state/tasks?ack=..".
  const url = new URL(req.url ?? '/', 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  const method = req.method ?? 'GET'

  // GET /api/state - everything the app needs on load.
  if (method === 'GET' && parts.length === 1 && parts[0] === 'state') {
    const state: Record<string, unknown> = { initialized: store.exists('tasks') }
    for (const key of CLIENT_KEYS) state[key] = store.read(key, null)
    state.revs = store.revsFor(CLIENT_KEYS)
    state.agents = hub.getAgents()
    state.effects = hub.getEffects()
    state.workflowRuns = engine.getRuns()
    return sendJSON(res, 200, state)
  }

  // PUT /api/state/:key?rev=N[&ack=id,id] - save one client-owned file if N is
  // still its current revision, then drop the server effects it now includes.
  if (method === 'PUT' && parts.length === 2 && parts[0] === 'state') {
    const key = parts[1]
    if (!isClientKey(key)) throw new HttpError(404, `Unknown state key: ${key}`)
    const baseRev = Number(url.searchParams.get('rev'))
    const body = await readBody(req)
    const rev = Number.isInteger(baseRev) && url.searchParams.has('rev')
      ? store.writeIfCurrent(key, baseRev, body)
      : null
    if (rev == null) {
      return sendJSON(res, 409, {
        error: 'Changed in another tab or browser',
        conflict: true,
        rev: store.rev(key),
      })
    }
    const ack = url.searchParams.get('ack')
    if (ack) hub.ackEffects(ack.split(',').filter(Boolean))
    return sendJSON(res, 200, { ok: true, rev })
  }

  // GET /api/live - agent state + undelivered effects; fetched whenever the
  // event stream (re)connects so nothing emitted in between is missed.
  if (method === 'GET' && parts.length === 1 && parts[0] === 'live') {
    return sendJSON(res, 200, { agents: hub.getAgents(), effects: hub.getEffects(), workflowRuns: engine.getRuns() })
  }

  // GET /api/events - live agent state + effects.
  if (method === 'GET' && parts.length === 1 && parts[0] === 'events') {
    const send = openSSE(res)
    const unsubscribe = hub.subscribe(send)
    const ping = setInterval(() => res.write(': ping\n\n'), 25000)
    req.on('close', () => {
      clearInterval(ping)
      unsubscribe()
    })
    return
  }

  // GET /api/workflows - built-in and edited workflows with their validation errors.
  if (method === 'GET' && parts.length === 1 && parts[0] === 'workflows') {
    return sendJSON(res, 200, engine.listWorkflows())
  }

  // /api/sources - connected trackers (Team Task Tracker…) and the tasks they assign you.
  if (parts[0] === 'sources') {
    return handleSources(sources, method, parts.slice(1), req, res)
  }

  // /api/ai - workflows and agents edited in the AI section.
  if (parts[0] === 'ai') {
    return handleAi(hub, ai, method, parts.slice(1), req, res)
  }

  // POST /api/check-dir - validate a working folder from the settings UI.
  if (method === 'POST' && parts.length === 1 && parts[0] === 'check-dir') {
    const body = await readBody<{ path?: string }>(req)
    try {
      const resolved = resolveDir(body?.path)
      const isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
      return sendJSON(res, 200, {
        ok: isDir,
        resolved,
        isGitRepo: isDir && fs.existsSync(path.join(resolved, '.git')),
        error: isDir ? null : 'Folder not found',
      })
    } catch (err) {
      return sendJSON(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }

  // /api/tasks/:id/...
  if (parts[0] === 'tasks' && parts.length >= 3) {
    const taskId = parts[1]
    const action = parts[2]

    if (method === 'POST' && action === 'run' && parts.length === 3) {
      const body = await readBody<RunRequest>(req)
      if (!body || typeof body.prompt !== 'string') throw new HttpError(400, 'Missing prompt')
      const runId = hub.startRun(taskId, body)
      return sendJSON(res, 200, { runId })
    }
    if (method === 'POST' && action === 'stop') {
      hub.stop(taskId)
      return sendJSON(res, 200, { ok: true })
    }
    if (method === 'DELETE' && action === 'agent') {
      engine.forget(taskId)
      hub.forget(taskId)
      store.removeWorkflowFiles(taskId)
      return sendJSON(res, 200, { ok: true })
    }
    // /api/tasks/:id/workflow/... - start, gate decisions, resume, cancel, diffs.
    if (action === 'workflow' && parts.length >= 4) {
      return handleWorkflow(store, engine, taskId, method, parts.slice(3), req, res)
    }
    if (method === 'POST' && action === 'ack') {
      hub.acknowledge(taskId)
      return sendJSON(res, 200, { ok: true })
    }
    if (method === 'POST' && action === 'terminal') {
      const host = req.headers.host ?? 'localhost:5173'
      await openInTerminal(hub, taskId, `http://${host}`)
      return sendJSON(res, 200, { ok: true })
    }
    if (method === 'POST' && action === 'vscode') {
      const body = await readBody<{ prompt?: string }>(req)
      await openInVSCode(hub, taskId, body?.prompt ?? '')
      return sendJSON(res, 200, { ok: true })
    }
    if (method === 'POST' && action === 'terminal-closed') {
      terminalClosed(hub, taskId)
      return sendJSON(res, 200, { ok: true })
    }
    // GET /api/tasks/:id/runs/:runId/events - one run's log.
    if (method === 'GET' && action === 'runs' && parts.length === 5 && parts[4] === 'events') {
      const send = openSSE(res)
      const unsubscribe = hub.subscribeRun(taskId, parts[3], (line) => {
        send(line)
        if (line.kind === 'end') res.end()
      })
      req.on('close', unsubscribe)
      return
    }
  }

  sendJSON(res, 404, { error: 'Not found' })
}

type SourceInput = {
  kind?: string
  name?: string
  baseUrl?: string
  token?: string
  enabled?: boolean
  pollSeconds?: number
  taskId?: string
}

async function handleSources(
  sources: SourceManager,
  method: string,
  rest: string[],
  req: IncomingMessage,
  res: ServerResponse,
) {
  const [id, op, externalId, itemOp] = rest
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

  // GET /api/sources - every source (never its token) and the inbox.
  if (method === 'GET' && rest.length === 0) {
    return sendJSON(res, 200, { sources: sources.summaries(), inbox: sources.inbox() })
  }
  // POST /api/sources - connect one; the address and token are checked first.
  if (method === 'POST' && rest.length === 0) {
    const body = (await readBody<SourceInput>(req)) ?? {}
    if (body.kind !== 'ttt') throw new HttpError(400, 'Unknown source kind')
    const created = await sources.add({
      kind: 'ttt',
      name: str(body.name) ?? '',
      baseUrl: str(body.baseUrl) ?? '',
      token: str(body.token) ?? '',
      pollSeconds: typeof body.pollSeconds === 'number' ? body.pollSeconds : undefined,
    })
    return sendJSON(res, 201, created)
  }
  if (!id) throw new HttpError(404, 'Not found')

  if (rest.length === 1 && method === 'PATCH') {
    const body = (await readBody<SourceInput>(req)) ?? {}
    return sendJSON(
      res,
      200,
      await sources.update(id, {
        name: str(body.name),
        baseUrl: str(body.baseUrl),
        token: str(body.token),
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        pollSeconds: typeof body.pollSeconds === 'number' ? body.pollSeconds : undefined,
      }),
    )
  }
  if (rest.length === 1 && method === 'DELETE') {
    await sources.remove(id)
    return sendJSON(res, 200, { ok: true })
  }
  if (rest.length === 2 && method === 'POST' && op === 'test') return sendJSON(res, 200, await sources.test(id))
  if (rest.length === 2 && method === 'POST' && op === 'sync') return sendJSON(res, 200, await sources.sync(id))
  if (rest.length === 2 && method === 'GET' && op === 'projects') {
    return sendJSON(res, 200, { projects: await sources.listProjects(id) })
  }
  // POST /api/sources/:id/items/:externalId/accept|dismiss - inbox decisions.
  if (rest.length === 4 && method === 'POST' && op === 'items' && externalId) {
    if (itemOp === 'accept') {
      const body = await readBody<SourceInput>(req)
      const taskId = str(body?.taskId)
      if (!taskId) throw new HttpError(400, 'Missing taskId')
      sources.accept(id, externalId, taskId)
      return sendJSON(res, 200, { ok: true })
    }
    if (itemOp === 'dismiss') {
      sources.dismiss(id, externalId)
      return sendJSON(res, 200, { ok: true })
    }
  }
  throw new HttpError(404, 'Not found')
}

/** Keeps only a well-formed ticket source from the browser (strings, sensibly sized). */
function ticketSource(raw: unknown): Ticket['source'] {
  if (!raw || typeof raw !== 'object') return undefined
  const s = raw as Record<string, unknown>
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined)
  const system = text(s.system, 100)
  const url = text(s.url, 2000)
  if (!system || !url) return undefined
  return { system, url, key: text(s.key, 50), status: text(s.status, 100), description: text(s.description, 50_000) ?? '' }
}

async function handleAi(
  hub: AgentHub,
  ai: AiConfigStore,
  method: string,
  rest: string[],
  req: IncomingMessage,
  res: ServerResponse,
) {
  const [kind, id] = rest
  if (method === 'GET' && rest.length === 0) return sendJSON(res, 200, ai.load().ai)
  if (rest.length !== 2 || (kind !== 'workflows' && kind !== 'agents')) throw new HttpError(404, 'Not found')

  // PUT /api/ai/:kind/:id - create (baseVersion null) or update.
  if (method === 'PUT') {
    const body = await readBody<{ def?: unknown; rolePrompt?: string; baseVersion?: number | null }>(req)
    const baseVersion = body?.baseVersion ?? null
    const saved =
      kind === 'workflows'
        ? ai.saveWorkflow(id, body?.def, baseVersion)
        : ai.saveAgent(id, body?.def, body?.rolePrompt ?? '', baseVersion)
    hub.broadcast({ type: 'ai' })
    return sendJSON(res, 200, saved)
  }
  // DELETE /api/ai/:kind/:id - delete a custom entry or reset a built-in.
  if (method === 'DELETE') {
    ai.remove(kind === 'workflows' ? 'workflow' : 'agent', id)
    hub.broadcast({ type: 'ai' })
    return sendJSON(res, 200, ai.load().ai)
  }
  throw new HttpError(405, 'Method not allowed')
}

async function handleWorkflow(
  store: Store,
  engine: WorkflowEngine,
  taskId: string,
  method: string,
  rest: string[],
  req: IncomingMessage,
  res: ServerResponse,
) {
  const [op, arg] = rest
  if (method === 'POST' && op === 'start' && rest.length === 1) {
    const body = await readBody<{ workflowId?: string; ticket?: Ticket }>(req)
    const t = body?.ticket
    if (!body?.workflowId || !t || typeof t.title !== 'string' || typeof t.workingDir !== 'string') {
      throw new HttpError(400, 'Missing workflowId or ticket')
    }
    const ticket: Ticket = {
      ...t,
      notes: t.notes ?? '',
      references: t.references ?? [],
      plan: t.plan ?? [],
      projectRules: t.projectRules ?? '',
      ciCommand: t.ciCommand ?? '',
      addDirs: t.addDirs ?? [],
      source: ticketSource(t.source),
    }
    return sendJSON(res, 200, await engine.start(taskId, body.workflowId, ticket))
  }
  if (method === 'POST' && op === 'gate' && rest.length === 1) {
    const body = await readBody<{ decision?: string; comment?: string }>(req)
    if (body?.decision !== 'approved' && body?.decision !== 'rejected') {
      throw new HttpError(400, 'decision must be "approved" or "rejected"')
    }
    return sendJSON(res, 200, engine.decideGate(taskId, body.decision, body.comment ?? ''))
  }
  if (method === 'POST' && op === 'retry' && rest.length === 1) {
    const body = await readBody<{ stage?: string }>(req)
    if (!body?.stage) throw new HttpError(400, 'Missing stage')
    return sendJSON(res, 200, engine.retryFrom(taskId, body.stage))
  }
  if (method === 'POST' && op === 'cancel' && rest.length === 1) {
    return sendJSON(res, 200, engine.cancel(taskId))
  }
  // GET /api/tasks/:id/workflow/diff/:recordId - a stage's branch diff.
  if (method === 'GET' && op === 'diff' && arg && rest.length === 2) {
    let patch: string
    try {
      patch = fs.readFileSync(store.workflowDiffPath(taskId, arg), 'utf8')
    } catch {
      throw new HttpError(404, 'No diff saved for this stage.')
    }
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(patch)
    return
  }
  sendJSON(res, 404, { error: 'Not found' })
}
