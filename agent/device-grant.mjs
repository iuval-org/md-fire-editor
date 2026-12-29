// Headless device key grant fallback (docs/encryption-plan.md §5.4).
//
// When a machine has no browser, it generates a P-256 ECDH key pair, stores the
// private key locally (OS keychain or 0600 file), publishes only its public key
// and short fingerprint to `deviceGrants/{ownerUid}/requests/{deviceId}`, and
// polls until the owner compares the fingerprint in the web app and delivers a
// wrapped `fmd1` ECDH envelope (`grant/umk` or `grant/fk/{folderId}`).

import { createECDH, createHash } from 'node:crypto'
import { fromB64, openGrant, toB64 } from './fmd1.mjs'
import { defaultAgentName } from './agents.mjs'
import { createSecretStore } from './keychain.mjs'

export const DEVICE_GRANTS_COLLECTION = 'deviceGrants'
export const DEFAULT_POLL_INTERVAL_MS = 2_000
export const DEFAULT_GRANT_TIMEOUT_MS = 5 * 60_000

const DEVICE_KEY_ACCOUNT = 'device-p256-keypair'
const GRANTED_KEYS_ACCOUNT = 'granted-keys'

/** Format SHA-256(publicKeyRaw) first 8 bytes as `XXXX-XXXX-XXXX-XXXX`. */
export function deviceKeyFingerprint(publicKeyRaw) {
  const buf = typeof publicKeyRaw === 'string' ? fromB64(publicKeyRaw) : publicKeyRaw
  const hex = createHash('sha256').update(buf).digest('hex').slice(0, 16).toUpperCase()
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
}

/** Generate a fresh P-256 ECDH key pair (65-byte uncompressed public + 32-byte private). */
export function generateDeviceKeyPair() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const publicKey = new Uint8Array(ecdh.getPublicKey(null, 'uncompressed'))
  const privateKey = new Uint8Array(ecdh.getPrivateKey())
  return {
    publicKey,
    privateKey,
    publicKeyB64: toB64(publicKey),
    privateKeyB64: toB64(privateKey),
    fingerprint: deviceKeyFingerprint(publicKey),
  }
}

/** Load the persisted device key pair or generate and save a new one. */
export async function loadOrCreateDeviceKeyPair(store = createSecretStore()) {
  const existing = await store.get(DEVICE_KEY_ACCOUNT)
  if (existing) {
    try {
      const parsed = JSON.parse(existing)
      if (typeof parsed.publicKeyB64 === 'string' && typeof parsed.privateKeyB64 === 'string') {
        const publicKey = fromB64(parsed.publicKeyB64)
        const privateKey = fromB64(parsed.privateKeyB64)
        return {
          publicKey,
          privateKey,
          publicKeyB64: parsed.publicKeyB64,
          privateKeyB64: parsed.privateKeyB64,
          fingerprint: deviceKeyFingerprint(publicKey),
          storage: 'existing',
        }
      }
    } catch {
      // Corrupt entry; regenerate cleanly.
    }
  }
  const pair = generateDeviceKeyPair()
  const storage = await store.set(
    DEVICE_KEY_ACCOUNT,
    JSON.stringify({ publicKeyB64: pair.publicKeyB64, privateKeyB64: pair.privateKeyB64 })
  )
  return { ...pair, storage }
}

/** Store an unwrapped granted key (base64) in the keychain or 0600 file. */
export async function saveGrantedKey(slot, keyRaw, store = createSecretStore()) {
  let map = {}
  const existing = await store.get(GRANTED_KEYS_ACCOUNT)
  if (existing) {
    try {
      const parsed = JSON.parse(existing)
      if (parsed && typeof parsed === 'object') map = parsed
    } catch {
      map = {}
    }
  }
  map[slot] = { keyB64: toB64(keyRaw), savedAt: new Date().toISOString() }
  return store.set(GRANTED_KEYS_ACCOUNT, JSON.stringify(map))
}

/** Read a previously accepted granted key for `slot`, or null if absent. */
export async function loadGrantedKey(slot, store = createSecretStore()) {
  const existing = await store.get(GRANTED_KEYS_ACCOUNT)
  if (!existing) return null
  try {
    const parsed = JSON.parse(existing)
    const entry = parsed?.[slot]
    return typeof entry?.keyB64 === 'string' ? fromB64(entry.keyB64) : null
  } catch {
    return null
  }
}

/** Firestore path segment for a device grant request. */
export function deviceGrantCollection(ownerUid) {
  return `${DEVICE_GRANTS_COLLECTION}/${ownerUid}/requests`
}

/**
 * Publish this device's public key and fingerprint as a pending grant request.
 * Only public key material is written — never a private or plaintext key.
 */
export async function publishDeviceGrantRequest(
  db,
  { ownerUid, deviceId, deviceUid = db.uid, name, kind = 'cli', keyPair }
) {
  if (!ownerUid) throw new Error('missing ownerUid for device grant request')
  if (!deviceId) throw new Error('missing deviceId for device grant request')
  if (!keyPair?.publicKeyB64) throw new Error('missing device public key')

  const now = new Date()
  const fingerprint = keyPair.fingerprint || deviceKeyFingerprint(keyPair.publicKeyB64)
  const docData = {
    deviceId,
    deviceUid,
    name: String(name || defaultAgentName()).replace(/\s+/g, ' ').trim().slice(0, 80),
    kind,
    publicKey: keyPair.publicKeyB64,
    fingerprint,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  }
  const col = deviceGrantCollection(ownerUid)
  const existing = await db.get(col, deviceId)
  if (existing) {
    // Only overwrite via remove+create if it's a fresh pairing request.
    await db.remove(col, deviceId)
  }
  await db.create(col, deviceId, docData)
  return { ownerUid, deviceId, fingerprint, name: docData.name, kind }
}

/**
 * Unwrap an approved Firestore device grant document using this device's
 * P-256 private key.
 */
export function acceptApprovedGrant(keyPair, requestDoc) {
  if (!requestDoc || requestDoc.status !== 'approved') {
    throw new Error('device grant request is not approved')
  }
  const { grant, slot, folderId } = requestDoc
  if (!grant?.epk || !grant?.ck) {
    throw new Error('approved device grant is missing fmd1 envelope')
  }
  if (typeof slot !== 'string' || (slot !== 'grant/umk' && !slot.startsWith('grant/fk/'))) {
    throw new Error(`invalid grant slot: ${slot}`)
  }
  const opened = openGrant(
    { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey },
    { epk: grant.epk, ck: grant.ck },
    slot
  )
  return {
    slot,
    folderId: folderId ?? null,
    keyId: opened.keyId,
    keyRaw: opened.plaintext,
  }
}

/**
 * Poll Firestore until the owner approves or rejects the device grant request.
 */
export async function pollDeviceGrant(
  db,
  {
    ownerUid,
    deviceId,
    keyPair,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_GRANT_TIMEOUT_MS,
    store = createSecretStore(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }
) {
  const col = deviceGrantCollection(ownerUid)
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const snap = await db.get(col, deviceId)
    const data = snap?.data
    if (data?.status === 'rejected') {
      throw new Error('device grant request was rejected by the owner')
    }
    if (data?.status === 'approved' && data?.grant) {
      const accepted = acceptApprovedGrant(keyPair, data)
      const storage = await saveGrantedKey(accepted.slot, accepted.keyRaw, store)
      accepted.keyRaw.fill(0)
      return { slot: accepted.slot, folderId: accepted.folderId, keyId: accepted.keyId, storage }
    }
    if (Date.now() + intervalMs > deadline) break
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for device grant approval after ${Math.round(timeoutMs / 1000)}s`)
}
