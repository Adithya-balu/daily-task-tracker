import { CATEGORY_LABEL, SOURCE_KIND_LABEL, type RemoteSnapshot, type TaskLink } from '../../lib/sourceTypes'
import type { TaskStatus } from '../../lib/types'

/** Only absolute http(s) URLs become links; anything else is shown as text. */
export const isWebUrl = (url: string) => /^https?:\/\//i.test(url)

/**
 * The key of the task a linked task came from ("PAY-12"), opening it in its tracker. Beside it, the
 * tracker's status when it says more than the local one (e.g. "In Review" while you're on it), or
 * "not synced" once the link is detached.
 */
export function LinkChip({
  link,
  remote,
  localStatus,
  showStatus = true,
}: {
  link: TaskLink
  remote?: RemoteSnapshot
  /** Local statuses share their names with categories (todo, in_progress, done): equal means nothing to add. */
  localStatus?: TaskStatus
  showStatus?: boolean
}) {
  const tracker = SOURCE_KIND_LABEL[link.kind] ?? 'the tracker'
  const label = link.key ?? 'Linked'
  const detached = link.state === 'detached'
  const chip = `rounded-full border px-2 py-0.5 font-mono text-[11px] ${
    detached ? 'border-white/10 text-slate-500' : 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
  }`
  return (
    <span className="inline-flex items-center gap-1.5">
      {isWebUrl(link.url) ? (
        <a
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className={chip}
          title={`Open ${label} in ${tracker}`}
        >
          {label}
        </a>
      ) : (
        <span className={chip}>{label}</span>
      )}
      {showStatus && detached && <span title={`No longer assigned to you in ${tracker}`}>not synced</span>}
      {showStatus && !detached && remote && remote.statusCategory !== localStatus && (
        <span title={`Status in ${tracker}`}>{remote.statusName || CATEGORY_LABEL[remote.statusCategory]}</span>
      )}
    </span>
  )
}
