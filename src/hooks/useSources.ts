import { useCallback, useEffect, useState } from 'react'
import { sourcesApi } from '../lib/sourcesApi'
import type { InboxItem, OutboundEvent, SourceSummary } from '../lib/sourceTypes'

/** Connected sources and the inbox, refetched whenever the server says they changed (`revision`). */
export function useSources(revision: number) {
  const [sources, setSources] = useState<SourceSummary[]>([])
  const [inbox, setInbox] = useState<InboxItem[]>([])
  const [outbox, setOutbox] = useState<OutboundEvent[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)

  const reload = useCallback(() => {
    sourcesApi
      .list()
      .then((data) => {
        setSources(data.sources)
        setInbox(data.inbox)
        setOutbox(data.outbox)
        setLoadError(null)
      })
      .catch((err: unknown) => setLoadError(err instanceof Error ? err.message : String(err)))
  }, [])

  useEffect(() => {
    reload()
  }, [reload, revision])

  return { sources, inbox, outbox, loadError, reload }
}

export type UseSources = ReturnType<typeof useSources>
