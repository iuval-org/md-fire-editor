import { useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { Modal } from './Modal'
import { plural, useT } from '../i18n/index.ts'
import { daysUntilPurge, TRASH_RETENTION_DAYS, type Note } from '../lib/notes'

interface TrashDialogProps {
  notes: Note[]
  onRestore: (noteId: string) => Promise<void>
  onDeletePermanent: (noteId: string) => Promise<void>
  onEmptyTrash: () => Promise<void>
  onClose: () => void
}

/**
 * Trash view for soft-deleted notes. Notes stay recoverable for 30 days before
 * automatic purge; permanent deletion routes through `deleteNote` so
 * `storageBytes` is properly decremented.
 */
export function TrashDialog({
  notes,
  onRestore,
  onDeletePermanent,
  onEmptyTrash,
  onClose,
}: TrashDialogProps) {
  const t = useT()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [emptying, setEmptying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const sorted = notes
    .slice()
    .sort((a, b) => (b.deletedAt?.seconds ?? 0) - (a.deletedAt?.seconds ?? 0))

  const run = async (id: string, action: () => Promise<void>) => {
    if (busyId || emptying) return
    setBusyId(id)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t('notice.noteDeleteFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const runEmpty = async () => {
    if (busyId || emptying || sorted.length === 0) return
    setEmptying(true)
    setError(null)
    try {
      await onEmptyTrash()
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t('notice.noteDeleteFailed'))
    } finally {
      setEmptying(false)
    }
  }

  return (
    <Modal labelledBy="trash-heading" onClose={onClose}>
      <h2 id="trash-heading">{t('trash.title')}</h2>
      <p className="share-hint-box">
        {t('trash.retentionHint', { days: TRASH_RETENTION_DAYS })}
      </p>

      {error && (
        <p className="hint tone-danger" role="alert">
          {error}
        </p>
      )}

      {sorted.length === 0 ? (
        <p className="hint" style={{ padding: '12px 0' }}>
          {t('trash.empty')}
        </p>
      ) : (
        <div className="trash-list" role="list" aria-label={t('trash.title')}>
          {sorted.map((note) => {
            const title = note.title || t('app.untitled')
            const daysLeft = daysUntilPurge(note)
            const busy = busyId === note.id || emptying
            return (
              <div key={note.id} className="trash-row" role="listitem">
                <div className="trash-row-body">
                  <span className="trash-row-title">{title}</span>
                  <span className="trash-row-meta">
                    {plural(daysLeft, {
                      one: t('trash.daysLeftOne', { count: daysLeft }),
                      other: t('trash.daysLeftOther', { count: daysLeft }),
                    })}
                  </span>
                </div>
                <div className="trash-row-actions">
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={busy}
                    aria-label={t('trash.restoreAria', { title })}
                    onClick={() => void run(note.id, () => onRestore(note.id))}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    {t('trash.restore')}
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    aria-label={t('trash.deleteForeverAria', { title })}
                    onClick={() => void run(note.id, () => onDeletePermanent(note.id))}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    {t('trash.deleteForever')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className="modal-actions">
        {sorted.length > 0 && (
          <button
            type="button"
            className="btn danger"
            disabled={Boolean(busyId) || emptying}
            onClick={() => void runEmpty()}
          >
            {emptying ? t('trash.emptying') : t('trash.emptyAction')}
          </button>
        )}
        <button type="button" className="btn ghost" onClick={onClose}>
          {t('trash.close')}
        </button>
      </div>
    </Modal>
  )
}
