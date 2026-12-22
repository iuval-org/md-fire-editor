import { t, type MessageKey } from '../i18n/index.ts'
import type { QuotaState } from './quotaWall'

/**
 * The sentence for a plan wall, in one place.
 *
 * `docs/prepaid-usage-model.md` §4 says what each wall is and that the cut
 * names the renewal instant or the exact amount; what it does not say is *how
 * many* times. The panel used to explain the wall with one string and the
 * rejected write with another, so the same account state read two different
 * ways depending on which surface you looked at. Both now read it from here.
 *
 * `src/lib/proxy.ts` builds the rejection message from `wallMessage`, and the
 * usage panel renders the same string for the same state — a test asserts the
 * two are equal, not merely similar. The plan band above the page (`QuotaBand`)
 * spells the same state out with the note it blames and the reader's own clock;
 * the sentence a refusal carries belongs here, once.
 */

/** The walls §4 defines that stop a write. Email verification gates the free plan but is not a wall. */
export type WallState = 'free-exhausted' | 'pay-exhausted' | 'storage-over'

const WALL_KEYS = {
  'free-exhausted': 'error.quotaExhausted',
  'pay-exhausted': 'error.balanceExhausted',
  'storage-over': 'error.storageOver',
} as const satisfies Record<WallState, MessageKey>

export function isWallState(value: unknown): value is WallState {
  return value === 'free-exhausted' || value === 'pay-exhausted' || value === 'storage-over'
}

/**
 * The one sentence for a wall. Each names its fix: the renewal (daily quota),
 * the credit ($0 balance) or the export (storage) — never a deletion.
 */
export function wallMessage(state: QuotaState): string {
  if (state === 'email-unverified') return t('error.emailUnverified')
  return t(WALL_KEYS[state])
}
