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

import { aesKey, fromB64, open, randomKey, seal, toB64 } from './fmd1'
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

export function createNoteCipher(ck: CryptoKey, noteId: string, epoch = 1): NoteCipher {
  const keyId = noteKeyId(noteId, epoch)
  return {
    sealUpdate: (plain) =>
      seal(ck, plain, {
        keyId,
        slot: `${noteId}/update`,
        noteVersion: 0,
        gzip: plain.byteLength > GZIP_THRESHOLD_BYTES,
      }),
    openUpdate: async (sealed) =>
      (await open(ck, sealed, { slot: `${noteId}/update`, noteVersion: 0 })).plaintext,
    sealSnapshot: (plain) =>
      seal(ck, plain, {
        keyId,
        slot: `${noteId}/snapshot`,
        noteVersion: 0,
        gzip: plain.byteLength > GZIP_THRESHOLD_BYTES,
      }),
    openSnapshot: async (sealed) =>
      (await open(ck, sealed, { slot: `${noteId}/snapshot`, noteVersion: 0 })).plaintext,
    sealPendingState: (plain) =>
      seal(ck, plain, { keyId, slot: `${noteId}/pending-state`, noteVersion: 0 }),
    openPendingState: async (sealed) =>
      (await open(ck, sealed, { slot: `${noteId}/pending-state`, noteVersion: 0 })).plaintext,
    sealPendingQueue: (plain) =>
      seal(ck, plain, { keyId, slot: `${noteId}/pending-queue`, noteVersion: 0 }),
    openPendingQueue: async (sealed) =>
      (await open(ck, sealed, { slot: `${noteId}/pending-queue`, noteVersion: 0 })).plaintext,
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
