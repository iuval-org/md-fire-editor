/**
 * Headless device grant fallback (docs/encryption-plan.md §5.4).
 *
 * Manages pending device public key registrations stored under
 * `deviceGrants/{uid}/requests/{deviceId}`, computes short SHA-256
 * fingerprints, maintains TOFU public key pinning in localStorage, and
 * delivers wrapped `fmd1` ECDH envelopes (`grant/umk` or `grant/fk/{folderId}`).
 */

import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore'
import { db } from '../firebase'
import { aesKey, fromB64, grantTo, open, type Grant } from './fmd1'

export const DEVICE_GRANTS_COLLECTION = 'deviceGrants'
export const PINNED_KEYS_STORAGE_KEY = 'firemd:pinned-device-keys:v1'

export type DeviceGrantStatus = 'pending' | 'approved' | 'rejected'
export type DeviceKind = 'cli' | 'agent' | 'desktop'

export interface DeviceGrantRequest {
  id: string
  deviceId: string
  deviceUid: string
  name: string
  kind: DeviceKind
  publicKey: string
  fingerprint: string
  status: DeviceGrantStatus
  slot?: string
  folderId?: string | null
  keyId?: string
  grant?: Grant
  createdAt: Date | null
  updatedAt: Date | null
  approvedAt?: Date | null
  approvedBy?: string | null
}

export interface PinnedDeviceKey {
  publicKey: string
  fingerprint: string
  firstSeenAt: number
  lastSeenAt: number
}

export type KeyPinStatus = 'new' | 'trusted' | 'changed'

export interface KeyPinCheck {
  status: KeyPinStatus
  previousFingerprint?: string
  previousSeenAt?: number
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value
  const ts = value as { toDate?: () => Date } | null
  return typeof ts?.toDate === 'function' ? ts.toDate() : null
}

/** Format SHA-256(publicKeyRaw) first 8 bytes as `XXXX-XXXX-XXXX-XXXX`. */
export async function deviceKeyFingerprint(publicKey: Uint8Array | string): Promise<string> {
  const bytes = typeof publicKey === 'string' ? fromB64(publicKey) : publicKey
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', ab))
  let hex = ''
  for (let i = 0; i < 8; i++) {
    hex += digest[i].toString(16).padStart(2, '0').toUpperCase()
  }
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
}

// ---------- TOFU key pinning ----------

