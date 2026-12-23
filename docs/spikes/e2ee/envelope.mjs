// Spike #27: throwaway code, not the product's crypto. See docs/encryption-plan.md.
//
// The `fmd1` envelope, on WebCrypto only, so the same file runs in a browser and
// in Node. `agent.mjs` (node:crypto) and `rust/` read it without sharing code.
//
//   bytes  = version(1)=0x01 | flags(1) | nonce(12) | AES-256-GCM(ciphertext + tag)
//   flags  = bit 0: plaintext was gzipped before encryption
//   AAD    = version | flags | utf8("fmd1\n" + context)
//   context names the slot the ciphertext belongs to, so the server cannot serve
//   one note's text as another's.

const subtle = globalThis.crypto.subtle
const utf8 = new TextEncoder()
export const PBKDF2_ITERATIONS = 600_000

export function toB64(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(out)
}
export const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const through = async (bytes, stream) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer())

export const aesKey = (raw) => subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
export const randomKey = () => crypto.getRandomValues(new Uint8Array(32))

export async function seal(key, plain, context, { gzip = false } = {}) {
  const head = Uint8Array.of(1, gzip ? 1 : 0)
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const body = gzip ? await through(plain, new CompressionStream('gzip')) : plain
  const additionalData = concat(head, utf8.encode(`fmd1\n${context}`))
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData }, key, body)
  return concat(head, nonce, new Uint8Array(sealed))
}

export async function open(key, bytes, context) {
  if (bytes[0] !== 1) throw new Error(`unknown envelope version ${bytes[0]}`)
  const head = bytes.subarray(0, 2)
  const additionalData = concat(head, utf8.encode(`fmd1\n${context}`))
  const plain = new Uint8Array(
    await subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(2, 14), additionalData }, key, bytes.subarray(14))
  )
  return bytes[1] & 1 ? through(plain, new DecompressionStream('gzip')) : plain
}

/** Passphrase to key-encryption key. The passphrase never leaves the device. */
export async function passphraseKey(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await subtle.importKey('raw', utf8.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/** ECDH-ES P-256 + HKDF-SHA256: wraps a content key for one recipient's public key. */
export async function grantTo(recipientPublicRaw, contentKeyRaw, context) {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' }
  const recipient = await subtle.importKey('raw', recipientPublicRaw, ecdh, false, [])
  const ephemeral = await subtle.generateKey(ecdh, false, ['deriveBits'])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256)
  const ephemeralPublic = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey))
  const kek = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: concat(ephemeralPublic, recipientPublicRaw), info: utf8.encode('fmd1 grant') },
    await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
  return { epk: toB64(ephemeralPublic), ck: toB64(await seal(kek, contentKeyRaw, context)) }
}

// The body travels in the existing `markdown` string: "fmd1:<header>:<ciphertext>".
// In the design the keyring is its own document; the spike carries it in the header
// because a new collection needs a rules change, which this ticket excludes.
export const packBody = (header, bytes) => `fmd1:${btoa(JSON.stringify(header))}:${toB64(bytes)}`
export function unpackBody(text) {
  const [magic, header, data] = text.split(':')
  if (magic !== 'fmd1') throw new Error('not an fmd1 body')
  return { header: JSON.parse(atob(header)), bytes: fromB64(data) }
}

/** Passphrase + header to content key: what a second device does on first open. */
export async function unlock(passphrase, header, noteId) {
  const kek = await passphraseKey(passphrase, fromB64(header.salt), header.it)
  const master = await aesKey(await open(kek, fromB64(header.umk), 'wrap/umk'))
  return aesKey(await open(master, fromB64(header.ck), `wrap/ck/${noteId}`))
}
