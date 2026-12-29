/**
 * Resumable, one-note-at-a-time conversion between plaintext and private
 * encrypted folders (docs/encryption-plan.md §8.2, issue #73).
 *
 * Design guarantees:
 *   - No silent re-encryption: always started explicitly by the folder owner.
 *   - Safe interruption: each note is read, transformed, and committed in an
 *     atomic Firestore batch before deleting leftover plaintext documents.
 *     Aborting via `AbortSignal` between notes loses no data.
 *   - Idempotent resume: re-running encryption reuses the folder key, skips
 *     already-clean encrypted notes, and removes any leftover plaintext
 *     `updates`, inline `markdown`, or `collab/state`.
 *   - Symmetric reverse path: converts encrypted notes and the folder back to
 *     plaintext using the same key hierarchy.
 */

import * as Y from 'yjs'
import {
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase/firestore'
import { base64ToBytes, bytesToBase64 } from './collab/encoding'
import {
  createFolderKey,
  createNoteCipher,
  createNoteKey,
  formatFullEncryptionDate,
  isFmd1String,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from './encryptedNotes'

/** Firestore allows 500 writes per batch; leave headroom for note/body/manifest/state. */
const MAX_DELETES_PER_BATCH = 400

export type ConversionDirection = 'encrypt' | 'decrypt'

export interface ConversionProgress {
  phase: 'preparing' | 'converting' | 'finalizing' | 'done'
  direction: ConversionDirection
  done: number
  total: number
  skippedTrashed: number
  currentNoteId?: string
}

export interface ConversionResult {
  direction: ConversionDirection
  aborted: boolean
  converted: number
  alreadyDone: number
  skippedTrashed: number
  deletedUpdates: number
  deletedLegacyState: boolean
  deletedInlineMarkdown: number
  /** Resolved folder key (only present when the folder remains encrypted). */
  folderKey?: CryptoKey
  /** Plaintext folder name (only present after decrypting back to plaintext). */
  folderName?: string
  /** ISO calendar date (`YYYY-MM-DD`) when PITR and backups have rolled past plaintext. */
  fullEncryptionDate?: string
}

export interface ConvertFolderOptions {
  fs: Firestore
  folderId: string
  umk: CryptoKey
  /** Caller uid for the Firestore `memberIds` list query filter. Defaults to folder ownerId. */
  uid?: string
  /** Fallback name if the folder had an empty or unreadable name. */
  folderNameFallback?: string
  signal?: AbortSignal
  onProgress?: (progress: ConversionProgress) => void
}

function isEncryptedDoc(data: Record<string, unknown> | undefined): boolean {
  const enc = data?.encryption
  return (
    !!enc &&
    typeof enc === 'object' &&
    (enc as { v?: unknown }).v === 1
  )
}

function sortByJid(docs: QueryDocumentSnapshot[]): QueryDocumentSnapshot[] {
  return [...docs].sort((a, b) => {
    const ja = Number(a.data().jid) || 0
    const jb = Number(b.data().jid) || 0
    return ja - jb
  })
}

function maxJidOf(docs: QueryDocumentSnapshot[], manifestJid: number): number {
  let max = manifestJid
  for (const d of docs) {
    const j = Number(d.data().jid) || 0
    if (j > max) max = j
  }
  return max
}

async function deleteRefsInChunks(fs: Firestore, refs: DocumentReference[]): Promise<void> {
  for (let i = 0; i < refs.length; i += MAX_DELETES_PER_BATCH) {
    const chunk = refs.slice(i, i + MAX_DELETES_PER_BATCH)
    const batch = writeBatch(fs)
    for (const ref of chunk) batch.delete(ref)
    await batch.commit()
  }
}

async function cleanupPlaintextLeftovers(
  fs: Firestore,
  noteRef: DocumentReference,
  noteData: Record<string, unknown>,
  stateExists: boolean,
  updateDocs: QueryDocumentSnapshot[]
): Promise<{ deletedUpdates: number; deletedLegacyState: boolean; deletedInlineMarkdown: number }> {
  const plaintextUpdates = updateDocs.filter((d) => !isFmd1String(d.data().data))
  const hasInline = Object.prototype.hasOwnProperty.call(noteData, 'markdown')
  if (!hasInline && !stateExists && plaintextUpdates.length === 0) {
    return { deletedUpdates: 0, deletedLegacyState: false, deletedInlineMarkdown: 0 }
  }

  const batch = writeBatch(fs)
  if (hasInline) {
    batch.update(noteRef, { markdown: deleteField(), updatedAt: serverTimestamp() })
  }
  if (stateExists) {
    batch.delete(doc(noteRef, 'collab', 'state'))
  }
  const firstChunk = plaintextUpdates.slice(0, MAX_DELETES_PER_BATCH)
  for (const upd of firstChunk) batch.delete(upd.ref)
  await batch.commit()

  if (plaintextUpdates.length > MAX_DELETES_PER_BATCH) {
    await deleteRefsInChunks(
      fs,
      plaintextUpdates.slice(MAX_DELETES_PER_BATCH).map((d) => d.ref)
    )
  }

  return {
    deletedUpdates: plaintextUpdates.length,
    deletedLegacyState: stateExists,
    deletedInlineMarkdown: hasInline ? 1 : 0,
  }
}

/**
 * Convert a private folder and all of its non-trashed notes to end-to-end
 * encrypted format (`fmd1`), removing every older plaintext layout (`updates`,
 * inline `markdown`, `collab/state`).
 *
 * Resumable: calling again after an interruption finishes remaining notes and
 * cleans up any leftover plaintext documents without losing data.
 */
export async function convertFolderToEncrypted(
  options: ConvertFolderOptions
): Promise<ConversionResult> {
  const { fs, folderId, umk, folderNameFallback = 'Folder', signal, onProgress } = options
  const result: ConversionResult = {
    direction: 'encrypt',
    aborted: false,
    converted: 0,
    alreadyDone: 0,
    skippedTrashed: 0,
    deletedUpdates: 0,
    deletedLegacyState: false,
    deletedInlineMarkdown: 0,
  }

  onProgress?.({
    phase: 'preparing',
    direction: 'encrypt',
    done: 0,
    total: 0,
    skippedTrashed: 0,
  })

  const folderRef = doc(fs, 'folders', folderId)
  const folderSnap = await getDoc(folderRef)
  if (!folderSnap.exists()) {
    throw new Error('Folder not found.')
  }
  const folderData = folderSnap.data()

  const memberIds = Array.isArray(folderData.memberIds) ? folderData.memberIds : []
  const access = typeof folderData.access === 'string' ? folderData.access : 'restricted'
  if (memberIds.length > 1 || access !== 'restricted') {
    throw new Error('Remove collaborators and link access before encrypting this folder.')
  }

  // Reuse existing FK when resuming a partially converted folder.
  let fk: CryptoKey
  if (isEncryptedDoc(folderData)) {
    if (typeof folderData.encryptedKey !== 'string') {
      throw new Error('Encrypted folder is missing its folder key.')
    }
    fk = await openFolderKey(umk, folderId, folderData.encryptedKey)
  } else {
    const rawName =
      typeof folderData.name === 'string' && folderData.name.trim()
        ? folderData.name.trim()
        : folderNameFallback
    const created = await createFolderKey(umk, folderId)
    fk = created.fk
    const encryptedName = await sealFolderName(fk, folderId, rawName)
    await updateDoc(folderRef, {
      name: '',
      encryption: { v: 1 },
      encryptedKey: created.encryptedKey,
      encryptedName,
      updatedAt: serverTimestamp(),
    })
  }
  result.folderKey = fk

  const memberUid =
    options.uid ?? (typeof folderData.ownerId === 'string' ? folderData.ownerId : '')
  const notesSnap = await getDocs(
    query(
      collection(fs, 'notes'),
      where('folderId', '==', folderId),
      where('memberIds', 'array-contains', memberUid)
    )
  )
  const activeNotes: QueryDocumentSnapshot[] = []
  for (const n of notesSnap.docs) {
    if (n.data().deletedAt != null) {
      result.skippedTrashed++
    } else {
      activeNotes.push(n)
    }
  }

  const total = activeNotes.length
  let done = 0

  for (const noteDoc of activeNotes) {
    if (signal?.aborted) {
      result.aborted = true
      return result
    }

    onProgress?.({
      phase: 'converting',
      direction: 'encrypt',
      done,
      total,
      skippedTrashed: result.skippedTrashed,
      currentNoteId: noteDoc.id,
    })
    if (signal?.aborted) {
      result.aborted = true
      return result
    }

    const noteRef = doc(fs, 'notes', noteDoc.id)
    const bodyRef = doc(noteRef, 'body', 'main')
    const manifestRef = doc(noteRef, 'collab', 'manifest')
    const stateRef = doc(noteRef, 'collab', 'state')
    const updatesCol = collection(noteRef, 'updates')

    const [freshNoteSnap, bodySnap, manifestSnap, stateSnap, updatesSnap] = await Promise.all([
      getDoc(noteRef),
      getDoc(bodyRef),
      getDoc(manifestRef),
      getDoc(stateRef),
      getDocs(updatesCol),
    ])
    if (!freshNoteSnap.exists()) {
      done++
      continue
    }
    const noteData = freshNoteSnap.data()

    // Already encrypted: clean up any leftover plaintext layouts without touching real fmd1 updates.
    if (isEncryptedDoc(noteData)) {
      const cleaned = await cleanupPlaintextLeftovers(
        fs,
        noteRef,
        noteData,
        stateSnap.exists(),
        updatesSnap.docs
      )
      result.deletedUpdates += cleaned.deletedUpdates
      result.deletedLegacyState = result.deletedLegacyState || cleaned.deletedLegacyState
      result.deletedInlineMarkdown += cleaned.deletedInlineMarkdown
      if (cleaned.deletedUpdates > 0 || cleaned.deletedLegacyState || cleaned.deletedInlineMarkdown > 0) {
        result.converted++
      } else {
        result.alreadyDone++
      }
      done++
      continue
    }

    const { ck, encryptedKey } = await createNoteKey(fk, folderId, noteDoc.id)
    const cipher = createNoteCipher(ck, noteDoc.id)
    const title = typeof noteData.title === 'string' ? noteData.title : ''
    const tags = Array.isArray(noteData.tags)
      ? noteData.tags.filter((t): t is string => typeof t === 'string')
      : []
    const encryptedMeta = await sealNoteMeta(ck, noteDoc.id, { title, tags })

    const hasInlineMarkdown = Object.prototype.hasOwnProperty.call(noteData, 'markdown')
    const plainBody = bodySnap.exists()
      ? ((bodySnap.data().markdown as string) ?? '')
      : ((noteData.markdown as string) ?? '')
    const sealedBody = await sealNoteBody(ck, noteDoc.id, plainBody)

    // Fold Yjs manifest + legacy collab/state + updates into one encrypted snapshot.
    const sortedUpdates = sortByJid(updatesSnap.docs)
    const hasCollab = manifestSnap.exists() || stateSnap.exists() || sortedUpdates.length > 0
    let encryptedManifest: Record<string, unknown> | null = null
    if (hasCollab) {
      const ydoc = new Y.Doc()
      const manifestData = manifestSnap.exists() ? manifestSnap.data() : undefined
      const manifestJid = manifestData ? Number(manifestData.jid) || 0 : 0
      if (manifestData && typeof manifestData.snapshot === 'string' && manifestData.snapshot) {
        Y.applyUpdate(ydoc, base64ToBytes(manifestData.snapshot))
      }
      if (stateSnap.exists()) {
        const legacyState = stateSnap.data().state
        if (typeof legacyState === 'string' && legacyState) {
          Y.applyUpdate(ydoc, base64ToBytes(legacyState))
        }
      }
      for (const upd of sortedUpdates) {
        const raw = upd.data().data
        if (typeof raw === 'string' && raw) {
          Y.applyUpdate(ydoc, base64ToBytes(raw))
        }
      }
      const merged = Y.encodeStateAsUpdate(ydoc)
      const sealedSnapshot = await cipher.sealSnapshot(merged)
      const maxJid = maxJidOf(sortedUpdates, manifestJid)
      encryptedManifest = {
        epoch: 1,
        snapshot: bytesToBase64(sealedSnapshot),
        stateVector: '',
        jid: maxJid,
        bytes: sealedSnapshot.byteLength,
        clientId: ydoc.clientID,
        updatedAt: serverTimestamp(),
      }
      ydoc.destroy()
    }

    const nextVersion = (typeof noteData.version === 'number' ? noteData.version : 0) + 1
    const batch = writeBatch(fs)
    const noteUpdate: Record<string, unknown> = {
      encryption: { v: 1 },
      encryptedKey,
      encryptedMeta,
      title: '',
      tags: [],
      markdownBytes: sealedBody.length,
      version: nextVersion,
      updatedAt: serverTimestamp(),
    }
    if (hasInlineMarkdown) noteUpdate.markdown = deleteField()
    batch.update(noteRef, noteUpdate)

    batch.set(bodyRef, {
      markdown: sealedBody,
      bytes: sealedBody.length,
      version: nextVersion,
      updatedAt: serverTimestamp(),
    })

    if (encryptedManifest) {
      batch.set(manifestRef, encryptedManifest)
    }
    if (stateSnap.exists()) {
      batch.delete(stateRef)
    }

    const firstDeletes = sortedUpdates.slice(0, MAX_DELETES_PER_BATCH)
    for (const upd of firstDeletes) batch.delete(upd.ref)

    await batch.commit()

    if (sortedUpdates.length > MAX_DELETES_PER_BATCH) {
      await deleteRefsInChunks(
        fs,
        sortedUpdates.slice(MAX_DELETES_PER_BATCH).map((d) => d.ref)
      )
    }

    result.converted++
    result.deletedUpdates += sortedUpdates.length
    if (stateSnap.exists()) result.deletedLegacyState = true
    if (hasInlineMarkdown) result.deletedInlineMarkdown++
    done++
  }

  onProgress?.({
    phase: 'finalizing',
    direction: 'encrypt',
    done,
    total,
    skippedTrashed: result.skippedTrashed,
  })

  // Record completion timestamp so the UI can show "fully encrypted from {date}".
  const completedAt = new Date()
  await updateDoc(folderRef, {
    encryptedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  })
  result.fullEncryptionDate = formatFullEncryptionDate(completedAt)

  onProgress?.({
    phase: 'done',
    direction: 'encrypt',
    done,
    total,
    skippedTrashed: result.skippedTrashed,
  })

  return result
}

/**
 * Convert an encrypted folder and all of its non-trashed notes back to
 * plaintext format, folding any encrypted Yjs history into a plaintext
 * `collab/manifest` before stripping the folder's encryption fields.
 */
export async function convertFolderToPlaintext(
  options: ConvertFolderOptions
): Promise<ConversionResult> {
  const { fs, folderId, umk, folderNameFallback = 'Folder', signal, onProgress } = options
  const result: ConversionResult = {
    direction: 'decrypt',
    aborted: false,
    converted: 0,
    alreadyDone: 0,
    skippedTrashed: 0,
    deletedUpdates: 0,
    deletedLegacyState: false,
    deletedInlineMarkdown: 0,
  }

  onProgress?.({
    phase: 'preparing',
    direction: 'decrypt',
    done: 0,
    total: 0,
    skippedTrashed: 0,
  })

  const folderRef = doc(fs, 'folders', folderId)
  const folderSnap = await getDoc(folderRef)
  if (!folderSnap.exists()) {
    throw new Error('Folder not found.')
  }
  const folderData = folderSnap.data()

  if (!isEncryptedDoc(folderData)) {
    result.folderName = typeof folderData.name === 'string' ? folderData.name : folderNameFallback
    onProgress?.({ phase: 'done', direction: 'decrypt', done: 0, total: 0, skippedTrashed: 0 })
    return result
  }
  if (typeof folderData.encryptedKey !== 'string') {
    throw new Error('Encrypted folder is missing its folder key.')
  }

  const fk = await openFolderKey(umk, folderId, folderData.encryptedKey)
  const folderName =
    typeof folderData.encryptedName === 'string'
      ? await openFolderName(fk, folderId, folderData.encryptedName)
      : folderNameFallback

  const memberUid =
    options.uid ?? (typeof folderData.ownerId === 'string' ? folderData.ownerId : '')
  const notesSnap = await getDocs(
    query(
      collection(fs, 'notes'),
      where('folderId', '==', folderId),
      where('memberIds', 'array-contains', memberUid)
    )
  )
  const activeNotes: QueryDocumentSnapshot[] = []
  for (const n of notesSnap.docs) {
    if (n.data().deletedAt != null) {
      result.skippedTrashed++
    } else {
      activeNotes.push(n)
    }
  }

  const total = activeNotes.length
  let done = 0

  for (const noteDoc of activeNotes) {
    if (signal?.aborted) {
      result.aborted = true
      result.folderKey = fk
      return result
    }

    onProgress?.({
      phase: 'converting',
      direction: 'decrypt',
      done,
      total,
      skippedTrashed: result.skippedTrashed,
      currentNoteId: noteDoc.id,
    })
    if (signal?.aborted) {
      result.aborted = true
      result.folderKey = fk
      return result
    }

    const noteRef = doc(fs, 'notes', noteDoc.id)
    const bodyRef = doc(noteRef, 'body', 'main')
    const manifestRef = doc(noteRef, 'collab', 'manifest')
    const stateRef = doc(noteRef, 'collab', 'state')
    const updatesCol = collection(noteRef, 'updates')

    const [freshNoteSnap, bodySnap, manifestSnap, stateSnap, updatesSnap] = await Promise.all([
      getDoc(noteRef),
      getDoc(bodyRef),
      getDoc(manifestRef),
      getDoc(stateRef),
      getDocs(updatesCol),
    ])
    if (!freshNoteSnap.exists()) {
      done++
      continue
    }
    const noteData = freshNoteSnap.data()

    if (!isEncryptedDoc(noteData)) {
      result.alreadyDone++
      done++
      continue
    }
    if (typeof noteData.encryptedKey !== 'string') {
      throw new Error(`Encrypted note ${noteDoc.id} is missing its key.`)
    }

    const ck = await openNoteKey(fk, noteDoc.id, noteData.encryptedKey)
    const cipher = createNoteCipher(ck, noteDoc.id)
    const meta =
      typeof noteData.encryptedMeta === 'string'
        ? await openNoteMeta(ck, noteDoc.id, noteData.encryptedMeta)
        : { title: '', tags: [] }

    const rawBody = bodySnap.exists() ? bodySnap.data().markdown : ''
    const plainBody =
      typeof rawBody === 'string' && isFmd1String(rawBody)
        ? await openNoteBody(ck, noteDoc.id, rawBody)
        : typeof rawBody === 'string'
          ? rawBody
          : ''

    const sortedUpdates = sortByJid(updatesSnap.docs)
    const hasCollab = manifestSnap.exists() || stateSnap.exists() || sortedUpdates.length > 0
    let plainManifest: Record<string, unknown> | null = null
    if (hasCollab) {
      const ydoc = new Y.Doc()
      const manifestData = manifestSnap.exists() ? manifestSnap.data() : undefined
      const manifestJid = manifestData ? Number(manifestData.jid) || 0 : 0
      if (manifestData && typeof manifestData.snapshot === 'string' && manifestData.snapshot) {
        const bytes = base64ToBytes(manifestData.snapshot)
        const opened = isFmd1String(manifestData.snapshot)
          ? await cipher.openSnapshot(bytes)
          : bytes
        Y.applyUpdate(ydoc, opened)
      }
      if (stateSnap.exists()) {
        const legacyState = stateSnap.data().state
        if (typeof legacyState === 'string' && legacyState) {
          Y.applyUpdate(ydoc, base64ToBytes(legacyState))
        }
      }
      for (const upd of sortedUpdates) {
        const raw = upd.data().data
        if (typeof raw === 'string' && raw) {
          const bytes = base64ToBytes(raw)
          const opened = isFmd1String(raw) ? await cipher.openUpdate(bytes) : bytes
          Y.applyUpdate(ydoc, opened)
        }
      }
      const merged = Y.encodeStateAsUpdate(ydoc)
      const maxJid = maxJidOf(sortedUpdates, manifestJid)
      plainManifest = {
        epoch: 1,
        snapshot: bytesToBase64(merged),
        stateVector: bytesToBase64(Y.encodeStateVector(ydoc)),
        jid: maxJid,
        bytes: merged.byteLength,
        clientId: ydoc.clientID,
        updatedAt: serverTimestamp(),
      }
      ydoc.destroy()
    }

    const nextVersion = (typeof noteData.version === 'number' ? noteData.version : 0) + 1
    const batch = writeBatch(fs)
    batch.update(noteRef, {
      encryption: deleteField(),
      encryptedKey: deleteField(),
      encryptedMeta: deleteField(),
      title: meta.title,
      tags: meta.tags,
      markdownBytes: plainBody.length,
      version: nextVersion,
      updatedAt: serverTimestamp(),
    })
    batch.set(bodyRef, {
      markdown: plainBody,
      bytes: plainBody.length,
      version: nextVersion,
      updatedAt: serverTimestamp(),
    })
    if (plainManifest) {
      batch.set(manifestRef, plainManifest)
    }
    if (stateSnap.exists()) {
      batch.delete(stateRef)
    }

    const firstDeletes = sortedUpdates.slice(0, MAX_DELETES_PER_BATCH)
    for (const upd of firstDeletes) batch.delete(upd.ref)

    await batch.commit()

    if (sortedUpdates.length > MAX_DELETES_PER_BATCH) {
      await deleteRefsInChunks(
        fs,
        sortedUpdates.slice(MAX_DELETES_PER_BATCH).map((d) => d.ref)
      )
    }

    result.converted++
    result.deletedUpdates += sortedUpdates.length
    if (stateSnap.exists()) result.deletedLegacyState = true
    done++
  }

  onProgress?.({
    phase: 'finalizing',
    direction: 'decrypt',
    done,
    total,
    skippedTrashed: result.skippedTrashed,
  })

  await updateDoc(folderRef, {
    name: folderName,
    encryption: deleteField(),
    encryptedKey: deleteField(),
    encryptedName: deleteField(),
    encryptedAt: deleteField(),
    updatedAt: serverTimestamp(),
  })

  result.folderName = folderName

  onProgress?.({
    phase: 'done',
    direction: 'decrypt',
    done,
    total,
    skippedTrashed: result.skippedTrashed,
  })

  return result
}
