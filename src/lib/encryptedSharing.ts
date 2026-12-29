/**
 * Encrypted folder sharing: account public keys, TOFU pinning with change
 * warnings, per-epoch folder key grants & rotation, note re-keying on move,
 * and URL-fragment share links.
 *
 * See docs/encryption-plan.md (§5.4, §5.5).
 */

import {
  aesKey,
  fromB64,
  grantTo,
  open,
  openGrant,
  peekKeyId,
  randomKey,
  seal,
  toB64,
  type Grant,
  type P256KeyPair,
} from './fmd1'
import {
  folderKeyId,
  noteKeyId,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
  type NoteMetaPayload,
} from './encryptedNotes'

const subtle = globalThis.crypto.subtle
const utf8 = new TextEncoder()

export const PIN_STORE_STORAGE_KEY = 'firemd-pinned-public-keys-v1'

/** A single per-epoch ECDH P-256 wrapped folder key stored in `folders/{id}/keyGrants/{epoch}_{uid}`. */
export interface FolderKeyGrant extends Grant {
  memberId: string
  epoch: number
}

/** Generate a fresh P-256 ECDH account key pair for receiving and sending folder grants. */
export async function generateAccountKeyPair(): Promise<P256KeyPair> {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const publicKey = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
  const jwk = await subtle.exportKey('jwk', pair.privateKey)
  if (!jwk.d) throw new Error('exported P-256 key is missing scalar d')
  const privateKey = fromB64Url(jwk.d)
  return { publicKey, privateKey }
}

/** Wrap an account P-256 private key under the user's UMK for storage in their keyring. */
export async function wrapAccountPrivateKey(umk: CryptoKey, privateKey: Uint8Array): Promise<string> {
  const sealed = await seal(umk, privateKey, {
    keyId: 'umk',
    slot: 'wrap/account-privkey',
    noteVersion: 0,
  })
  return toB64(sealed)
}

/** Unwrap an account P-256 private key using the user's UMK. */
export async function unwrapAccountPrivateKey(
  umk: CryptoKey,
  publicKeyB64: string,
  wrappedPrivateKeyB64: string
): Promise<P256KeyPair> {
  const { plaintext } = await open(umk, fromB64(wrappedPrivateKeyB64), {
    slot: 'wrap/account-privkey',
    noteVersion: 0,
  })
  return {
    publicKey: fromB64(publicKeyB64),
    privateKey: plaintext,
  }
}

/** Compute a human-comparable SHA-256 fingerprint for a base64 public key. */
export async function publicKeyFingerprint(publicKeyB64: string): Promise<string> {
  const raw = fromB64(publicKeyB64)
  const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer
  const digest = new Uint8Array(await subtle.digest('SHA-256', buf))
  const hex = Array.from(digest.subarray(0, 12))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('')
  return hex.match(/.{1,4}/g)?.join(' ') ?? hex
}

// ---------- TOFU public-key pinning ----------

export interface PinStore {
  get(uid: string): string | null
  set(uid: string, publicKeyB64: string): void
}

export function createMemoryPinStore(initial: Record<string, string> = {}): PinStore {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get: (uid) => map.get(uid) ?? null,
    set: (uid, publicKeyB64) => {
      map.set(uid, publicKeyB64)
    },
  }
}

export function createLocalStoragePinStore(storageKey = PIN_STORE_STORAGE_KEY): PinStore {
  const readAll = (): Record<string, string> => {
    try {
      const raw = globalThis.localStorage?.getItem(storageKey)
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
    } catch {
      return {}
    }
  }
  const writeAll = (data: Record<string, string>): void => {
    try {
      globalThis.localStorage?.setItem(storageKey, JSON.stringify(data))
    } catch {
      // Ignore quota / privacy mode errors.
    }
  }
  return {
    get: (uid) => readAll()[uid] ?? null,
    set: (uid, publicKeyB64) => {
      const all = readAll()
      all[uid] = publicKeyB64
      writeAll(all)
    },
  }
}

export const defaultPinStore: PinStore = createLocalStoragePinStore()

export type KeyVerification =
  | { status: 'missing' }
  | { status: 'trusted-first-use'; publicKey: string; fingerprint: string }
  | { status: 'verified'; publicKey: string; fingerprint: string }
  | {
      status: 'changed'
      publicKey: string
      fingerprint: string
      pinnedPublicKey: string
      pinnedFingerprint: string
    }

/**
 * Compare a member's published public key against the first key pinned locally.
 * Does NOT silently overwrite a pinned key when it changes.
 */
export async function verifyMemberPublicKey(
  uid: string,
  publicKeyB64: string | null | undefined,
  pinStore: PinStore = defaultPinStore
): Promise<KeyVerification> {
  if (!publicKeyB64) return { status: 'missing' }
  const pinned = pinStore.get(uid)
  const fingerprint = await publicKeyFingerprint(publicKeyB64)
  if (!pinned) {
    return { status: 'trusted-first-use', publicKey: publicKeyB64, fingerprint }
  }
  if (pinned === publicKeyB64) {
    return { status: 'verified', publicKey: publicKeyB64, fingerprint }
  }
  const pinnedFingerprint = await publicKeyFingerprint(pinned)
  return {
    status: 'changed',
    publicKey: publicKeyB64,
    fingerprint,
    pinnedPublicKey: pinned,
    pinnedFingerprint,
  }
}

