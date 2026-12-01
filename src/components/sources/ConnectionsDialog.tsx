import { useEffect, useState } from 'react'
import { sourcesApi } from '../../lib/sourcesApi'
import { SOURCE_KIND_LABEL, type SourceSummary } from '../../lib/sourceTypes'
import { Btn, FieldLabel, inputClass } from '../ui'

type Props = {
  sources: SourceSummary[]
  /** Called after any change, so the caller can refetch. */
  onChanged: () => void
  onClose: () => void
}

const STATUS: Record<SourceSummary['status'], { dot: string; label: string }> = {
  ok: { dot: 'bg-emerald-400', label: 'Connected' },
  never: { dot: 'bg-slate-400', label: 'Not checked yet' },
  error: { dot: 'bg-amber-400', label: 'Having trouble' },
  auth_error: { dot: 'bg-rose-400', label: 'Token refused' },
}

/**
 * Trackers Daily Focus pulls your assigned tasks from. Tokens go straight to the local server,
 * which checks them and keeps them in the macOS Keychain; they're never shown again.
 */
export function ConnectionsDialog({ sources, onChanged, onClose }: Props) {
  const [adding, setAdding] = useState(sources.length === 0)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 backdrop-blur-sm sm:p-8" onClick={onClose}>
      <div
        className="animate-pop-in my-auto w-full max-w-2xl rounded-2xl border border-white/10 bg-slate-900/95 p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Connections"
      >
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white">Connections</h2>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white" aria-label="Close">
            &times;
          </button>
        </div>
        <p className="mb-5 text-sm text-slate-400">
          Connect your team's tracker to see the tasks assigned to you under <em>Assigned to you</em> on Today. Your notes,
          plan and timer stay on this machine.
        </p>

        <div className="flex flex-col gap-3">
          {sources.map((s) => (
            <SourceRow key={s.id} source={s} onChanged={onChanged} />
          ))}
        </div>

        {adding ? (
          <AddSource
            onAdded={() => {
              setAdding(false)
              onChanged()
            }}
            onCancel={sources.length ? () => setAdding(false) : undefined}
          />
        ) : (
          <div className="mt-4">
            <Btn onClick={() => setAdding(true)}>+ Connect Team Task Tracker</Btn>
          </div>
        )}
      </div>
    </div>
  )
}

function AddSource({ onAdded, onCancel }: { onAdded: () => void; onCancel?: () => void }) {
  const [name, setName] = useState('Team Task Tracker')
  const [baseUrl, setBaseUrl] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const connect = async () => {
    setBusy(true)
    setError(null)
    try {
      await sourcesApi.add({ kind: 'ttt', name, baseUrl, token })
      setToken('')
      onAdded()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="mt-5 flex flex-col gap-4 rounded-xl border border-white/10 bg-white/[0.02] p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void connect()
      }}
    >
      <div className="text-sm font-semibold text-slate-200">Connect {SOURCE_KIND_LABEL.ttt}</div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label>
          <FieldLabel>Name</FieldLabel>
          <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} maxLength={60} />
        </label>
        <label>
          <FieldLabel>Address</FieldLabel>
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://tasks.example.com"
            className={inputClass}
            required
            autoComplete="url"
          />
        </label>
      </div>
      <label>
        <FieldLabel>Access token</FieldLabel>
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="ttt_pat_…"
          className={`${inputClass} font-mono`}
          required
          autoComplete="off"
        />
        <span className="mt-1 block text-xs text-slate-500">
          In Team Task Tracker, click your name, then create a token under Access tokens. <strong>Read</strong> is enough to see
          your tasks; <strong>read &amp; write</strong> lets Daily Focus post updates back once that's switched on. It's
          stored in your macOS Keychain.
        </span>
      </label>
      {error && <p className="text-sm text-rose-300">{error}</p>}
      <div className="flex justify-end gap-2">
        {onCancel && <Btn onClick={onCancel}>Cancel</Btn>}
        <Btn kind="primary" type="submit" disabled={busy || !baseUrl.trim() || !token.trim()}>
          {busy ? 'Checking…' : 'Connect'}
        </Btn>
      </div>
    </form>
  )
}

