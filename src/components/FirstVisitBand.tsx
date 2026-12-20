import { X } from 'lucide-react'
import { useT } from '../i18n/index.ts'

interface FirstVisitBandProps {
  /** Opens the "Welcome to FireMD" note: the long answer to "what is this?". */
  onOpenTour: () => void
  onDismiss: () => void
}

/**
 * The first visit's one line of context, over the editor.
 *
 * The visitor lands in a real editor with an empty note, which is the product
 * showing itself — but a stranger from a link has no sentence that says what it
 * is. This band is that sentence and nothing more: the name, the tagline, the
 * tour note and the price page, dismissible and remembered per browser. It is
 * chrome, so it follows the frame's rules: `ui` size, a hairline, no accent
 * fill and no shadow.
 */
export function FirstVisitBand({ onOpenTour, onDismiss }: FirstVisitBandProps) {
  const t = useT()
  return (
    <div className="first-visit" role="region" aria-label={t('firstVisit.label')}>
      <p className="first-visit-text">
        <span className="first-visit-name">{t('firstVisit.name')}</span>{' '}
        <span className="first-visit-tagline">{t('firstVisit.tagline')}</span>
      </p>
      <button type="button" className="first-visit-link" onClick={onOpenTour}>
        {t('firstVisit.tour')}
      </button>
      <a className="first-visit-link" href="/pricing/" target="_blank" rel="noreferrer">
        {t('firstVisit.pricing')}
      </a>
      <button
        type="button"
        className="icon-btn icon-btn--sm"
        onClick={onDismiss}
        aria-label={t('firstVisit.dismiss')}
        title={t('firstVisit.dismiss')}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  )
}
