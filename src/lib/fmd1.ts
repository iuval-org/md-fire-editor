/**
 * `fmd1` envelope and keyring library for web runtimes (WebCrypto only).
 *
 * Wire format:
 *   bytes = version(1)=0x01 | flags(1) | keyIdLen(1) | keyId(keyIdLen) | nonce(12) | AES-256-GCM(ciphertext + tag)
 *   flags = bit 0: plaintext was gzipped before encryption
 *   AAD   = header(version | flags | keyIdLen | keyId) | utf8("fmd1\n" + slot + "\nv" + noteVersion)
 *
 * No UI and no call sites live here. See docs/encryption-plan.md (§5.1, §5.2, §5.6).
 */

const subtle = globalThis.crypto.subtle
const utf8 = new TextEncoder()
const utf8Decode = new TextDecoder('utf-8', { fatal: true })

export const FMD1_VERSION = 1
export const FLAG_GZIP = 1
export const PBKDF2_ITERATIONS = 600_000
export const KDF_NAME = 'pbkdf2-sha256' as const

export interface EnvelopeMeta {
  keyId: string
  slot: string
  noteVersion: number
}

export interface SealOptions extends EnvelopeMeta {
  gzip?: boolean
}

export interface OpenResult {
  keyId: string
  plaintext: Uint8Array
}

export interface KdfParams {
  name: typeof KDF_NAME
  iterations: number
  salt: string
}

export interface Keyring {
  v: 1
  kdf: KdfParams
  umk: {
    byPassphrase: string
    byRecovery: string
  }
  /** Optional account P-256 key pair for encrypted folder sharing (private key wrapped under UMK). */
  accountKey?: {
    publicKey: string
    wrappedPrivateKey: string
  }
}

export interface Grant {
  epk: string
  ck: string
}

export interface P256KeyPair {
  publicKey: Uint8Array
  privateKey: Uint8Array
}

export function toB64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(out)
}

export function fromB64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function assertNoteVersion(noteVersion: number): void {
  if (!Number.isInteger(noteVersion) || noteVersion < 0) {
    throw new Error(`invalid noteVersion: ${noteVersion}`)
  }
}

function encodeKeyId(keyId: string): Uint8Array {
  const raw = utf8.encode(keyId)
  if (raw.length === 0 || raw.length > 255) {
    throw new Error(`keyId must be 1..255 UTF-8 bytes, got ${raw.length}`)
  }
  return raw
}

function buildAad(head: Uint8Array, slot: string, noteVersion: number): Uint8Array {
  assertNoteVersion(noteVersion)
  return concat(head, utf8.encode(`fmd1\n${slot}\nv${noteVersion}`))
}

async function through(bytes: Uint8Array, stream: ReadableWritablePair<Uint8Array, BufferSource>): Promise<Uint8Array> {
  const ab = toArrayBuffer(bytes)
  const transformed = new Blob([ab]).stream().pipeThrough(stream)
  return new Uint8Array(await new Response(transformed).arrayBuffer())
}

export const randomBytes = (length: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(length))
export const randomKey = (): Uint8Array => randomBytes(32)

export async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error(`AES-256 key must be 32 bytes, got ${raw.length}`)
  return subtle.importKey('raw', toArrayBuffer(raw), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize('NFKC')
}

export async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new Error(`invalid PBKDF2 iterations: ${iterations}`)
  }
  const base = await subtle.importKey(
    'raw',
    utf8.encode(normalizePassphrase(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function deriveRecoveryKey(recoveryKeyRaw: Uint8Array): Promise<CryptoKey> {
  if (recoveryKeyRaw.length !== 32) {
    throw new Error(`recovery key must be 32 bytes, got ${recoveryKeyRaw.length}`)
  }
  const base = await subtle.importKey('raw', toArrayBuffer(recoveryKeyRaw), 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode('fmd1 recovery') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function seal(key: CryptoKey, plain: Uint8Array, opts: SealOptions): Promise<Uint8Array> {
  const keyIdBytes = encodeKeyId(opts.keyId)
  const flags = opts.gzip ? FLAG_GZIP : 0
  const head = concat(Uint8Array.of(FMD1_VERSION, flags, keyIdBytes.length), keyIdBytes)
  const nonce = randomBytes(12)
  const body = opts.gzip ? await through(plain, new CompressionStream('gzip')) : plain
  const additionalData = buildAad(head, opts.slot, opts.noteVersion)
  const sealed = await subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData) },
    key,
    toArrayBuffer(body)
  )
  return concat(head, nonce, new Uint8Array(sealed))
}

export function peekKeyId(bytes: Uint8Array): string {
  if (bytes.length < 3) throw new Error('truncated fmd1 envelope')
  if (bytes[0] !== FMD1_VERSION) throw new Error(`unknown fmd1 envelope version: ${bytes[0]}`)
  const keyIdLen = bytes[2]
  if (keyIdLen === 0) throw new Error('empty fmd1 keyId')
  if (bytes.length < 3 + keyIdLen + 12 + 16) throw new Error('truncated fmd1 envelope')
  return utf8Decode.decode(bytes.subarray(3, 3 + keyIdLen))
}

export async function open(
  key: CryptoKey,
  bytes: Uint8Array,
  meta: { slot: string; noteVersion: number }
): Promise<OpenResult> {
  if (bytes.length < 3) throw new Error('truncated fmd1 envelope')
  if (bytes[0] !== FMD1_VERSION) throw new Error(`unknown fmd1 envelope version: ${bytes[0]}`)
  const flags = bytes[1]
  const keyIdLen = bytes[2]
  if (keyIdLen === 0) throw new Error('empty fmd1 keyId')
  const headEnd = 3 + keyIdLen
  const nonceEnd = headEnd + 12
  if (bytes.length < nonceEnd + 16) throw new Error('truncated fmd1 envelope')

  const head = bytes.subarray(0, headEnd)
  const keyId = utf8Decode.decode(bytes.subarray(3, headEnd))
  const nonce = bytes.subarray(headEnd, nonceEnd)
  const ciphertext = bytes.subarray(nonceEnd)
  const additionalData = buildAad(head, meta.slot, meta.noteVersion)

  const decrypted = new Uint8Array(
    await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData) },
      key,
      toArrayBuffer(ciphertext)
    )
  )
  const plaintext = flags & FLAG_GZIP ? await through(decrypted, new DecompressionStream('gzip')) : decrypted
  return { keyId, plaintext }
}

