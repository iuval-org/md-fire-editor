import { Coins, Gauge, HardDrive, MailCheck } from 'lucide-react'
import { localeTag, useT } from '../i18n/index.ts'
import { FREE_TIER, renewalLabel } from '../lib/quota'
import { formatBytes } from '../lib/usage'
import type { QuotaState, WeighedNote } from '../lib/quotaWall'

interface QuotaBandProps {
  /** Which wall the proxy hit: quota, balance, the storage stock or an unverified email. */
  state: QuotaState
  /** ISO instant the daily quota renews; the wall names it, never "later". */
  renewsAt?: string | null
  /** The heaviest note, so the storage wall names it (`quotaWall.heaviestNote`). */
  heaviest?: WeighedNote | null
  /** Opens usage/top-up: the way out of both money walls. */
  onTopUp: () => void
  /** Writes the vault to a file. The wall offers space this way, never by deleting. */
  onExport: () => void
  /** Re-reads the account after the person verified their email, and retries. */
  onCheckVerified: () => void
  /** Injected by tests so the renewal sentence is not clock-dependent. */
  now?: Date
}

const ICONS = {
  'free-exhausted': Gauge,
  'pay-exhausted': Coins,
  'storage-over': HardDrive,
  'email-unverified': MailCheck,
}

/**
 * The plan wall, above the page.
 *
 * `docs/prepaid-usage-model.md` §4: when a write is rejected because of quota,
 * balance or storage, the app says which one it is, when it ends or what it
 * costs, and the action that lifts it. It never says "you don't have permission"
 * — the note is fine — and it never deletes anything: it names the heaviest note
 * and offers the export.
 *
 * Chrome, not page: `ui` size, a hairline under it, the recessed surface, the
 * warning role carrying one icon and no colour-only meaning.
 */
export function QuotaBand({
  state,
  renewsAt = null,
  heaviest = null,
  onTopUp,
  onExport,
  onCheckVerified,
  now,
}: QuotaBandProps) {
  const t = useT()
  const Icon = ICONS[state]

  let message: string
  if (state === 'free-exhausted') {
    const { utc, local } = renewalLabel(renewsAt, now)
    message = t('quotaBand.freeExhausted', {
      quota: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
      utc,
      local,
    })
  } else if (state === 'pay-exhausted') {
    message = t('quotaBand.payExhausted')
  } else if (state === 'email-unverified') {
    message = t('quotaBand.emailUnverified')
  } else {
    const limit = formatBytes(FREE_TIER.storageBytes)
    message =
      heaviest && heaviest.bytes > 0
        ? t('quotaBand.storageOver', {
            limit,
            note: heaviest.title || t('note.untitled'),
            size: formatBytes(heaviest.bytes),
          })
        : t('quotaBand.storageOverNoNote', { limit })
  }

  // The storage wall is about space, not money: exporting is the way out.
  const canTopUp = state !== 'storage-over'
  const canExport = state === 'pay-exhausted' || state === 'storage-over'

  return (
    <div className="quota-band" role="region" aria-label={t('quotaBand.label')}>
      <Icon className="quota-band-icon" size={13} aria-hidden="true" />
      <p className="quota-band-text">{message}</p>
      <div className="quota-band-actions">
        {state === 'email-unverified' && (
          <button type="button" className="quota-band-link" onClick={onCheckVerified}>
            {t('quotaBand.checkVerified')}
          </button>
        )}
        {canTopUp && (
          <button type="button" className="quota-band-link" onClick={onTopUp}>
            {state === 'free-exhausted' ? t('quotaBand.openUsage') : t('quotaBand.topUp')}
          </button>
        )}
        {canExport && (
          <button type="button" className="quota-band-link" onClick={onExport}>
            {t('quotaBand.export')}
          </button>
        )}
      </div>
    </div>
  )
}
