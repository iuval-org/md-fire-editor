import { useState } from 'react'
import { X } from 'lucide-react'
import { Modal } from './Modal'
import { useT } from '../i18n/index.ts'

interface RenameTagDialogProps {
  current: string
  knownTags: string[]
  onRename: (from: string, to: string) => void
  onClose: () => void
}

/** Renames (or merges) a tag across every note the user can write. */
export function RenameTagDialog({ current, knownTags, onRename, onClose }: RenameTagDialogProps) {
  const t = useT()
  const [from, setFrom] = useState(current)
  const [to, setTo] = useState('')

  const submit = () => {
    const source = from.trim().replace(/^#/, '')
    const target = to.trim().replace(/^#/, '')
    if (!source || !target) return
    onRename(source, target)
    onClose()
  }

  return (
    <Modal labelledBy="rename-tag-heading" onClose={onClose}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 id="rename-tag-heading">{t('renameTag.heading')}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('common.close')}>
            <X size={16} />
          </button>
        </div>

        <label className="hint" htmlFor="rename-from">
          {t('renameTag.from')}
        </label>
        <input
          id="rename-from"
          className="field"
          list="known-tags"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          spellCheck={false}
        />
        <datalist id="known-tags">
          {knownTags.map((tag) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>

        <label className="hint" htmlFor="rename-to">
          {t('renameTag.to')}
        </label>
        <input
          id="rename-to"
          className="field"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
          spellCheck={false}
        />

        <p className="hint">{t('renameTag.hint')}</p>

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn" onClick={submit} disabled={!from.trim() || !to.trim()}>
            {t('renameTag.submit')}
          </button>
        </div>
    </Modal>
  )
}
