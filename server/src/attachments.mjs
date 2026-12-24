// Binary attachment storage & operations behind the FireMD proxy.
//
// Objects live at `attachments/{ownerUid}/{sha256}` in GCS / Cloud Storage
// (or an in-memory map during tests). Every read and write checks the note's
// effective ACL (note or parent folder, mirroring `core.mjs`), and new unique
// blobs count toward `allowance/{ownerUid}.storageBytes` with the same
// storage-over wall used for note bodies.

import { createHash } from 'node:crypto'
import {
  STORAGE_LIMIT_BYTES,
  canReadAcl,
  canWriteAcl,
  creditsExpired,
  docPath,
  effectiveAcl,
  inTrash,
  payerOf,
  roundUsd,
  spendableUsd,
} from './core.mjs'

/** 10 MB per attachment. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

const HASH_RE = /^[0-9a-f]{64}$/
const NOTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export const ALLOWED_CONTENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/svg+xml',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/pdf',
  'application/octet-stream',
])

const EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
}

export function isValidHash(hash) {
  return typeof hash === 'string' && HASH_RE.test(hash)
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function blobPathFor(ownerUid, hash) {
  return `attachments/${ownerUid}/${hash}`
}

export function sanitizeAttachmentName(name, fallback = 'attachment') {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop() ?? ''
  const clean = base
    .replace(/[\u0000-\u001f:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  return clean || fallback
}

export function sanitizeContentType(contentType, name = '') {
  const raw = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (ALLOWED_CONTENT_TYPES.has(raw)) return raw
  const ext = String(name ?? '').split('.').pop()?.toLowerCase() ?? ''
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]
  return 'application/octet-stream'
}

function failure(status, error, extra) {
  return { ok: false, status, error, ...extra }
}

async function isAdminUid(tx, uid) {
  if (!uid) return false
  return (await tx.get(docPath.admin(uid))) != null
}

/** In-memory blob store with the same contract as the GCS adapter. */
export function createMemoryBlobStore() {
  const objects = new Map()
  return {
    objects,
    async put(path, bytes, contentType) {
      objects.set(path, {
        bytes: Buffer.from(bytes),
        contentType: contentType || 'application/octet-stream',
      })
    },
    async get(path) {
      const entry = objects.get(path)
      if (!entry) return null
      return { bytes: Buffer.from(entry.bytes), contentType: entry.contentType }
    },
    async exists(path) {
      return objects.has(path)
    },
    async delete(path) {
      objects.delete(path)
    },
  }
}

/** GCS / Firebase Cloud Storage adapter wrapping a `@google-cloud/storage` Bucket. */
export function createGcsBlobStore(bucket) {
  if (!bucket) throw new Error('createGcsBlobStore: missing bucket')
  return {
    async put(path, bytes, contentType) {
      await bucket.file(path).save(Buffer.from(bytes), {
        resumable: false,
        contentType: contentType || 'application/octet-stream',
        metadata: {
          cacheControl: 'private, max-age=31536000, immutable',
        },
      })
    },
    async get(path) {
      const file = bucket.file(path)
      const [exists] = await file.exists()
      if (!exists) return null
      const [bytes] = await file.download()
      const [meta] = await file.getMetadata().catch(() => [{}])
      return {
        bytes,
        contentType: meta?.contentType || 'application/octet-stream',
      }
    },
    async exists(path) {
      const [exists] = await bucket.file(path).exists()
      return Boolean(exists)
    },
    async delete(path) {
      await bucket.file(path).delete({ ignoreNotFound: true })
    },
  }
}

/**
 * Upload a binary attachment and link it to `noteId`.
 *
 * - ACL check mirrors note/folder write permissions (`canWriteAcl`).
 * - Stored content-addressed at `attachments/{payerUid}/{sha256}`.
 * - Unique blobs count toward `allowance/{payerUid}.storageBytes` and are
 *   subject to the `storage-over` wall when `balanceUsd <= 0` (matching body).
 */