function SourceRow({ source, onChanged }: { source: SourceSummary; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [newToken, setNewToken] = useState<string | null>(source.status === 'auth_error' ? '' : null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const status = STATUS[source.status]

  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what)
    setError(null)
    try {
      await fn()
      onChanged()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      onChanged()
      return false
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-xl border border-white/10 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${source.enabled ? status.dot : 'bg-slate-600'}`} />
        <span className="font-medium text-slate-100">{source.name}</span>
        <span className="text-xs text-slate-500">{source.enabled ? status.label : 'Paused'}</span>
        <span className="flex-1" />
        <Btn disabled={busy !== null || !source.enabled} onClick={() => act('sync', () => sourcesApi.sync(source.id))}>
          {busy === 'sync' ? 'Checking…' : 'Check now'}
        </Btn>
        <Btn disabled={busy !== null} onClick={() => act('pause', () => sourcesApi.update(source.id, { enabled: !source.enabled }))}>
          {source.enabled ? 'Pause' : 'Resume'}
        </Btn>
      </div>
      <div className="mt-2 space-y-0.5 text-xs text-slate-400">
        <div className="truncate">{source.baseUrl}</div>
        {source.account && <div>Signed in as {source.account.name}</div>}
        {source.lastSyncAt && <div>Last checked {new Date(source.lastSyncAt).toLocaleString()}</div>}
        {source.lastError && source.status !== 'ok' && <div className="text-amber-300">{source.lastError}</div>}
      </div>
      {error && <p className="mt-2 text-sm text-rose-300">{error}</p>}

      <label className="mt-3 flex items-start gap-2 text-sm text-slate-300">
        <input
          type="checkbox"
          className="mt-1"
          checked={source.autoPostComments}
          disabled={busy !== null}
          onChange={(e) => act('auto', () => sourcesApi.update(source.id, { autoPostComments: e.target.checked }))}
        />
        <span>
          Post Claude's plans and summaries without asking
          <span className="block text-xs text-slate-500">
            Off: they wait on Today for you to read, edit and post. Status changes and your own updates always go
            straight out. Needs a read &amp; write token.
          </span>
        </span>
      </label>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {newToken === null ? (
          <Btn onClick={() => setNewToken('')}>Replace token</Btn>
        ) : (
          <form
            className="flex min-w-0 flex-1 gap-2"
            onSubmit={async (e) => {
              e.preventDefault()
              if (await act('token', () => sourcesApi.update(source.id, { token: newToken }))) setNewToken(null)
            }}
          >
            <input
              type="password"
              value={newToken}
              onChange={(e) => setNewToken(e.target.value)}
              placeholder="New ttt_pat_… token"
              aria-label={`New access token for ${source.name}`}
              className={`${inputClass} min-w-0 flex-1 font-mono`}
              autoComplete="off"
            />
            <Btn kind="primary" type="submit" disabled={busy !== null || !newToken.trim()}>
              {busy === 'token' ? 'Checking…' : 'Save'}
            </Btn>
            <Btn onClick={() => setNewToken(null)}>Cancel</Btn>
          </form>
        )}
        <span className="flex-1" />
        {confirmRemove ? (
          <>
            <span className="text-xs text-slate-400">Tasks already on your board stay, but stop syncing.</span>
            <Btn kind="danger" disabled={busy !== null} onClick={() => act('remove', () => sourcesApi.remove(source.id))}>
              Remove
            </Btn>
            <Btn onClick={() => setConfirmRemove(false)}>Keep</Btn>
          </>
        ) : (
          <Btn kind="danger" onClick={() => setConfirmRemove(true)}>
            Remove…
          </Btn>
        )}
      </div>
    </div>
  )
}