/** Raised before any grant is created when a recipient's public key changed from the pinned one. */
export class PublicKeyChangedError extends Error {
  readonly uid: string
  readonly fingerprint: string
  readonly pinnedFingerprint: string

  constructor(uid: string, pinnedFingerprint: string, fingerprint: string) {
    super(
      `Public key for ${uid} changed (pinned ${pinnedFingerprint}, now ${fingerprint}). Verify before granting access.`
    )
    this.name = 'PublicKeyChangedError'
    this.uid = uid
    this.pinnedFingerprint = pinnedFingerprint
    this.fingerprint = fingerprint
  }
}

// ---------- Per-epoch folder key grants & rotation ----------

export function folderGrantId(epoch: number, memberId: string): string {
  return `${epoch}_${memberId}`
}

export function folderGrantSlot(folderId: string, epoch: number): string {
  return `grant/fk/${folderId}/${epoch}`
}

export function parseEpochFromKeyId(keyId: string): number | null {
  const idx = keyId.lastIndexOf(':')
  if (idx === -1) return null
  const num = Number(keyId.slice(idx + 1))
  return Number.isInteger(num) && num >= 1 ? num : null
}

export async function grantFolderKey(
  fkRaw: Uint8Array,
  folderId: string,
  epoch: number,
  memberId: string,
  recipientPublicKeyB64: string,
  pinStore: PinStore = defaultPinStore,
  opts: { allowChangedKey?: boolean; deferPin?: boolean } = {}
): Promise<FolderKeyGrant> {
  const verification = await verifyMemberPublicKey(memberId, recipientPublicKeyB64, pinStore)
  if (verification.status === 'changed' && !opts.allowChangedKey) {
    throw new PublicKeyChangedError(
      memberId,
      verification.pinnedFingerprint,
      verification.fingerprint
    )
  }
  // Pin on first use or after explicit acceptance of a changed key, unless caller defers until commit.
  if (
    !opts.deferPin &&
    (verification.status === 'trusted-first-use' ||
      (verification.status === 'changed' && opts.allowChangedKey))
  ) {
    pinStore.set(memberId, recipientPublicKeyB64)
  }
  const grant = await grantTo(fromB64(recipientPublicKeyB64), fkRaw, {
    keyId: folderKeyId(folderId, epoch),
    slot: folderGrantSlot(folderId, epoch),
  })
  return { memberId, epoch, ...grant }
}

export async function openFolderGrant(
  recipient: P256KeyPair,
  folderId: string,
  grant: FolderKeyGrant
): Promise<{ fk: CryptoKey; fkRaw: Uint8Array; epoch: number }> {
  const { plaintext, keyId } = await openGrant(
    recipient,
    { epk: grant.epk, ck: grant.ck },
    folderGrantSlot(folderId, grant.epoch)
  )
  const expectedKeyId = folderKeyId(folderId, grant.epoch)
  if (keyId !== expectedKeyId) {
    throw new Error(`grant keyId mismatch: expected ${expectedKeyId}, got ${keyId}`)
  }
  return { fk: await aesKey(plaintext), fkRaw: plaintext, epoch: grant.epoch }
}

export interface RotationMember {
  uid: string
  publicKey: string
}

export interface FolderRotationResult {
  epoch: number
  fk: CryptoKey
  fkRaw: Uint8Array
  encryptedKey: string
  encryptedName: string
  grants: FolderKeyGrant[]
}

/**
 * Rotate a folder key to `currentEpoch + 1` (e.g. after unsharing a member).
 * Generates a fresh FK, wraps it to the owner's UMK, re-seals the folder name,
 * and emits per-epoch grants for every remaining member.
 */
export async function rotateFolderKey(
  folderId: string,
  currentEpoch: number,
  folderName: string,
  ownerUmk: CryptoKey,
  remainingMembers: RotationMember[],
  pinStore: PinStore = defaultPinStore,
  opts: { allowChangedKeys?: boolean } = {}
): Promise<FolderRotationResult> {
  const nextEpoch = currentEpoch + 1
  const fkRaw = randomKey()
  const fk = await aesKey(fkRaw)
  const wrapped = await seal(ownerUmk, fkRaw, {
    keyId: 'umk',
    slot: `wrap/fk/${folderId}`,
    noteVersion: 0,
  })
  const encryptedName = await sealFolderName(fk, folderId, folderName, nextEpoch)

  const grants: FolderKeyGrant[] = []
  for (const member of remainingMembers) {
    const grant = await grantFolderKey(
      fkRaw,
      folderId,
      nextEpoch,
      member.uid,
      member.publicKey,
      pinStore,
      { allowChangedKey: opts.allowChangedKeys }
    )
    grants.push(grant)
  }

  return {
    epoch: nextEpoch,
    fk,
    fkRaw,
    encryptedKey: toB64(wrapped),
    encryptedName,
    grants,
  }
}

