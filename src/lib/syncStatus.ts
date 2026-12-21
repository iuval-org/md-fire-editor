import { plural, t } from '../i18n/index.ts'
import type { ProviderStatus } from './collab/provider'

/**
 * Sync state has exactly three readable tones. It is shown as a bare dot next
 * to the user's avatar; the word only appears when the dot is tapped, so a
 * healthy connection costs no chrome.
 */
export type SyncTone = 'ok' | 'pending' | 'error'

/**
 * A real failure wins, then anything that means "not on the server yet" (a
 * dropped socket, a cached snapshot, writes in flight), then silence.
 *
 * `offline` exists because the listener keeps serving cached snapshots when the
 * socket is down: without it the dot stayed green while the user typed into a
 * dead connection.
 */
export function syncTone(status: ProviderStatus): SyncTone {
  if (status.local) return 'ok'
  // A plan wall is queued work, not a broken note: the text is here, it just
  // waits for a top-up or the renewal (`docs/prepaid-usage-model.md` §4).
  if (status.quotaState) return 'pending'
  if (status.error) return 'error'
  if (status.offline || status.pendingWrites > 0 || !status.connected) return 'pending'
  return 'ok'
}

export function syncText(status: ProviderStatus): string {
  if (status.local) return t('sync.local')
  if (status.quotaState) return t('sync.paused')
  if (status.error) return t('sync.error')
  if (status.offline) return t('sync.offline')
  if (status.pendingWrites > 0) return t('sync.saving')
  if (!status.connected) return t('sync.connecting')
  return t('sync.synced')
}

/**
 * The sentence under the word, shown when the dot is tapped and announced to
 * screen readers. The word alone cannot say *why*, and "Error de
 * sincronización" without a reason is worse than no status at all.
 */
export function syncDetail(status: ProviderStatus): string | null {
  if (status.local) return t('sync.localDetail')
  // The rejection's own sentence says which wall it is and when it lifts; the
  // band above the page turns it into the action.
  if (status.quotaState) return status.error ?? t('sync.pausedDetail')
  if (status.error) return status.error
  // "Saved here" is a promise the browser has to keep. Until it says the origin
  // is exempt from eviction, the words say what is actually true.
  if (status.offline) {
    return status.storagePersisted === true ? t('sync.offlineDetail') : t('sync.offlineDetailAtRisk')
  }
  if (status.pendingWrites > 0) {
    return plural(status.pendingWrites, {
      one: t('sync.unsentOne', { count: status.pendingWrites }),
      other: t('sync.unsentOther', { count: status.pendingWrites }),
    })
  }
  // "Conectando" already says everything there is to say while it connects.
  return null
}
