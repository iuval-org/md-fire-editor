/**
 * Client-side encryption helpers for private encrypted folders (stage 3).
 *
 * Key hierarchy (§5.1 of docs/encryption-plan.md):
 *   UMK (account master key, cached as non-extractable CryptoKey)
 *     └─ wraps ─▶ FK (per-folder key, stored in folder.encryptedKey)
 *                   ├─ seals ─▶ folder.encryptedName
 *                   └─ wraps ─▶ CK (per-note key, stored in note.encryptedKey)
 *                                 ├─ seals ─▶ note.encryptedMeta ({ title, tags })
 *                                 ├─ seals ─▶ notes/{id}/body/main.markdown
 *                                 ├─ seals ─▶ notes/{id}/updates/{blockId}.data
 *                                 ├─ seals ─▶ notes/{id}/collab/manifest.snapshot
 *                                 └─ seals ─▶ IndexedDB pending queue (state, queue)
 *
 * All envelopes use `fmd1` (`src/lib/fmd1.ts`). Plaintext never leaves the client.
 */

import { aesKey, fromB64, open, peekKeyId, randomKey, seal, toB64 } from './fmd1'
import type { Folder, Note } from './notes'

const utf8 = new TextEncoder()
const utf8Decode = new TextDecoder('utf-8', { fatal: true })

/** Compress payloads larger than this before AES-GCM sealing. */
const GZIP_THRESHOLD_BYTES = 1024

/** Feature flag gate: opt-in encrypted folders are off by default (§8.1, §10). */
export function encryptedFoldersEnabled(): boolean {
  return import.meta.env.VITE_ENCRYPTED_FOLDERS === 'true'
}

/**
 * Plaintext retention windows from docs/encryption-plan.md §8.2.
 * Both run concurrently after plaintext is deleted, so the folder is fully
 * encrypted once the longer window elapses.
 */
export const PITR_RETENTION_DAYS = 7
export const BACKUP_RETENTION_DAYS = 7

/**
 * Compute the date from which a converted folder contains no surviving plaintext
 * in either PITR (7 days) or daily backups (7 days).
 */
export function fullEncryptionDate(convertedAt: Date | { seconds: number } | number): Date {
  const ms =
    convertedAt instanceof Date
      ? convertedAt.getTime()
      : typeof convertedAt === 'number'
        ? convertedAt
        : convertedAt.seconds * 1000
  const days = Math.max(PITR_RETENTION_DAYS, BACKUP_RETENTION_DAYS)
  return new Date(ms + days * 86_400_000)
}