/**
 * In-memory ring of folder keys across epochs so edits made concurrently
 * during a rotation are still readable using the envelope's `keyId`.
 */
export class FolderKeyring {
  private readonly keys = new Map<number, CryptoKey>()
  private latestEpoch = 0

  add(epoch: number, fk: CryptoKey): void {
    this.keys.set(epoch, fk)
    if (epoch > this.latestEpoch) this.latestEpoch = epoch
  }

  get(epoch: number): CryptoKey | null {
    return this.keys.get(epoch) ?? null
  }

  current(): { epoch: number; key: CryptoKey } | null {
    const key = this.keys.get(this.latestEpoch)
    return key ? { epoch: this.latestEpoch, key } : null
  }

  has(epoch: number): boolean {
    return this.keys.has(epoch)
  }

  /** Open an fmd1 envelope by reading its header `keyId` to select the matching epoch key. */
  async openEnvelope(bytes: Uint8Array, slot: string, noteVersion = 0): Promise<{ keyId: string; plaintext: Uint8Array }> {
    const keyId = peekKeyId(bytes)
    const epoch = parseEpochFromKeyId(keyId)
    const key = epoch !== null ? this.keys.get(epoch) : this.keys.get(this.latestEpoch)
    if (!key) {
      throw new Error(`missing folder key for epoch ${epoch ?? 'unknown'} (${keyId})`)
    }
    return open(key, bytes, { slot, noteVersion })
  }
}

// ---------- Moving a note out of a shared folder ----------

export interface RekeyedNoteResult {
  ck: CryptoKey
  ckRaw: Uint8Array
  encryptedKey: string
  encryptedMeta: string
  encryptedBody: string
  noteEpoch: number
}

/**
 * Create a brand-new note key (CK) and re-encrypt both metadata and body.
 * Required whenever a note leaves a shared folder so former members who held
 * the old CK cannot decrypt the moved note.
 */
export async function rekeyNoteForMove(params: {
  noteId: string
  meta: NoteMetaPayload
  bodyMarkdown: string
  /** Target wrapper key: destination folder's FK, or owner's UMK when moved to root. */
  wrapperKey: CryptoKey
  /** `folderKeyId(targetFolderId, epoch)` or `'umk'`. */
  wrapperKeyId: string
  nextNoteEpoch?: number
}): Promise<RekeyedNoteResult> {
  const { noteId, meta, bodyMarkdown, wrapperKey, wrapperKeyId } = params
  const nextNoteEpoch = params.nextNoteEpoch ?? 2
  const ckRaw = randomKey()
  const ck = await aesKey(ckRaw)
  const wrapped = await seal(wrapperKey, ckRaw, {
    keyId: wrapperKeyId,
    slot: `wrap/ck/${noteId}`,
    noteVersion: 0,
  })
  const encryptedMeta = await sealNoteMeta(ck, noteId, meta, nextNoteEpoch)
  const encryptedBody = await sealNoteBody(ck, noteId, bodyMarkdown, nextNoteEpoch)
  return {
    ck,
    ckRaw,
    encryptedKey: toB64(wrapped),
    encryptedMeta,
    encryptedBody,
    noteEpoch: nextNoteEpoch,
  }
}

// ---------- URL-fragment share links ----------

export function toB64Url(bytes: Uint8Array): string {
  return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromB64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/')
  const rem = padded.length % 4
  const pad = rem === 0 ? '' : '='.repeat(4 - rem)
  return fromB64(padded + pad)
}

/**
 * Build a share link whose decryption key lives strictly in the URL fragment
 * (`#k=...`), which browsers never transmit to HTTP servers.
 */
export function encodeShareLink(origin: string, noteId: string, ckRaw: Uint8Array): string {
  if (ckRaw.length !== 32) {
    throw new Error(`share link key must be 32 bytes, got ${ckRaw.length}`)
  }
  const base = origin.replace(/\/+$/, '')
  return `${base}/?note=${encodeURIComponent(noteId)}#k=${toB64Url(ckRaw)}`
}

/** Extract a 32-byte note key from a URL fragment like `#k=...`, or null if absent/invalid. */
export function parseShareLinkKey(hash: string): Uint8Array | null {
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash
  if (!cleaned) return null
  const params = new URLSearchParams(cleaned)
  const raw = params.get('k')
  if (!raw) return null
  try {
    const bytes = fromB64Url(raw)
    return bytes.length === 32 ? bytes : null
  } catch {
    return null
  }
}

/** Encode arbitrary plaintext bytes as a UTF-8 envelope for testing or callers. */
export async function sealWithFolderEpoch(
  fk: CryptoKey,
  folderId: string,
  epoch: number,
  slot: string,
  text: string
): Promise<Uint8Array> {
  return seal(fk, utf8.encode(text), {
    keyId: folderKeyId(folderId, epoch),
    slot,
    noteVersion: 0,
  })
}

export { folderKeyId, noteKeyId }