export async function uploadAttachmentOperation(store, blobStore, input) {
  const {
    senderUid,
    noteId,
    bytes,
    name = 'attachment',
    contentType = '',
    now = new Date(),
  } = input ?? {}

  if (!senderUid) return failure(401, 'unauthenticated')
  if (!blobStore) return failure(503, 'attachments-not-configured')
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
    return failure(400, 'invalid-note')
  }
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (buffer.length === 0) return failure(400, 'empty-attachment')
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    return failure(413, 'attachment-too-large', { maxBytes: MAX_ATTACHMENT_BYTES })
  }

  const safeName = sanitizeAttachmentName(name)
  const mime = sanitizeContentType(contentType, safeName)
  const hash = sha256Hex(buffer)
  const size = buffer.length

  // The bytes go up before anything is written about them. Metadata first meant
  // a window where a concurrent identical upload deduplicated against a blob
  // that did not exist yet: if that write then failed, the second note kept a
  // charged attachment that answered 404. Now metadata implies a stored blob, so
  // a failed write has nothing to roll back. The first pass only asks whether
  // the upload would be accepted; the second one commits it, re-checking all of
  // it. (A refusal between the two leaves an uncharged object, never a note
  // pointing at nothing, and the same upload retried reuses it.)
  const commit = (stored) => store.runTransaction(async (tx) => {
    const note = await tx.get(docPath.note(noteId))
    if (!note) return failure(404, 'note-not-found')

    const folder =
      note.aclSource === 'folder' && typeof note.folderId === 'string'
        ? await tx.get(docPath.folder(note.folderId))
        : null
    const acl = effectiveAcl(note, folder)
    if (!canWriteAcl(acl, senderUid)) return failure(403, 'forbidden')
    if (inTrash(note)) return failure(404, 'note-trashed')

    const payerUid = payerOf(note)
    if (!payerUid) return failure(409, 'note-without-owner')

    const metaPath = docPath.attachmentMeta(payerUid, hash)
    const linkPath = docPath.noteAttachment(noteId, hash)
    const existingMeta = await tx.get(metaPath)
    const existingLink = await tx.get(linkPath)

    const allowance = (await tx.get(docPath.allowance(payerUid))) ?? {}
    const storageNow = Math.max(0, Number(allowance.storageBytes ?? 0))

    // Already uploaded for this owner: deduplicated, no extra storage charge.
    if (existingMeta) {
      if (!existingLink) {
        const refCount = Math.max(0, Number(existingMeta.refCount ?? 0)) + 1
        tx.set(metaPath, { refCount, updatedAt: now }, { merge: true })
        tx.set(linkPath, {
          hash,
          ownerUid: payerUid,
          name: safeName,
          contentType: mime,
          bytes: Number(existingMeta.bytes ?? size),
          createdAt: now,
        })
      }
      return {
        ok: true,
        hash,
        name: existingLink?.name ?? safeName,
        contentType: existingLink?.contentType ?? mime,
        bytes: Number(existingMeta.bytes ?? size),
        ownerUid: payerUid,
        deduplicated: true,
        url: `/api/v1/notes/${encodeURIComponent(noteId)}/attachments/${hash}`,
        storageBytes: storageNow,
        storageLimit: STORAGE_LIMIT_BYTES,
        needsUpload: false,
      }
    }

    const admin =
      (await isAdminUid(tx, senderUid)) || (await isAdminUid(tx, payerUid))
    const credits = (await tx.get(docPath.credits(payerUid))) ?? {}
    const expired = creditsExpired(credits, now)
    const balanceBefore = expired ? 0 : roundUsd(spendableUsd(credits, now))

    if (!admin && balanceBefore <= 0 && storageNow + size > STORAGE_LIMIT_BYTES) {
      return failure(402, 'storage-over', {
        state: 'storage-over',
        storageBytes: storageNow,
        storageLimit: STORAGE_LIMIT_BYTES,
      })
    }

    // Nothing written: the caller stores the blob and comes back.
    if (!stored) return { ok: true, needsUpload: true, ownerUid: payerUid }

    const storageBytes = storageNow + size
    tx.set(metaPath, {
      ownerUid: payerUid,
      hash,
      bytes: size,
      contentType: mime,
      name: safeName,
      refCount: 1,
      createdAt: now,
      updatedAt: now,
    })
    tx.set(linkPath, {
      hash,
      ownerUid: payerUid,
      name: safeName,
      contentType: mime,
      bytes: size,
      createdAt: now,
    })
    tx.set(docPath.allowance(payerUid), { storageBytes }, { merge: true })

    return {
      ok: true,
      hash,
      name: safeName,
      contentType: mime,
      bytes: size,
      ownerUid: payerUid,
      deduplicated: false,
      url: `/api/v1/notes/${encodeURIComponent(noteId)}/attachments/${hash}`,
      storageBytes,
      storageLimit: STORAGE_LIMIT_BYTES,
      needsUpload: true,
    }
  })

  let txResult = await commit(false)
  if (txResult.ok && txResult.needsUpload) {
    const path = blobPathFor(txResult.ownerUid, hash)
    await blobStore.put(path, buffer, mime)
    txResult = await commit(true)
    // Deleting the last note that used these bytes removes the object after its
    // own commit, which can land between the two lines above.
    if (txResult.ok && !(await blobStore.exists(path))) await blobStore.put(path, buffer, mime)
  }
  if (!txResult.ok) return txResult

  const { ownerUid: _owner, needsUpload: _pending, ...publicResult } = txResult
  return publicResult
}