export async function createKeyring(
  passphrase: string,
  recoveryKeyRaw: Uint8Array,
  umkRaw: Uint8Array = randomKey(),
  opts: { salt?: Uint8Array; iterations?: number } = {}
): Promise<{ keyring: Keyring; umk: Uint8Array }> {
  const salt = opts.salt ?? randomBytes(16)
  const iterations = opts.iterations ?? PBKDF2_ITERATIONS
  const passKek = await derivePassphraseKey(passphrase, salt, iterations)
  const recKek = await deriveRecoveryKey(recoveryKeyRaw)
  const wrapOpts: SealOptions = { keyId: 'umk', slot: 'wrap/umk', noteVersion: 0 }
  const byPassphrase = toB64(await seal(passKek, umkRaw, wrapOpts))
  const byRecovery = toB64(await seal(recKek, umkRaw, wrapOpts))
  return {
    keyring: {
      v: 1,
      kdf: { name: KDF_NAME, iterations, salt: toB64(salt) },
      umk: { byPassphrase, byRecovery },
    },
    umk: umkRaw,
  }
}

export async function unlockKeyringWithPassphrase(keyring: Keyring, passphrase: string): Promise<Uint8Array> {
  if (keyring.v !== 1) throw new Error(`unsupported keyring version: ${keyring.v}`)
  if (keyring.kdf.name !== KDF_NAME) throw new Error(`unsupported kdf: ${keyring.kdf.name}`)
  const kek = await derivePassphraseKey(passphrase, fromB64(keyring.kdf.salt), keyring.kdf.iterations)
  const { plaintext } = await open(kek, fromB64(keyring.umk.byPassphrase), { slot: 'wrap/umk', noteVersion: 0 })
  return plaintext
}

export async function unlockKeyringWithRecoveryKey(keyring: Keyring, recoveryKeyRaw: Uint8Array): Promise<Uint8Array> {
  if (keyring.v !== 1) throw new Error(`unsupported keyring version: ${keyring.v}`)
  const kek = await deriveRecoveryKey(recoveryKeyRaw)
  const { plaintext } = await open(kek, fromB64(keyring.umk.byRecovery), { slot: 'wrap/umk', noteVersion: 0 })
  return plaintext
}

async function grantKek(sharedBits: ArrayBuffer, epk: Uint8Array, recipientPublicRaw: Uint8Array): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(concat(epk, recipientPublicRaw)),
      info: utf8.encode('fmd1 grant'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function grantTo(
  recipientPublicRaw: Uint8Array,
  keyRaw: Uint8Array,
  opts: { keyId: string; slot: string }
): Promise<Grant> {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' }
  const recipient = await subtle.importKey('raw', toArrayBuffer(recipientPublicRaw), ecdh, false, [])
  const ephemeral = await subtle.generateKey(ecdh, false, ['deriveBits'])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256)
  const epk = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey))
  const kek = await grantKek(shared, epk, recipientPublicRaw)
  const ck = await seal(kek, keyRaw, { keyId: opts.keyId, slot: opts.slot, noteVersion: 0 })
  return { epk: toB64(epk), ck: toB64(ck) }
}

/** Import a raw 32-byte P-256 scalar + 65-byte uncompressed public key as a PKCS#8 ECDH key. */
function p256PrivateKeyToJwk(privateRaw: Uint8Array, publicRaw: Uint8Array): JsonWebKey {
  if (privateRaw.length !== 32) throw new Error(`P-256 private key must be 32 bytes, got ${privateRaw.length}`)
  if (publicRaw.length !== 65 || publicRaw[0] !== 4) {
    throw new Error('P-256 public key must be 65-byte uncompressed SEC1')
  }
  const toB64Url = (b: Uint8Array) => toB64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return {
    kty: 'EC',
    crv: 'P-256',
    d: toB64Url(privateRaw),
    x: toB64Url(publicRaw.subarray(1, 33)),
    y: toB64Url(publicRaw.subarray(33, 65)),
  }
}

export async function openGrant(
  recipient: P256KeyPair,
  grant: Grant,
  slot: string
): Promise<OpenResult> {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' }
  const priv = await subtle.importKey('jwk', p256PrivateKeyToJwk(recipient.privateKey, recipient.publicKey), ecdh, false, [
    'deriveBits',
  ])
  const epk = fromB64(grant.epk)
  const peer = await subtle.importKey('raw', toArrayBuffer(epk), ecdh, false, [])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256)
  const kek = await grantKek(shared, epk, recipient.publicKey)
  return open(kek, fromB64(grant.ck), { slot, noteVersion: 0 })
}
