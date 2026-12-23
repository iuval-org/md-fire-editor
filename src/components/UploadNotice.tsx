import { CircleAlert, X } from 'lucide-react'
import { useT } from '../i18n/index.ts'

interface UploadNoticeProps {
  messages: string[]
  onDismiss: () => void
}

/**
 * Files that did not make it into the note, said where they were dropped.
 *
 * Not the shell's bell: that lives in the sidebar footer, which is closed on a
 * phone, and a paste that does nothing visible reads as a broken paste. It
 * borrows the plan wall's band and sticks to the top of the page, because the
 * caret can be a long scroll away from the first line.
 */
export function UploadNotice({ messages, onDismiss }: UploadNoticeProps) {
  const t = useT()
  if (messages.length === 0) return null
  return (
    <div className="quota-band upload-notice" role="alert">
      <CircleAlert className="quota-band-icon" size={12} aria-hidden="true" />
      <div className="quota-band-text">
        {messages.map((message) => (
          <p key={message}>{message}</p>
        ))}
      </div>
      <button
        type="button"
        className="icon-btn icon-btn--sm"
        onClick={onDismiss}
        aria-label={t('notice.dismiss')}
        title={t('notice.dismiss')}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
