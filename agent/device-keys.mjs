// Per-device P-256 key pair and wrapped key grants (0600 files).
//
// The device private key is generated locally and never leaves the machine.
// Grants arrive wrapped as `fmd1` ECDH envelopes (`{ epk, ck }`) and are opened
// on demand with the device private key — no passphrase is ever stored here.
//
// See docs/encryption-plan.md (§5.4).

import { createECDH, createHash } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fromB64, openGrant, toB64 } from './fmd1.mjs'

function configDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'firemd')
}

export function deviceKeyPath() {
  return join(configDir(), 'device-key.json')
}

export function grantsPath() {
  return join(configDir(), 'grants.json')
}

async function writePrivateJson(filePath, data) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  await chmod(filePath, 0o600)
}

/** Generate a fresh P-256 key pair as raw SEC1 bytes (65B uncompressed pub, 32B scalar priv). */
export function generateDeviceKeyPair() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    publicKey: new Uint8Array(ecdh.getPublicKey(null, 'uncompressed')),
    privateKey: new Uint8Array(ecdh.getPrivateKey()),
  }
}

/** Short human-comparable fingerprint of a device public key (e.g. `ABCD-EF01-2345-6789`). */
export function publicKeyFingerprint(publicKey) {
  const hex = createHash('sha256').update(publicKey).digest('hex').slice(0, 16).toUpperCase()
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
}

export function encodePublicKeyParam(publicKey) {
  return Buffer.from(publicKey).toString('base64url')
}

export function decodePublicKeyParam(text) {
  if (typeof text !== 'string' || !text) throw new Error('missing device public key')
  const bytes = new Uint8Array(Buffer.from(text, 'base64url'))
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error('device public key must be 65-byte uncompressed P-256 SEC1')
  }
  return bytes
}

export function isValidGrant(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.epk === 'string' &&
    value.epk.length > 0 &&
    typeof value.ck === 'string' &&
    value.ck.length > 0
  )
}

export async function loadDeviceKeyPair() {
  try {
    const raw = JSON.parse(await readFile(deviceKeyPath(), 'utf8'))
    if (raw?.v !== 1 || typeof raw.publicKey !== 'string' || typeof raw.privateKey !== 'string') {
      return null
    }
    const publicKey = fromB64(raw.publicKey)
    const privateKey = fromB64(raw.privateKey)
    if (publicKey.length !== 65 || publicKey[0] !== 0x04 || privateKey.length !== 32) {
      return null
    }
    return { publicKey, privateKey }
  } catch {
    return null
  }
}

export async function getOrCreateDeviceKeyPair() {
  const existing = await loadDeviceKeyPair()
  if (existing) return existing
  const pair = generateDeviceKeyPair()
  await writePrivateJson(deviceKeyPath(), {
    v: 1,
    curve: 'P-256',
    publicKey: toB64(pair.publicKey),
    privateKey: toB64(pair.privateKey),
  })
  return pair
}

export async function readGrants() {
  try {
    const raw = JSON.parse(await readFile(grantsPath(), 'utf8'))
    if (raw?.v !== 1) return { v: 1, umk: null, folders: {} }
    return {
      v: 1,
      umk: isValidGrant(raw.umk) ? raw.umk : null,
      folders: raw.folders && typeof raw.folders === 'object' ? { ...raw.folders } : {},
    }
  } catch {
    return { v: 1, umk: null, folders: {} }
  }
}

/** Verify and persist a wrapped UMK grant (`slot: grant/umk`). */
export async function saveUmkGrant(grant) {
  if (!isValidGrant(grant)) throw new Error('invalid UMK grant envelope')
  const pair = await getOrCreateDeviceKeyPair()
  const { plaintext } = openGrant(pair, grant, 'grant/umk')
  if (plaintext.length !== 32) throw new Error('unwrapped UMK must be 32 bytes')
  plaintext.fill(0)
  const current = await readGrants()
  await writePrivateJson(grantsPath(), { ...current, v: 1, umk: { epk: grant.epk, ck: grant.ck } })
}

/** Verify and persist a wrapped folder-key grant (`slot: grant/fk/{folderId}`). */
export async function saveFolderGrant(folderId, grant) {
  if (typeof folderId !== 'string' || !folderId) throw new Error('invalid folderId')
  if (!isValidGrant(grant)) throw new Error('invalid folder grant envelope')
  const pair = await getOrCreateDeviceKeyPair()
  const { keyId, plaintext } = openGrant(pair, grant, `grant/fk/${folderId}`)
  if (plaintext.length !== 32) throw new Error('unwrapped folder key must be 32 bytes')
  plaintext.fill(0)
  const current = await readGrants()
  const nextFolders = {
    ...current.folders,
    [folderId]: { epk: grant.epk, ck: grant.ck, keyId },
  }
  await writePrivateJson(grantsPath(), { ...current, v: 1, folders: nextFolders })
}

/** Open the stored UMK grant using the device private key, or return null. */
export async function loadUnlockedUmk() {
  const pair = await loadDeviceKeyPair()
  if (!pair) return null
  const grants = await readGrants()
  if (!grants.umk) return null
  const { plaintext } = openGrant(pair, grants.umk, 'grant/umk')
  return plaintext.length === 32 ? plaintext : null
}

/** Open a stored folder-key grant using the device private key, or return null. */
export async function loadUnlockedFolderKey(folderId) {
  if (!folderId) return null
  const pair = await loadDeviceKeyPair()
  if (!pair) return null
  const grants = await readGrants()
  const grant = grants.folders?.[folderId]
  if (!isValidGrant(grant)) return null
  const { plaintext } = openGrant(pair, grant, `grant/fk/${folderId}`)
  return plaintext.length === 32 ? plaintext : null
}

export async function clearGrants() {
  await writePrivateJson(grantsPath(), { v: 1, umk: null, folders: {} })
}
