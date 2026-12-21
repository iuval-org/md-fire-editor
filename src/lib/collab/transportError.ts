import { t } from '../../i18n/index.ts'
import { isProxyRejection, type QuotaState } from '../quotaWall'
/**
 * What a transport failure means to the person typing.
 *
 * A dropped socket and a rejected write are not the same event, and telling
 * them apart is the difference between "your work is safe, it will sync" and
 * "something is wrong with this note". The strings come from Firestore, so the
 * matching is on message text — the SDK does not expose a stable code here.
 *
 * A plan wall is a third, separate event: the proxy rejected nothing because of
 * the note but because of the account (`docs/prepaid-usage-model.md` §4). It is
 * neither offline nor a failure, and saying "no permission" there was the bug
 * that made a full quota look like a broken document.
 */
export interface TransportFailure {
  /** The backend is unreachable; local edits are queued, nothing is lost. */
  offline: boolean
  /** A real, readable failure, or `null` when the only problem is the network. */
  error: string | null
  /** Set when the write hit a plan wall instead of failing for its own sake. */
  quotaState?: QuotaState
  /** ISO instant the daily wall lifts, when the 402 carried it. */
  renewsAt?: string | null
}

const OFFLINE = /unavailable|offline|network|timeout|deadline|connection|failed to get/i
const PERMISSION = /permission|insufficient/i

export function classifyTransportError(err: unknown): TransportFailure {
  // Before the message matching: a rejection is a wall even when its sentence
  // happens to contain a word the patterns below look for.
  if (isProxyRejection(err)) {
    return { offline: false, error: err.message, quotaState: err.state, renewsAt: err.renewsAt }
  }

  const raw = err instanceof Error ? err.message : String(err)

  if (PERMISSION.test(raw)) {
    return { offline: false, error: t('error.noPermissionEdit') }
  }
  if (OFFLINE.test(raw)) {
    return { offline: true, error: null }
  }
  return { offline: false, error: raw }
}
