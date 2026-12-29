import { useRef, useState } from 'react'
import { Modal } from './Modal'
import { useT } from '../i18n/index.ts'
import {
  formatFullEncryptionDate,
  BACKUP_RETENTION_DAYS,
  PITR_RETENTION_DAYS,
} from '../lib/encryptedNotes'
import type { ConversionDirection, ConversionProgress, ConversionResult } from '../lib/folderConversion'

interface ConvertFolderDialogProps {
  folderName: string
  direction: ConversionDirection
  /** True when resuming an interrupted encryption on an already-marked folder. */
  resuming?: boolean
  /** Timestamp when encryption finished (for displaying the full-encryption date). */
  encryptedAt?: { seconds: number } | null
  onRun: (
    signal: AbortSignal,
    onProgress: (progress: ConversionProgress) => void
  ) => Promise<ConversionResult>
  onClose: () => void
}

export function ConvertFolderDialog({
  folderName,
  direction,
  resuming = false,
  encryptedAt,
  onRun,
  onClose,
}: ConvertFolderDialogProps) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<ConversionProgress | null>(null)
  const [result, setResult] = useState<ConversionResult | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const alive = useRef(true)

  const retentionDays = Math.max(PITR_RETENTION_DAYS, BACKUP_RETENTION_DAYS)
  const projectedDate = formatFullEncryptionDate(encryptedAt ?? new Date())

  const dismiss = () => {
    abortRef.current?.abort()
    alive.current = false
    onClose()
  }

  const start = async () => {
    if (busy) return
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const outcome = await onRun(controller.signal, (next) => {
        if (alive.current) setProgress(next)
      })
      if (!alive.current) return
      setResult(outcome)
      setBusy(false)
    } catch (e) {
      if (!alive.current) return
      setError(e instanceof Error && e.message ? e.message : String(e))
      setBusy(false)
    }
  }

  const stop = () => {
    abortRef.current?.abort()
  }

  const title =
    direction === 'encrypt'
      ? resuming
        ? t('convertFolder.resumeTitle', { name: folderName })
        : t('convertFolder.encryptTitle', { name: folderName })
      : t('convertFolder.decryptTitle', { name: folderName })

  const percent =
    progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <Modal labelledBy="convert-folder-heading" onClose={dismiss}>
      <h2 id="convert-folder-heading">{title}</h2>

      {!result && (
        <p className="share-hint-box">
          {direction === 'encrypt'
            ? t('convertFolder.encryptBody', {
                date: projectedDate,
                days: retentionDays,
              })
            : t('convertFolder.decryptBody')}
        </p>
      )}

      {progress && busy && (
        <div role="status" aria-live="polite" style={{ marginBottom: '0.75rem' }}>
          <div className="hint" style={{ marginBottom: '0.25rem' }}>
            {t('convertFolder.progress', {
              done: progress.done,
              total: progress.total,
            })}
          </div>
          <progress max={100} value={percent} style={{ width: '100%' }} />
        </div>
      )}

      {result && (
        <p className="share-hint-box" role="status">
          {result.aborted
            ? t('convertFolder.paused', { count: result.converted })
            : result.direction === 'encrypt'
              ? t('convertFolder.encryptDone', {
                  count: result.converted,
                  date: result.fullEncryptionDate ?? projectedDate,
                })
              : t('convertFolder.decryptDone', { count: result.converted })}
        </p>
      )}

      {error && (
        <p className="hint tone-danger" role="alert">
          {error}
        </p>
      )}

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {busy ? (
          <button type="button" className="btn ghost" onClick={stop}>
            {t('convertFolder.stop')}
          </button>
        ) : result ? (
          <button type="button" className="btn" onClick={dismiss}>
            {t('convertFolder.done')}
          </button>
        ) : (
          <>
            <button type="button" className="btn ghost" onClick={dismiss}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn" onClick={() => void start()}>
              {direction === 'encrypt'
                ? resuming
                  ? t('convertFolder.resumeAction')
                  : t('convertFolder.encryptAction')
                : t('convertFolder.decryptAction')}
            </button>
          </>
        )}
      </div>
    </Modal>
  )
}
