/**
 * `fmd1` envelope and keyring library for Node (`node:crypto` + `node:zlib`).
 *
 * Wire format:
 *   bytes = version(1)=0x01 | flags(1) | keyIdLen(1) | keyId(keyIdLen) | nonce(12) | AES-256-GCM(ciphertext + tag)
 *   flags = bit 0: plaintext was gzipped before encryption
 *   AAD   = header(version | flags | keyIdLen | keyId) | utf8("fmd1\n" + slot + "\nv" + noteVersion)
 *
 * No UI and no call sites live here. See docs/encryption-plan.md (§5.1, §5.2, §5.6).
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  hkdfSync,
  pbkdf2Sync,
  randomBytes,
} from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

export const FMD1_VERSION = 1
export const FLAG_GZIP = 1
export const PBKDF2_ITERATIONS = 600_000
export const KDF_NAME = 'pbkdf2-sha256'

export const toB64 = (bytes) => Buffer.from(bytes).toString('base64')
export const fromB64 = (text) => new Uint8Array(Buffer.from(text, 'base64'))
export const randomKey = () => new Uint8Array(randomBytes(32))

export function normalizePassphrase(passphrase) {
  return passphrase.normalize('NFKC')
}

function assertNoteVersion(noteVersion) {
  if (!Number.isInteger(noteVersion) || noteVersion < 0) {
    throw new Error(`invalid noteVersion: ${noteVersion}`)
  }
}

function buildAad(head, slot, noteVersion) {
  assertNoteVersion(noteVersion)
  return Buffer.concat([head, Buffer.from(`fmd1\n${slot}\nv${noteVersion}`, 'utf8')])
}

export function derivePassphraseKey(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new Error(`invalid PBKDF2 iterations: ${iterations}`)
  }
  return new Uint8Array(
    pbkdf2Sync(Buffer.from(normalizePassphrase(passphrase), 'utf8'), salt, iterations, 32, 'sha256')
  )
}

export function deriveRecoveryKey(recoveryKeyRaw) {
  if (recoveryKeyRaw.length !== 32) {
    throw new Error(`recovery key must be 32 bytes, got ${recoveryKeyRaw.length}`)
  }
  return new Uint8Array(hkdfSync('sha256', recoveryKeyRaw, Buffer.alloc(0), Buffer.from('fmd1 recovery', 'utf8'), 32))
}

export function seal(keyRaw, plain, { keyId, slot, noteVersion, gzip = false }) {
  if (keyRaw.length !== 32) throw new Error(`AES-256 key must be 32 bytes, got ${keyRaw.length}`)
  const keyIdBytes = Buffer.from(keyId, 'utf8')
  if (keyIdBytes.length === 0 || keyIdBytes.length > 255) {
    throw new Error(`keyId must be 1..255 UTF-8 bytes, got ${keyIdBytes.length}`)
  }
  const flags = gzip ? FLAG_GZIP : 0
  const head = Buffer.concat([Buffer.from([FMD1_VERSION, flags, keyIdBytes.length]), keyIdBytes])
  const nonce = randomBytes(12)
  const body = gzip ? gzipSync(plain) : Buffer.from(plain)
  const cipher = createCipheriv('aes-256-gcm', keyRaw, nonce)
  cipher.setAAD(buildAad(head, slot, noteVersion))
  const enc = Buffer.concat([cipher.update(body), cipher.final()])
  const tag = cipher.getAuthTag()
  return new Uint8Array(Buffer.concat([head, nonce, enc, tag]))
}

export function peekKeyId(bytes) {
  const buf = Buffer.from(bytes)
  if (buf.length < 3) throw new Error('truncated fmd1 envelope')
  if (buf[0] !== FMD1_VERSION) throw new Error(`unknown fmd1 envelope version: ${buf[0]}`)
  const keyIdLen = buf[2]
  if (keyIdLen === 0) throw new Error('empty fmd1 keyId')
  if (buf.length < 3 + keyIdLen + 12 + 16) throw new Error('truncated fmd1 envelope')
  return buf.subarray(3, 3 + keyIdLen).toString('utf8')
}

export function open(keyRaw, bytes, { slot, noteVersion }) {
  if (keyRaw.length !== 32) throw new Error(`AES-256 key must be 32 bytes, got ${keyRaw.length}`)
  const buf = Buffer.from(bytes)
  if (buf.length < 3) throw new Error('truncated fmd1 envelope')
  if (buf[0] !== FMD1_VERSION) throw new Error(`unknown fmd1 envelope version: ${buf[0]}`)
  const flags = buf[1]
  const keyIdLen = buf[2]
  if (keyIdLen === 0) throw new Error('empty fmd1 keyId')
  const headEnd = 3 + keyIdLen
  const nonceEnd = headEnd + 12
  if (buf.length < nonceEnd + 16) throw new Error('truncated fmd1 envelope')

  const head = buf.subarray(0, headEnd)
  const keyId = buf.subarray(3, headEnd).toString('utf8')
  const nonce = buf.subarray(headEnd, nonceEnd)
  const ciphertext = buf.subarray(nonceEnd, buf.length - 16)
  const tag = buf.subarray(buf.length - 16)

  const decipher = createDecipheriv('aes-256-gcm', keyRaw, nonce)
  decipher.setAAD(buildAad(head, slot, noteVersion))
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  const plaintext = flags & FLAG_GZIP ? gunzipSync(decrypted) : decrypted
  return { keyId, plaintext: new Uint8Array(plaintext) }
}

export function createKeyring(passphrase, recoveryKeyRaw, umkRaw = randomKey(), opts = {}) {
  const salt = opts.salt ?? new Uint8Array(randomBytes(16))
  const iterations = opts.iterations ?? PBKDF2_ITERATIONS
  const passKek = derivePassphraseKey(passphrase, salt, iterations)
  const recKek = deriveRecoveryKey(recoveryKeyRaw)
  const wrapOpts = { keyId: 'umk', slot: 'wrap/umk', noteVersion: 0 }
  return {
    keyring: {
      v: 1,
      kdf: { name: KDF_NAME, iterations, salt: toB64(salt) },
      umk: {
        byPassphrase: toB64(seal(passKek, umkRaw, wrapOpts)),
        byRecovery: toB64(seal(recKek, umkRaw, wrapOpts)),
      },
    },
    umk: umkRaw,
  }
}

export function unlockKeyringWithPassphrase(keyring, passphrase) {
  if (keyring.v !== 1) throw new Error(`unsupported keyring version: ${keyring.v}`)
  if (keyring.kdf.name !== KDF_NAME) throw new Error(`unsupported kdf: ${keyring.kdf.name}`)
  const kek = derivePassphraseKey(passphrase, fromB64(keyring.kdf.salt), keyring.kdf.iterations)
  return open(kek, fromB64(keyring.umk.byPassphrase), { slot: 'wrap/umk', noteVersion: 0 }).plaintext
}

export function unlockKeyringWithRecoveryKey(keyring, recoveryKeyRaw) {
  if (keyring.v !== 1) throw new Error(`unsupported keyring version: ${keyring.v}`)
  const kek = deriveRecoveryKey(recoveryKeyRaw)
  return open(kek, fromB64(keyring.umk.byRecovery), { slot: 'wrap/umk', noteVersion: 0 }).plaintext
}

function grantKek(shared, epk, recipientPublicRaw) {
  const salt = Buffer.concat([Buffer.from(epk), Buffer.from(recipientPublicRaw)])
  return new Uint8Array(hkdfSync('sha256', shared, salt, Buffer.from('fmd1 grant', 'utf8'), 32))
}

export function grantTo(recipientPublicRaw, keyRaw, { keyId, slot }) {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const epk = new Uint8Array(ecdh.getPublicKey(null, 'uncompressed'))
  const shared = ecdh.computeSecret(recipientPublicRaw)
  const kek = grantKek(shared, epk, recipientPublicRaw)
  const ck = seal(kek, keyRaw, { keyId, slot, noteVersion: 0 })
  return { epk: toB64(epk), ck: toB64(ck) }
}

export function openGrant(recipient, grant, slot) {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(recipient.privateKey)
  const epk = fromB64(grant.epk)
  const shared = ecdh.computeSecret(epk)
  const kek = grantKek(shared, epk, recipient.publicKey)
  return open(kek, fromB64(grant.ck), { slot, noteVersion: 0 })
}