export function loadPinnedKeys(storage: Storage | null = defaultStorage()): Record<string, PinnedDeviceKey> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(PINNED_KEYS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, PinnedDeviceKey>) : {}
  } catch {
    return {}
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function checkKeyPin(
  deviceId: string,
  publicKeyB64: string,
  storage: Storage | null = defaultStorage()
): KeyPinCheck {
  const pinned = loadPinnedKeys(storage)[deviceId]
  if (!pinned) return { status: 'new' }
  if (pinned.publicKey === publicKeyB64) {
    return {
      status: 'trusted',
      previousFingerprint: pinned.fingerprint,
      previousSeenAt: pinned.firstSeenAt,
    }
  }
  return {
    status: 'changed',
    previousFingerprint: pinned.fingerprint,
    previousSeenAt: pinned.firstSeenAt,
  }
}

export function pinDeviceKey(
  deviceId: string,
  publicKeyB64: string,
  fingerprint: string,
  storage: Storage | null = defaultStorage()
): void {
  if (!storage) return
  const all = loadPinnedKeys(storage)
  const now = Date.now()
  const existing = all[deviceId]
  all[deviceId] = {
    publicKey: publicKeyB64,
    fingerprint,
    firstSeenAt: existing && existing.publicKey === publicKeyB64 ? existing.firstSeenAt : now,
    lastSeenAt: now,
  }
  try {
    storage.setItem(PINNED_KEYS_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // Ignore storage quota errors; UI still warns on in-memory checks.
  }
}

export function unpinDeviceKey(
  deviceId: string,
  storage: Storage | null = defaultStorage()
): void {
  if (!storage) return
  const all = loadPinnedKeys(storage)
  if (!(deviceId in all)) return
  delete all[deviceId]
  try {
    storage.setItem(PINNED_KEYS_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // Ignore storage errors.
  }
}

// ---------- Grant wrapping ----------

export interface GrantTargetUmk {
  kind: 'umk'
  umkRaw: Uint8Array
}

export interface GrantTargetFolder {
  kind: 'folder'
  folderId: string
  encryptedKey: string
  umkRaw: Uint8Array
  epoch?: number
}

export type GrantTarget = GrantTargetUmk | GrantTargetFolder

/** Build a wrapped `fmd1` ECDH envelope payload without exposing plaintext keys. */
export async function buildDeviceGrantPayload(
  approverUid: string,
  recipientPublicKeyB64: string,
  target: GrantTarget
): Promise<{
  status: 'approved'
  slot: string
  folderId: string | null
  keyId: string
  grant: Grant
  approvedBy: string
}> {
  const recipientPub = fromB64(recipientPublicKeyB64)
  if (target.kind === 'umk') {
    const slot = 'grant/umk'
    const keyId = 'umk'
    const grant = await grantTo(recipientPub, target.umkRaw, { keyId, slot })
    return {
      status: 'approved',
      slot,
      folderId: null,
      keyId,
      grant,
      approvedBy: approverUid,
    }
  }

  const umkKey = await aesKey(target.umkRaw)
  const { plaintext: fkRaw } = await open(umkKey, fromB64(target.encryptedKey), {
    slot: `wrap/fk/${target.folderId}`,
    noteVersion: 0,
  })
  try {
    const slot = `grant/fk/${target.folderId}`
    const keyId = `${target.folderId}:${target.epoch ?? 1}`
    const grant = await grantTo(recipientPub, fkRaw, { keyId, slot })
    return {
      status: 'approved',
      slot,
      folderId: target.folderId,
      keyId,
      grant,
      approvedBy: approverUid,
    }
  } finally {
    fkRaw.fill(0)
  }
}

// ---------- Firestore operations ----------

function toDeviceGrantRequest(id: string, data: Record<string, unknown>): DeviceGrantRequest {
  return {
    id,
    deviceId: typeof data.deviceId === 'string' ? data.deviceId : id,
    deviceUid: typeof data.deviceUid === 'string' ? data.deviceUid : '',
    name: typeof data.name === 'string' && data.name ? data.name : 'Headless device',
    kind: data.kind === 'agent' || data.kind === 'desktop' ? data.kind : 'cli',
    publicKey: typeof data.publicKey === 'string' ? data.publicKey : '',
    fingerprint: typeof data.fingerprint === 'string' ? data.fingerprint : '',
    status:
      data.status === 'approved' || data.status === 'rejected' ? data.status : 'pending',
    slot: typeof data.slot === 'string' ? data.slot : undefined,
    folderId: typeof data.folderId === 'string' ? data.folderId : null,
    keyId: typeof data.keyId === 'string' ? data.keyId : undefined,
    grant:
      data.grant && typeof data.grant === 'object'
        ? (data.grant as Grant)
        : undefined,
    createdAt: toDate(data.createdAt),
    updatedAt: toDate(data.updatedAt),
    approvedAt: toDate(data.approvedAt),
    approvedBy: typeof data.approvedBy === 'string' ? data.approvedBy : null,
  }
}

export function subscribePendingDeviceGrants(
  uid: string,
  onChange: (requests: DeviceGrantRequest[]) => void,
  onError: (message: string) => void
): () => void {
  if (!db) return () => undefined
  const q = query(
    collection(db, DEVICE_GRANTS_COLLECTION, uid, 'requests'),
    orderBy('createdAt', 'desc')
  )
  return onSnapshot(
    q,
    (snap) => {
      const pending = snap.docs
        .map((d) => toDeviceGrantRequest(d.id, d.data()))
        .filter((req) => req.status === 'pending')
      onChange(pending)
    },
    (err) => onError(err.message)
  )
}

export async function approveDeviceGrant(
  ownerUid: string,
  request: DeviceGrantRequest,
  target: GrantTarget
): Promise<void> {
  if (!db) throw new Error('Firestore is not initialized')
  const computed = await deviceKeyFingerprint(request.publicKey)
  if (computed !== request.fingerprint) {
    throw new Error('Device public key fingerprint mismatch; refusing to approve.')
  }
  const payload = await buildDeviceGrantPayload(ownerUid, request.publicKey, target)
  const ref = doc(db, DEVICE_GRANTS_COLLECTION, ownerUid, 'requests', request.deviceId)
  await updateDoc(ref, {
    ...payload,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  })
  pinDeviceKey(request.deviceId, request.publicKey, computed)
}

export async function rejectDeviceGrant(ownerUid: string, deviceId: string): Promise<void> {
  if (!db) throw new Error('Firestore is not initialized')
  const ref = doc(db, DEVICE_GRANTS_COLLECTION, ownerUid, 'requests', deviceId)
  await updateDoc(ref, {
    status: 'rejected',
    updatedAt: serverTimestamp(),
  })
}