/** ISO calendar date (`YYYY-MM-DD`) when a folder is fully encrypted. */
export function formatFullEncryptionDate(convertedAt: Date | { seconds: number } | number): string {
  const d = fullEncryptionDate(convertedAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/**
 * Structural check matching `isFmd1()` in `firestore.rules`.
 * Used to distinguish encrypted blobs from leftover plaintext layout entries.
 */
export function isFmd1String(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 44 &&
    /^AQ[A-H][A-Za-z0-9+/]+={0,2}$/.test(value)
  )
}

export function isEncryptedFolder(
  folder: Pick<Folder, 'encryption'> | null | undefined
): boolean {
  return folder?.encryption?.v === 1
}

export function folderKeyId(folderId: string, epoch = 1): string {
  return `${folderId}:${epoch}`
}

export function noteKeyId(noteId: string, epoch = 1): string {
  return `${noteId}:${epoch}`
}

/** Parse the numeric epoch from a `noteId:epoch` keyId string, or `null` if malformed. */
export function parseNoteEpochFromKeyId(keyId: string): number | null {
  const idx = keyId.lastIndexOf(':')
  if (idx === -1) return null
  const num = Number(keyId.slice(idx + 1))
  return Number.isInteger(num) && num >= 1 ? num : null
}

/** Read the note key epoch encoded in a base64 fmd1 envelope header (defaults to 1). */
export function noteEpochFromEnvelope(envelopeB64: string): number {
  try {
    return parseNoteEpochFromKeyId(peekKeyId(fromB64(envelopeB64))) ?? 1
  } catch {
    return 1
  }
}

/**
 * True when an encrypted note living inside an encrypted folder still uses a CK
 * minted before the folder's latest key rotation and should be re-keyed on save.
 */
export function needsNoteRekey(
  note: Pick<Note, 'encryption' | 'keyEpoch' | 'aclSource'>,
  folder: Pick<Folder, 'encryption' | 'epoch'> | null | undefined
): boolean {
  if (note.encryption?.v !== 1 || note.aclSource !== 'folder') return false
  if (!folder || folder.encryption?.v !== 1) return false
  return (note.keyEpoch ?? 1) < (folder.epoch ?? 1)
}

/**
 * In-memory ring of note keys (CK) across epochs so concurrent edits written
 * with a previous CK remain readable during and after a re-key.
 */
export class NoteKeyring {
  private readonly keys = new Map<number, CryptoKey>()
  private latestEpoch = 0

  constructor(initial?: { epoch: number; key: CryptoKey }) {
    if (initial) this.add(initial.epoch, initial.key)
  }

  add(epoch: number, ck: CryptoKey): void {
    this.keys.set(epoch, ck)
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

  /** Open an fmd1 envelope by selecting the key matching its header `keyId`. */
  async openEnvelope(
    bytes: Uint8Array,
    slot: string,
    noteVersion = 0
  ): Promise<{ keyId: string; plaintext: Uint8Array }> {
    const keyId = peekKeyId(bytes)
    const epoch = parseNoteEpochFromKeyId(keyId)
    const key = epoch !== null ? this.keys.get(epoch) : this.keys.get(this.latestEpoch)
    if (!key) {
      throw new Error(`missing note key for epoch ${epoch ?? 'unknown'} (${keyId})`)
    }
    return open(key, bytes, { slot, noteVersion })
  }
}

export async function createFolderKey(
  umk: CryptoKey,
  folderId: string
): Promise<{ fk: CryptoKey; encryptedKey: string }> {
  const raw = randomKey()
  try {
    const wrapped = await seal(umk, raw, {
      keyId: 'umk',
      slot: `wrap/fk/${folderId}`,
      noteVersion: 0,
    })
    return { fk: await aesKey(raw), encryptedKey: toB64(wrapped) }
  } finally {
    raw.fill(0)
  }
}

export async function openRawFolderKey(
  umk: CryptoKey,
  folderId: string,
  encryptedKey: string
): Promise<Uint8Array> {
  const { plaintext } = await open(umk, fromB64(encryptedKey), {
    slot: `wrap/fk/${folderId}`,
    noteVersion: 0,
  })
  return plaintext
}

export async function openFolderKey(
  umk: CryptoKey,
  folderId: string,
  encryptedKey: string
): Promise<CryptoKey> {
  const plaintext = await openRawFolderKey(umk, folderId, encryptedKey)
  try {
    return await aesKey(plaintext)
  } finally {
    plaintext.fill(0)
  }
}

export async function sealFolderName(
  fk: CryptoKey,
  folderId: string,
  name: string,
  epoch = 1
): Promise<string> {
  const sealed = await seal(fk, utf8.encode(name), {
    keyId: folderKeyId(folderId, epoch),
    slot: `${folderId}/name`,
    noteVersion: 0,
  })
  return toB64(sealed)
}

export async function openFolderName(
  fk: CryptoKey,
  folderId: string,
  encryptedName: string
): Promise<string> {
  const { plaintext } = await open(fk, fromB64(encryptedName), {
    slot: `${folderId}/name`,
    noteVersion: 0,
  })
  return utf8Decode.decode(plaintext)
}

export async function createNoteKey(
  fk: CryptoKey,
  folderId: string,
  noteId: string,
  folderEpoch = 1
): Promise<{ ck: CryptoKey; encryptedKey: string }> {
  const raw = randomKey()
  try {
    const wrapped = await seal(fk, raw, {
      keyId: folderKeyId(folderId, folderEpoch),
      slot: `wrap/ck/${noteId}`,
      noteVersion: 0,
    })
    return { ck: await aesKey(raw), encryptedKey: toB64(wrapped) }
  } finally {
    raw.fill(0)
  }
}

export async function openRawNoteKey(
  fk: CryptoKey,
  noteId: string,
  encryptedKey: string
): Promise<Uint8Array> {
  const { plaintext } = await open(fk, fromB64(encryptedKey), {
    slot: `wrap/ck/${noteId}`,
    noteVersion: 0,
  })
  return plaintext
}

export async function openNoteKey(
  fk: CryptoKey,
  noteId: string,
  encryptedKey: string
): Promise<CryptoKey> {
  const plaintext = await openRawNoteKey(fk, noteId, encryptedKey)
  try {
    return await aesKey(plaintext)
  } finally {
    plaintext.fill(0)
  }
}

/** Re-wrap an existing note's raw CK under a rotated folder key without changing note contents. */
export async function rewrapNoteKey(
  oldFk: CryptoKey,
  newFk: CryptoKey,
  folderId: string,
  newEpoch: number,
  noteId: string,
  encryptedKey: string
): Promise<string> {
  const ckRaw = await openRawNoteKey(oldFk, noteId, encryptedKey)
  try {
    const wrapped = await seal(newFk, ckRaw, {
      keyId: folderKeyId(folderId, newEpoch),
      slot: `wrap/ck/${noteId}`,
      noteVersion: 0,
    })
    return toB64(wrapped)
  } finally {
    ckRaw.fill(0)
  }
}

export interface NoteMetaPayload {
  title: string
  tags: string[]
}

export async function sealNoteMeta(
  ck: CryptoKey,
  noteId: string,
  meta: NoteMetaPayload,
  epoch = 1
): Promise<string> {
  const sealed = await seal(ck, utf8.encode(JSON.stringify(meta)), {
    keyId: noteKeyId(noteId, epoch),
    slot: `${noteId}/meta`,
    noteVersion: 0,
  })
  return toB64(sealed)
}

export async function openNoteMeta(
  ck: CryptoKey,
  noteId: string,
  encryptedMeta: string
): Promise<NoteMetaPayload> {
  const { plaintext } = await open(ck, fromB64(encryptedMeta), {
    slot: `${noteId}/meta`,
    noteVersion: 0,
  })
  const parsed = JSON.parse(utf8Decode.decode(plaintext)) as Partial<NoteMetaPayload>
  return {
    title: typeof parsed.title === 'string' ? parsed.title : '',
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.filter((t): t is string => typeof t === 'string')
      : [],
  }
}

export async function sealNoteBody(
  ck: CryptoKey,
  noteId: string,
  markdown: string,
  epoch = 1
): Promise<string> {
  const plain = utf8.encode(markdown)
  const sealed = await seal(ck, plain, {
    keyId: noteKeyId(noteId, epoch),
    slot: `${noteId}/body`,
    noteVersion: 0,
    gzip: plain.byteLength > GZIP_THRESHOLD_BYTES,
  })
  return toB64(sealed)
}

export async function openNoteBody(
  ck: CryptoKey,
  noteId: string,
  envelope: string
): Promise<string> {
  const { plaintext } = await open(ck, fromB64(envelope), {
    slot: `${noteId}/body`,
    noteVersion: 0,
  })
  return utf8Decode.decode(plaintext)
}

/**
 * Encryption adapter passed to `FirestoreYjsProvider` for an encrypted note.
 * Keeps `provider.ts` decoupled from key lookup and envelope format details.
 */
export interface NoteCipher {
  sealUpdate(plain: Uint8Array): Promise<Uint8Array>
  openUpdate(sealed: Uint8Array): Promise<Uint8Array>
  sealSnapshot(plain: Uint8Array): Promise<Uint8Array>
  openSnapshot(sealed: Uint8Array): Promise<Uint8Array>
  sealPendingState(plain: Uint8Array): Promise<Uint8Array>
  openPendingState(sealed: Uint8Array): Promise<Uint8Array>
  sealPendingQueue(plain: Uint8Array): Promise<Uint8Array>
  openPendingQueue(sealed: Uint8Array): Promise<Uint8Array>
}

export function createNoteCipher(
  ckOrRing: CryptoKey | NoteKeyring,
  noteId: string,
  epoch = 1
): NoteCipher {
  const isRing = ckOrRing instanceof NoteKeyring
  const sealingKey = () => {
    if (isRing) {
      const cur = ckOrRing.current()
      if (!cur) throw new Error(`note keyring for ${noteId} is empty`)
      return { ck: cur.key, keyId: noteKeyId(noteId, cur.epoch) }
    }
    return { ck: ckOrRing, keyId: noteKeyId(noteId, epoch) }
  }
  const openSlot = async (sealed: Uint8Array, slot: string) => {
    if (isRing) return (await ckOrRing.openEnvelope(sealed, slot, 0)).plaintext
    return (await open(ckOrRing, sealed, { slot, noteVersion: 0 })).plaintext
  }
  return {
    sealUpdate: (plain) => {
      const { ck, keyId } = sealingKey()
      return seal(ck, plain, {
        keyId,
        slot: `${noteId}/update`,
        noteVersion: 0,
        gzip: plain.byteLength > GZIP_THRESHOLD_BYTES,
      })
    },
    openUpdate: (sealed) => openSlot(sealed, `${noteId}/update`),
    sealSnapshot: (plain) => {
      const { ck, keyId } = sealingKey()
      return seal(ck, plain, {
        keyId,
        slot: `${noteId}/snapshot`,
        noteVersion: 0,
        gzip: plain.byteLength > GZIP_THRESHOLD_BYTES,
      })
    },
    openSnapshot: (sealed) => openSlot(sealed, `${noteId}/snapshot`),
    sealPendingState: (plain) => {
      const { ck, keyId } = sealingKey()
      return seal(ck, plain, { keyId, slot: `${noteId}/pending-state`, noteVersion: 0 })
    },
    openPendingState: (sealed) => openSlot(sealed, `${noteId}/pending-state`),
    sealPendingQueue: (plain) => {
      const { ck, keyId } = sealingKey()
      return seal(ck, plain, { keyId, slot: `${noteId}/pending-queue`, noteVersion: 0 })
    },
    openPendingQueue: (sealed) => openSlot(sealed, `${noteId}/pending-queue`),
  }
}

/** Decrypt a folder's display name in memory using the unlocked UMK. */
export async function decryptFolder(folder: Folder, umk: CryptoKey): Promise<Folder> {
  if (!isEncryptedFolder(folder) || !folder.encryptedKey || !folder.encryptedName) {
    return folder
  }
  const fk = await openFolderKey(umk, folder.id, folder.encryptedKey)
  const name = await openFolderName(fk, folder.id, folder.encryptedName)
  return { ...folder, name }
}

/** Decrypt a note's title and tags in memory using its CK. */
export async function decryptNoteMeta(note: Note, ck: CryptoKey): Promise<Note> {
  if (note.encryption?.v !== 1 || !note.encryptedMeta) return note
  const meta = await openNoteMeta(ck, note.id, note.encryptedMeta)
  return { ...note, title: meta.title, tags: meta.tags }
}
