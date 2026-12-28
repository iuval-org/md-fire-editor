import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Download, KeyRound, Lock, RefreshCw, ShieldCheck, Unlock } from 'lucide-react'
import {
  changePassphrase,
  clearCachedDeviceKey,
  ENCRYPTION_LOSS_WARNING,
  firestoreKeyringBackend,
  formatRecoveryKey,
  generatePassphrase,
  generateRecoveryKey,
  loadCachedDeviceKey,
  parseRecoveryKey,
  setupEncryption,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  type KeyringBackend,
} from '../lib/encryption'

export interface EncryptionPanelProps {
  uid: string
  backend?: KeyringBackend
  onUnlocked?: (key: CryptoKey) => void
  onLocked?: () => void
}

type Mode = 'loading' | 'setup' | 'locked' | 'recover' | 'unlocked'

export function EncryptionPanel({
  uid,
  backend = firestoreKeyringBackend,
  onUnlocked,
  onLocked,
}: EncryptionPanelProps) {
  const [mode, setMode] = useState<Mode>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // Setup state
  const [newPassphrase, setNewPassphrase] = useState(() => generatePassphrase())
  const [recoveryRaw] = useState(() => generateRecoveryKey())
  const [savedPassphrase, setSavedPassphrase] = useState(false)
  const [savedRecovery, setSavedRecovery] = useState(false)
  const [copiedField, setCopiedField] = useState<'passphrase' | 'recovery' | null>(null)

  // Unlock / recover state
  const [unlockPassphrase, setUnlockPassphrase] = useState('')
  const [recoverInput, setRecoverInput] = useState('')

  // Change passphrase state
  const [showChange, setShowChange] = useState(false)
  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [rotatedPassphrase, setRotatedPassphrase] = useState(() => generatePassphrase())
  const [savedRotated, setSavedRotated] = useState(false)

  const recoveryFormatted = formatRecoveryKey(recoveryRaw)

  useEffect(() => {
    let active = true
    async function init() {
      try {
        const cached = await loadCachedDeviceKey(uid)
        if (!active) return
        if (cached) {
          setMode('unlocked')
          return
        }
        const keyring = await backend.load(uid)
        if (!active) return
        setMode(keyring ? 'locked' : 'setup')
      } catch (err) {
        if (!active) return
        setError(err instanceof Error ? err.message : 'Failed to load encryption status.')
        setMode('locked')
      }
    }
    void init()
    return () => {
      active = false
    }
  }, [uid, backend])

  const copyText = useCallback(async (text: string, field: 'passphrase' | 'recovery') => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedField(field)
      setTimeout(() => setCopiedField(null), 1500)
    } catch {
      setError('Could not copy to clipboard.')
    }
  }, [])

  const downloadRecoveryKey = useCallback(() => {
    const content = [
      'firemd Recovery Key',
      '',
      recoveryFormatted,
      '',
      ENCRYPTION_LOSS_WARNING,
      '',
    ].join('\n')
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'firemd-recovery-key.txt'
    a.click()
    URL.revokeObjectURL(url)
  }, [recoveryFormatted])

  const handleSetup = async () => {
    if (!savedPassphrase || !savedRecovery) return
    setBusy(true)
    setError(null)
    try {
      const { key } = await setupEncryption(uid, newPassphrase, recoveryRaw, backend)
      setMode('unlocked')
      setNotice('Encryption enabled and unlocked on this device.')
      onUnlocked?.(key)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enable encryption.')
    } finally {
      setBusy(false)
    }
  }

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!unlockPassphrase.trim()) return
    setBusy(true)
    setError(null)
    try {
      const key = await unlockWithPassphrase(uid, unlockPassphrase.trim(), backend)
      setUnlockPassphrase('')
      setMode('unlocked')
      setNotice('Unlocked on this device.')
      onUnlocked?.(key)
    } catch {
      setError('Incorrect passphrase. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!recoverInput.trim()) return
    setBusy(true)
    setError(null)
    try {
      const raw = parseRecoveryKey(recoverInput.trim())
      const key = await unlockWithRecoveryKey(uid, raw, backend)
      setRecoverInput('')
      setMode('unlocked')
      setNotice('Recovered and unlocked on this device.')
      onUnlocked?.(key)
    } catch {
      setError('Invalid recovery key. Please check and try again.')
    } finally {
      setBusy(false)
    }
  }

  const handleLock = async () => {
    setBusy(true)
    setError(null)
    try {
      await clearCachedDeviceKey(uid)
      setMode('locked')
      setShowChange(false)
      setNotice('Locked on this device.')
      onLocked?.()
    } finally {
      setBusy(false)
    }
  }

  const handleChangePassphrase = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!currentPassphrase.trim() || !savedRotated) return
    setBusy(true)
    setError(null)
    try {
      await changePassphrase(uid, currentPassphrase.trim(), rotatedPassphrase, backend)
      setCurrentPassphrase('')
      setSavedRotated(false)
      setRotatedPassphrase(generatePassphrase())
      setShowChange(false)
      setNotice('Passphrase updated. Your recovery key still works.')
    } catch {
      setError('Could not verify your current passphrase.')
    } finally {
      setBusy(false)
    }
  }

  if (mode === 'loading') {
    return <div className="encryption-panel">Loading encryption status…</div>
  }

  return (
    <div className="encryption-panel" style={{ display: 'grid', gap: 14 }}>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, opacity: 0.85 }}>
        {ENCRYPTION_LOSS_WARNING}
      </p>

      {error && (
        <div role="alert" style={{ color: 'var(--danger, #c62828)', fontSize: 13 }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" style={{ color: 'var(--ok, #2e7d32)', fontSize: 13 }}>
          {notice}
        </div>
      )}

      {mode === 'setup' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div>
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
              1. Save your six-word passphrase
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <code
                data-testid="generated-passphrase"
                style={{ flex: 1, padding: '8px 10px', borderRadius: 6, background: 'var(--surface-2, rgba(0,0,0,0.06))', fontSize: 13 }}
              >
                {newPassphrase}
              </code>
              <button
                type="button"
                className="icon-btn"
                aria-label="Copy passphrase"
                onClick={() => void copyText(newPassphrase, 'passphrase')}
              >
                {copiedField === 'passphrase' ? <Check size={15} /> : <Copy size={15} />}
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Generate a new passphrase"
                onClick={() => {
                  setNewPassphrase(generatePassphrase())
                  setSavedPassphrase(false)
                }}
              >
                <RefreshCw size={15} />
              </button>
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={savedPassphrase}
                onChange={(e) => setSavedPassphrase(e.target.checked)}
              />
              I saved this passphrase somewhere safe
            </label>
          </div>

          <div>
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
              2. Save your recovery key
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <code
                data-testid="generated-recovery-key"
                style={{ flex: 1, padding: '8px 10px', borderRadius: 6, background: 'var(--surface-2, rgba(0,0,0,0.06))', fontSize: 12, wordBreak: 'break-all' }}
              >
                {recoveryFormatted}
              </code>
              <button
                type="button"
                className="icon-btn"
                aria-label="Copy recovery key"
                onClick={() => void copyText(recoveryFormatted, 'recovery')}
              >
                {copiedField === 'recovery' ? <Check size={15} /> : <Copy size={15} />}
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Download recovery key"
                onClick={downloadRecoveryKey}
              >
                <Download size={15} />
              </button>
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={savedRecovery}
                onChange={(e) => setSavedRecovery(e.target.checked)}
              />
              I saved this recovery key somewhere safe
            </label>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !savedPassphrase || !savedRecovery}
            onClick={() => void handleSetup()}
          >
            <ShieldCheck size={15} />
            {busy ? 'Enabling…' : 'Enable encryption'}
          </button>
        </div>
      )}

      {mode === 'locked' && (
        <form onSubmit={(e) => void handleUnlock(e)} style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
            <span>Six-word passphrase</span>
            <input
              type="password"
              value={unlockPassphrase}
              onChange={(e) => setUnlockPassphrase(e.target.value)}
              placeholder="word1 word2 word3 word4 word5 word6"
              autoComplete="current-password"
            />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn-primary" disabled={busy || !unlockPassphrase.trim()}>
              <Unlock size={15} />
              {busy ? 'Unlocking…' : 'Unlock'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setError(null)
                setMode('recover')
              }}
            >
              <KeyRound size={15} />
              Use recovery key
            </button>
          </div>
        </form>
      )}

      {mode === 'recover' && (
        <form onSubmit={(e) => void handleRecover(e)} style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
            <span>Recovery key</span>
            <input
              type="text"
              value={recoverInput}
              onChange={(e) => setRecoverInput(e.target.value)}
              placeholder="XXXX-XXXX-..."
              autoComplete="off"
            />
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn-primary" disabled={busy || !recoverInput.trim()}>
              <Unlock size={15} />
              {busy ? 'Recovering…' : 'Recover'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setError(null)
                setMode('locked')
              }}
            >
              Back to passphrase
            </button>
          </div>
        </form>
      )}

      {mode === 'unlocked' && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>Unlocked on this device</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setShowChange((v) => !v)}>
                Change passphrase
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => void handleLock()}>
                <Lock size={15} />
                Lock
              </button>
            </div>
          </div>

          {showChange && (
            <form onSubmit={(e) => void handleChangePassphrase(e)} style={{ display: 'grid', gap: 10, paddingTop: 8, borderTop: '1px solid var(--border, rgba(0,0,0,0.1))' }}>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                <span>Current passphrase</span>
                <input
                  type="password"
                  value={currentPassphrase}
                  onChange={(e) => setCurrentPassphrase(e.target.value)}
                  autoComplete="current-password"
                />
              </label>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>New six-word passphrase</div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <code style={{ flex: 1, padding: '8px 10px', borderRadius: 6, background: 'var(--surface-2, rgba(0,0,0,0.06))', fontSize: 13 }}>
                    {rotatedPassphrase}
                  </code>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Generate a different new passphrase"
                    onClick={() => {
                      setRotatedPassphrase(generatePassphrase())
                      setSavedRotated(false)
                    }}
                  >
                    <RefreshCw size={15} />
                  </button>
                </div>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={savedRotated}
                    onChange={(e) => setSavedRotated(e.target.checked)}
                  />
                  I saved this new passphrase
                </label>
              </div>
              <button type="submit" className="btn btn-primary" disabled={busy || !currentPassphrase.trim() || !savedRotated}>
                {busy ? 'Updating…' : 'Update passphrase'}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  )
}
