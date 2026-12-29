import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, ShieldCheck, X } from 'lucide-react'
import {
  approveDeviceGrant,
  checkKeyPin,
  deviceKeyFingerprint,
  rejectDeviceGrant,
  subscribePendingDeviceGrants,
  type DeviceGrantRequest,
} from '../lib/deviceGrants'
import { withRawUmk } from '../lib/encryption'
import type { Folder } from '../lib/notes'

export interface DeviceGrantsPanelProps {
  uid: string
  folders: Folder[]
  /** Optional override for tests. */
  initialRequests?: DeviceGrantRequest[]
  /** Optional storage override for key pinning tests. */
  pinStorage?: Storage | null
  /** Optional approve handler override for tests. */
  onApprove?: (req: DeviceGrantRequest, target: { kind: 'umk' } | { kind: 'folder'; folderId: string }, passphrase: string) => Promise<void>
  /** Optional reject handler override for tests. */
  onReject?: (deviceId: string) => Promise<void>
}

export function DeviceGrantsPanel({
  uid,
  folders,
  initialRequests,
  pinStorage,
  onApprove,
  onReject,
}: DeviceGrantsPanelProps) {
  const [requests, setRequests] = useState<DeviceGrantRequest[]>(initialRequests ?? [])
  const [computedFps, setComputedFps] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [targets, setTargets] = useState<Record<string, string>>({})
  const [passphrases, setPassphrases] = useState<Record<string, string>>({})
  const [confirmedChanges, setConfirmedChanges] = useState<Record<string, boolean>>({})

  const encryptedFolders = useMemo(
    () => folders.filter((f) => f.encryption?.v === 1 && Boolean(f.encryptedKey)),
    [folders]
  )

  useEffect(() => {
    if (initialRequests) return
    return subscribePendingDeviceGrants(
      uid,
      (next) => setRequests(next),
      (msg) => setError(msg)
    )
  }, [uid, initialRequests])

  useEffect(() => {
    let active = true
    async function compute() {
      const entries: Record<string, string> = {}
      for (const req of requests) {
        if (!req.publicKey) continue
        try {
          entries[req.deviceId] = await deviceKeyFingerprint(req.publicKey)
        } catch {
          entries[req.deviceId] = ''
        }
      }
      if (active) setComputedFps(entries)
    }
    void compute()
    return () => {
      active = false
    }
  }, [requests])

  if (requests.length === 0 && !error && !notice) {
    return null
  }

  const handleApprove = async (req: DeviceGrantRequest) => {
    const selected = targets[req.deviceId] ?? 'umk'
    const passphrase = passphrases[req.deviceId] ?? ''
    const pin = checkKeyPin(req.deviceId, req.publicKey, pinStorage)
    const computedFp = computedFps[req.deviceId]

    if (computedFp && computedFp !== req.fingerprint) {
      setError('Public key fingerprint mismatch. Do not approve this device.')
      return
    }
    if (pin.status === 'changed' && !confirmedChanges[req.deviceId]) {
      setError('Confirm the changed public key fingerprint before approving.')
      return
    }
    if (!passphrase && !onApprove) {
      setError('Enter your encryption passphrase to wrap the key grant.')
      return
    }

    setBusyId(req.deviceId)
    setError(null)
    setNotice(null)
    try {
      if (onApprove) {
        const target =
          selected === 'umk'
            ? ({ kind: 'umk' } as const)
            : ({ kind: 'folder', folderId: selected } as const)
        await onApprove(req, target, passphrase)
      } else {
        await withRawUmk(uid, passphrase, async (umkRaw) => {
          if (selected === 'umk') {
            await approveDeviceGrant(uid, req, { kind: 'umk', umkRaw })
          } else {
            const folder = encryptedFolders.find((f) => f.id === selected)
            if (!folder?.encryptedKey) {
              throw new Error('Selected encrypted folder key is unavailable.')
            }
            await approveDeviceGrant(uid, req, {
              kind: 'folder',
              folderId: folder.id,
              encryptedKey: folder.encryptedKey,
              umkRaw,
            })
          }
        })
      }
      setPassphrases((prev) => ({ ...prev, [req.deviceId]: '' }))
      setNotice(`Approved encrypted grant for ${req.name}.`)
      setRequests((prev) => prev.filter((item) => item.deviceId !== req.deviceId))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  const handleReject = async (req: DeviceGrantRequest) => {
    setBusyId(req.deviceId)
    setError(null)
    setNotice(null)
    try {
      if (onReject) {
        await onReject(req.deviceId)
      } else {
        await rejectDeviceGrant(uid, req.deviceId)
      }
      setRequests((prev) => prev.filter((item) => item.deviceId !== req.deviceId))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="agent-prompt" aria-labelledby="pending-device-grants-title">
      <p id="pending-device-grants-title" className="agent-prompt-title">
        Pending device grants
      </p>
      <p className="hint">
        Compare the short fingerprint with your terminal before approving. Only wrapped fmd1 ECDH envelopes are sent through Firestore.
      </p>

      {requests.map((req) => {
        const pin = checkKeyPin(req.deviceId, req.publicKey, pinStorage)
        const computedFp = computedFps[req.deviceId]
        const fpMismatch = Boolean(computedFp && computedFp !== req.fingerprint)
        const target = targets[req.deviceId] ?? 'umk'
        const isBusy = busyId === req.deviceId

        return (
          <div key={req.deviceId} className="agent-card" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
              <div>
                <div className="agent-name">{req.name}</div>
                <div className="agent-sub">
                  <span className="agent-kind">{req.kind}</span>
                  <span className="agent-meta" style={{ fontFamily: 'monospace' }}>
                    {req.fingerprint}
                  </span>
                </div>
              </div>
              {pin.status === 'changed' || fpMismatch ? (
                <span className="hint tone-danger" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <AlertTriangle size={14} /> Key changed
                </span>
              ) : pin.status === 'trusted' ? (
                <span className="hint tone-ok" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <ShieldCheck size={14} /> Pinned key
                </span>
              ) : (
                <span className="hint">New device (TOFU)</span>
              )}
            </div>

            {fpMismatch && (
              <p className="hint tone-danger" role="alert">
                Reported fingerprint does not match the public key ({computedFp}). Reject this request.
              </p>
            )}

            {pin.status === 'changed' && (
              <div className="hint tone-danger" role="alert">
                <p>
                  Warning: this device previously used fingerprint <code>{pin.previousFingerprint}</code>.
                  Its public key has changed.
                </p>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(confirmedChanges[req.deviceId])}
                    onChange={(e) =>
                      setConfirmedChanges((prev) => ({ ...prev, [req.deviceId]: e.target.checked }))
                    }
                  />
                  I verified the new fingerprint directly on the device
                </label>
              </div>
            )}

            <div className="row">
              <select
                className="field"
                value={target}
                aria-label={`Grant target for ${req.name}`}
                onChange={(e) => setTargets((prev) => ({ ...prev, [req.deviceId]: e.target.value }))}
              >
                <option value="umk">Account master key (UMK)</option>
                {encryptedFolders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    Folder: {folder.name || folder.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>

            <div className="row">
              <input
                type="password"
                className="field"
                placeholder="Encryption passphrase to approve"
                aria-label={`Passphrase for ${req.name}`}
                value={passphrases[req.deviceId] ?? ''}
                onChange={(e) => setPassphrases((prev) => ({ ...prev, [req.deviceId]: e.target.value }))}
                autoComplete="off"
              />
              <button
                className="btn"
                disabled={isBusy || fpMismatch || (pin.status === 'changed' && !confirmedChanges[req.deviceId])}
                onClick={() => void handleApprove(req)}
              >
                <Check size={14} /> Approve
              </button>
              <button
                className="btn ghost"
                disabled={isBusy}
                onClick={() => void handleReject(req)}
              >
                <X size={14} /> Reject
              </button>
            </div>
          </div>
        )
      })}

      {notice && <p className="hint tone-ok">{notice}</p>}
      {error && <p className="hint tone-danger">{error}</p>}
    </section>
  )
}
