import { LogIn } from 'lucide-react'
import { Modal } from './Modal'
import { useT, localeTag } from '../i18n/index.ts'
import { FREE_TIER } from '../lib/quota'
import { formatBytes } from '../lib/usage'
import type { GatedAction } from '../lib/guestMode'

interface SignInRequiredDialogProps {
  /** What the visitor tried to do, so the heading names it. */
  action: GatedAction
  onSignIn: () => void
  onClose: () => void
}

/**
 * The answer to "export" or "import" without a session.
 *
 * Both actions move a whole vault through the server, so a visitor backed by the
 * local store cannot run them. Rather than a disabled button with no reason, the
 * attempt explains what is missing — a free account, one click, no card — and
 * puts the sign-in button where the action was. The quota numbers come from
 * `FREE_TIER`, so the promise cannot drift from what the app enforces.
 */
export function SignInRequiredDialog({ action, onSignIn, onClose }: SignInRequiredDialogProps) {
  const t = useT()

  return (
    <Modal labelledBy="sign-in-required-heading" onClose={onClose}>
      <h2 id="sign-in-required-heading">
        {action === 'import' ? t('gate.importTitle') : t('gate.exportTitle')}
      </h2>
      <p className="share-hint-box">{t('gate.body')}</p>
      <p className="hint">
        {t('gate.freeQuota', {
          storage: formatBytes(FREE_TIER.storageBytes),
          human: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
          agent: FREE_TIER.agentOpsPerDay.toLocaleString(localeTag()),
        })}
      </p>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn ghost" onClick={onClose}>
          {t('gate.notNow')}
        </button>
        <button type="button" className="btn" onClick={onSignIn}>
          <LogIn size={14} /> {t('auth.signIn')}
        </button>
      </div>
    </Modal>
  )
}
