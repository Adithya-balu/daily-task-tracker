import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import type { RunRequest } from '../src/lib/agentTypes'
import type { Ticket } from '../src/lib/workflowTypes'
import { AgentHub, HttpError, resolveDir } from './agents'
import { openSSE, readBody, rejectUnsafe, sendJSON } from './http'
import { CLIENT_KEYS, Store, isClientKey } from './store'
import { isOutcome, OutcomeStore } from './outcomes'
import { macKeychain, memorySecrets } from './sources/keychain'
import { Outbox } from './sources/outbox'
import { SourceManager } from './sources/sync'
import { reportWorkflowProgress } from './sources/workflowWrites'
import { SourceAuthError, SourceError, SourceRateLimited, SourceRequestError } from './sources/types'
import { CATEGORY_LABEL, type OutboundWrite, type StatusCategory } from '../src/lib/sourceTypes'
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
      // Tokens live in the macOS Keychain; elsewhere only in memory (re-enter them after a restart).
      const sources = new SourceManager(store, hub, process.platform === 'darwin' ? macKeychain() : memorySecrets())
      const outbox = new Outbox(store, {
        open: (id) => sources.openSource(id),
        exists: (id) => sources.exists(id),
        autoPostComments: (id) => sources.autoPostComments(id),
        refused: (id, err) => sources.refused(id, err),
        changed: (id) => void sources.sync(id).catch(() => {}),
      }, hub)
      sources.attachOutbox(outbox)
      const outcomes = new OutcomeStore(store)
      // Workflows on linked tasks report their progress back to the tracker through the outbox.
      const { engine, ai } = createWorkflowEngine(server.config.root, store, hub, (_taskId, runs) =>
        reportWorkflowProgress(runs, (input, opts) => outbox.enqueue(input, opts)),
      )
      sources.start()
      outbox.start()
      server.httpServer?.on('close', () => {
        hub.shutdown()
        sources.stop()
        outbox.stop()
      })

      server.middlewares.use('/api', (req, res) => {
        handle(store, hub, engine, ai, sources, outbox, outcomes, req, res).catch((err: unknown) => {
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
  outbox: Outbox,
  outcomes: OutcomeStore,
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
    return handleSources(sources, outbox, method, parts.slice(1), req, res)
  }
  // /api/outcomes - how finished tasks turned out, for "How Claude is doing" in History.
  if (parts[0] === 'outcomes' && parts.length === 1) {
    if (method === 'GET') return sendJSON(res, 200, { outcomes: outcomes.list() })
    if (method === 'POST') {
      const b = (await readBody<Record<string, unknown>>(req)) ?? {}
      if (!isOutcome(b.outcome)) throw new HttpError(400, 'Unknown outcome')
      const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined)
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
      const taskId = str(b.taskId, 100)
      const doneAt = num(b.doneAt)
      if (!taskId || doneAt === null) throw new HttpError(400, 'Missing taskId or doneAt')
      const record = outcomes.record(
        {
          taskId,
          title: str(b.title, 300) ?? '',
          key: str(b.key, 50),
          sourceId: str(b.sourceId, 100),
          projectId: str(b.projectId, 100) ?? null,
          focusedSeconds: num(b.focusedSeconds) ?? 0,
          pomodoros: num(b.pomodoros) ?? 0,
          startedAt: num(b.startedAt),
          doneAt,
        },
        b.outcome,
        engine.getRuns()[taskId] ?? [],
        hub.getAgents()[taskId],
      )
      return sendJSON(res, 200, record)
    }
  }

  // /api/outbox - writes to trackers: queue one, approve, retry or discard.
  if (parts[0] === 'outbox') {
    return handleOutbox(sources, outbox, method, parts.slice(1), req, res)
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
      return handleWorkflow(store, engine, sources, taskId, method, parts.slice(3), req, res)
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
  autoPostComments?: boolean
  taskId?: string
}

async function handleSources(
  sources: SourceManager,
  outbox: Outbox,
  method: string,
  rest: string[],
  req: IncomingMessage,
  res: ServerResponse,
) {
  const [id, op, externalId, itemOp] = rest
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

  // GET /api/sources - every source (never its token) and the inbox.
  if (method === 'GET' && rest.length === 0) {
    return sendJSON(res, 200, { sources: sources.summaries(), inbox: sources.inbox(), outbox: outbox.list() })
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
        autoPostComments: typeof body.autoPostComments === 'boolean' ? body.autoPostComments : undefined,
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

type OutboxInput = {
  sourceId?: unknown
  externalId?: unknown
  key?: unknown
  taskId?: unknown
  kind?: unknown
  body?: unknown
  to?: unknown
  url?: unknown
  title?: unknown
  linkKind?: unknown
}

const LINK_KINDS = ['pull_request', 'branch', 'commit', 'other'] as const

/** A write the browser asks for: one you made (a status change, your update, a link). */
function outboundFromBrowser(b: OutboxInput): { write: OutboundWrite; reason: string } {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  if (b.kind === 'comment') {
    const body = str(b.body)
    if (!body) throw new HttpError(400, 'Write something to post')
    return { write: { kind: 'comment', body: body.slice(0, 20_000) }, reason: 'Your update' }
  }
  if (b.kind === 'transition') {
    if (typeof b.to !== 'string' || !(b.to in CATEGORY_LABEL)) throw new HttpError(400, 'Unknown status')
    return { write: { kind: 'transition', to: b.to as StatusCategory }, reason: `Status ${CATEGORY_LABEL[b.to as StatusCategory]}` }
  }
  if (b.kind === 'link') {
    const url = str(b.url)
    let ok = false
    try {
      const u = new URL(url)
      ok = (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname
    } catch {
      ok = false
    }
    if (!ok || url.length > 2000) throw new HttpError(400, 'Use an http or https link')
    const linkKind = LINK_KINDS.find((k) => k === b.linkKind) ?? 'other'
    return { write: { kind: 'link', url, title: str(b.title).slice(0, 200) || url.slice(0, 200), linkKind }, reason: 'A link' }
  }
  throw new HttpError(400, 'Unknown kind of update')
}

async function handleOutbox(
  sources: SourceManager,
  outbox: Outbox,
  method: string,
  rest: string[],
  req: IncomingMessage,
  res: ServerResponse,
) {
  // POST /api/outbox - queue a write you made; it goes out straight away (and is retried).
  if (method === 'POST' && rest.length === 0) {
    const b = (await readBody<OutboxInput>(req)) ?? {}
    const sourceId = typeof b.sourceId === 'string' ? b.sourceId : ''
    const externalId = typeof b.externalId === 'string' ? b.externalId : ''
    if (!sources.exists(sourceId) || !externalId) throw new HttpError(400, 'That task is not linked to a connected source')
    const { write, reason } = outboundFromBrowser(b)
    const event = outbox.enqueue({
      ...write,
      sourceId,
      externalId,
      key: typeof b.key === 'string' ? b.key.slice(0, 50) : undefined,
      taskId: typeof b.taskId === 'string' ? b.taskId : null,
      reason,
    })
    return sendJSON(res, 201, event)
  }
  const [id, op] = rest
  if (method === 'POST' && rest.length === 2 && id) {
    if (op === 'post') {
      const b = await readBody<{ body?: unknown }>(req)
      outbox.approve(id, typeof b?.body === 'string' ? b.body : undefined)
      return sendJSON(res, 200, { ok: true })
    }
    if (op === 'retry') {
      outbox.retry(id)
      return sendJSON(res, 200, { ok: true })
    }
    if (op === 'discard') {
      outbox.discard(id)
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
  return {
    system,
    url,
    key: text(s.key, 50),
    status: text(s.status, 100),
    description: text(s.description, 50_000) ?? '',
    sourceId: text(s.sourceId, 100),
    externalId: text(s.externalId, 100),
  }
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
  sources: SourceManager,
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
    // People's latest comments on the ticket (review notes, answers) go into the prompts too.
    const src = ticket.source
    if (src?.sourceId && src.externalId && sources.exists(src.sourceId)) {
      try {
        src.comments = (await sources.recentComments(src.sourceId, src.externalId)).map(({ author, body, createdAt }) => ({ author, body, createdAt }))
      } catch {
        // Unreachable tracker: start without them rather than not at all.
      }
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