/** Download an attachment linked to `noteId` after checking note/folder read ACL. */
export async function getAttachmentOperation(store, blobStore, input) {
  const { senderUid, noteId, hash } = input ?? {}
  if (!senderUid) return failure(401, 'unauthenticated')
  if (!blobStore) return failure(503, 'attachments-not-configured')
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
    return failure(400, 'invalid-note')
  }
  if (!isValidHash(hash)) return failure(400, 'invalid-hash')

  const note = await store.readDoc(docPath.note(noteId))
  if (!note) return failure(404, 'note-not-found')
  const folder =
    note.aclSource === 'folder' && typeof note.folderId === 'string'
      ? await store.readDoc(docPath.folder(note.folderId))
      : null
  if (!canReadAcl(effectiveAcl(note, folder), senderUid)) {
    return failure(403, 'forbidden')
  }

  const link = await store.readDoc(docPath.noteAttachment(noteId, hash))
  if (!link) return failure(404, 'attachment-not-found')

  const ownerUid = link.ownerUid ?? payerOf(note)
  if (!ownerUid) return failure(404, 'attachment-not-found')

  const blob = await blobStore.get(blobPathFor(ownerUid, hash))
  if (!blob) return failure(404, 'attachment-not-found')

  return {
    ok: true,
    hash,
    name: link.name ?? 'attachment',
    contentType: link.contentType ?? blob.contentType ?? 'application/octet-stream',
    bytes: blob.bytes,
  }
}

/** List all attachments linked to `noteId` after checking note/folder read ACL. */
export async function listAttachmentsOperation(store, input) {
  const { senderUid, noteId } = input ?? {}
  if (!senderUid) return failure(401, 'unauthenticated')
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
    return failure(400, 'invalid-note')
  }

  const note = await store.readDoc(docPath.note(noteId))
  if (!note) return failure(404, 'note-not-found')
  const folder =
    note.aclSource === 'folder' && typeof note.folderId === 'string'
      ? await store.readDoc(docPath.folder(note.folderId))
      : null
  if (!canReadAcl(effectiveAcl(note, folder), senderUid)) {
    return failure(403, 'forbidden')
  }

  const docs = typeof store.listCollection === 'function'
    ? await store.listCollection(docPath.noteAttachments(noteId))
    : []

  const attachments = docs.map((doc) => ({
    hash: doc.hash,
    name: doc.name ?? 'attachment',
    contentType: doc.contentType ?? 'application/octet-stream',
    bytes: Math.max(0, Number(doc.bytes ?? 0)),
    url: `/api/v1/notes/${encodeURIComponent(noteId)}/attachments/${doc.hash}`,
  }))

  return { ok: true, attachments }
}

/**
 * Unlink an attachment from a note. When its refCount hits 0, deletes the blob
 * and decrements `allowance/{ownerUid}.storageBytes`.
 */
export async function deleteAttachmentOperation(store, blobStore, input) {
  const { senderUid, noteId, hash } = input ?? {}
  if (!senderUid) return failure(401, 'unauthenticated')
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
    return failure(400, 'invalid-note')
  }
  if (!isValidHash(hash)) return failure(400, 'invalid-hash')

  const result = await store.runTransaction(async (tx) => {
    const note = await tx.get(docPath.note(noteId))
    if (!note) return failure(404, 'note-not-found')
    const folder =
      note.aclSource === 'folder' && typeof note.folderId === 'string'
        ? await tx.get(docPath.folder(note.folderId))
        : null
    if (!canWriteAcl(effectiveAcl(note, folder), senderUid)) {
      return failure(403, 'forbidden')
    }

    const linkPath = docPath.noteAttachment(noteId, hash)
    const link = await tx.get(linkPath)
    if (!link) {
      return { ok: true, hash, idempotent: true, deleted: false, freedBytes: 0, deleteBlob: null }
    }

    const ownerUid = link.ownerUid ?? payerOf(note)
    if (!ownerUid) {
      tx.delete(linkPath)
      return { ok: true, hash, idempotent: false, deleted: true, freedBytes: 0, deleteBlob: null }
    }

    const metaPath = docPath.attachmentMeta(ownerUid, hash)
    // Firestore rejects a read that follows a write: every `get` goes first.
    const meta = await tx.get(metaPath)
    const allowance = (await tx.get(docPath.allowance(ownerUid))) ?? {}
    const refCount = Math.max(0, Number(meta?.refCount ?? 1)) - 1
    tx.delete(linkPath)
    if (refCount <= 0 && meta) {
      const freedBytes = Math.max(0, Number(meta.bytes ?? link.bytes ?? 0))
      tx.delete(metaPath)
      const storageBefore = Math.max(0, Number(allowance.storageBytes ?? 0))
      tx.set(docPath.allowance(ownerUid), { storageBytes: Math.max(0, storageBefore - freedBytes) }, { merge: true })
      return {
        ok: true,
        hash,
        idempotent: false,
        deleted: true,
        freedBytes,
        deleteBlob: blobPathFor(ownerUid, hash),
      }
    }

    if (meta) tx.set(metaPath, { refCount }, { merge: true })
    return { ok: true, hash, idempotent: false, deleted: true, freedBytes: 0, deleteBlob: null }
  })

  if (result.ok && result.deleteBlob && blobStore) {
    await blobStore.delete(result.deleteBlob).catch(() => undefined)
  }

  if (result.ok) {
    const { deleteBlob: _, ...publicResult } = result
    return publicResult
  }
  return result
}
