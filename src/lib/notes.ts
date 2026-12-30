import * as Y from 'yjs'
import { t } from '../i18n/index.ts'
import { aesKey, fromB64, open, randomKey, seal, toB64 } from './fmd1'
import {
  createFolderKey,
  createNoteKey,
  folderKeyId,
  isEncryptedFolder,
  noteEpochFromEnvelope,
  noteKeyId,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  openRawFolderKey,
  rewrapNoteKey,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from './encryptedNotes'
import {
  defaultPinStore,
  folderGrantId,
  grantFolderKey,
  rotateFolderKey,
  type PinStore,
  type RotationMember,
} from './encryptedSharing'
import { getProfileName, getProfilePublicKey } from './directory'
import {
  collection,
  deleteField,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
  type Firestore,
  type Transaction,
  type WriteBatch,
} from 'firebase/firestore'
import { auth, db } from '../firebase'
import { deleteRemoteNote, newOpId, postBody, proxyEnabled, purgeRemoteNote } from './proxy'
import {
  applyLocalOrder,
  createLocalFolder,
  createLocalNote,
  deleteLocalFolder,
  deleteLocalNote,
  restoreLocalNote,
  trashLocalNote,
  fetchLocalBodies,
  getLocalFolder,
  importLocalNotes,
  isLocalMode,
  moveLocalFolder,
  moveLocalNoteTo,
  renameLocalFolder,
  reserveLocalFolderId,
  reserveLocalNoteId,
  saveLocalNoteContent,
  setLocalFolderSort,
  setLocalRootSort,
  subscribeLocalBody,
  subscribeLocalFolders,
  subscribeLocalNote,
  subscribeLocalNotes,
  subscribeLocalSettings,
  updateLocalFolderTags,
} from './localStore'
import { canReadAcl, canWriteAcl, type Access, type Acl, type Role } from './acl'
import { DEFAULT_SORT, type SortMode } from './sorting'
import { EMPTY_CANVAS_JSON, MAX_CANVAS_CHARS } from './canvas/model'

export type { Access, Acl, Role } from './acl'
export { accessLabel, roleLabel, aclMembers, canReadAcl, canWriteAcl, isAclOwner, roleOf } from './acl'

export type AclSource = 'own' | 'folder'

/**
 * What a note holds. `note` is markdown; `canvas` is a JSON Canvas document in
 * the same body field (see `lib/canvas/model`). Absent on notes written before
 * canvases existed, which read as `note`.
 */
export type NoteKind = 'note' | 'canvas'

export interface Note extends Acl {
  id: string
  ownerId: string
  folderId: string | null
  aclSource: AclSource
  kind: NoteKind
  title: string
  /**
   * The body. Only filled for a note that is open (its `body/main` is
   * subscribed) or for a legacy note that still carries `markdown` inline; the
   * workspace list never downloads bodies.
   */
  markdown: string
  /** Size of the body in characters, kept on the note so the list can total it. */
  markdownBytes?: number
  /** Derived from the markdown on save; used to filter without downloading bodies. */
  tags: string[]
  /** Position inside its folder when the folder sorts manually. */
  order: number
  /** Version of the note document. */
  version: number
  /** Present when the note is end-to-end encrypted (`{ v: 1 }`). */
  encryption?: { v: 1 }
  /** Base64 fmd1 envelope holding the encrypted title and tags. */
  encryptedMeta?: string
  /** Base64 fmd1 envelope holding the note key wrapped by its folder key (or UMK at root). */
  encryptedKey?: string
  /** Folder key epoch active when the note's CK was last freshly minted (defaults to 1). */
  keyEpoch?: number
  /** When set, the note is in Trash and scheduled for permanent purge after 30 days. */
  deletedAt?: Timestampish | null
  createdAt?: Timestampish | null
  updatedAt?: Timestampish | null
}

export interface Folder extends Acl {
  id: string
  ownerId: string
  name: string
  parentId: string | null
  /** How this folder orders its children; `undefined` inherits from the parent. */
  sort?: SortMode
  /** Position inside its parent when the parent sorts manually. */
  order: number
  tags: string[]
  /** Present when the folder is end-to-end encrypted (`{ v: 1 }`). */
  encryption?: { v: 1 }
  /** Base64 fmd1 envelope holding the encrypted folder name. */
  encryptedName?: string
  /** Base64 fmd1 envelope holding the folder key wrapped by the UMK. */
  encryptedKey?: string
  /** Current folder key epoch (defaults to 1). Incremented when a member is removed. */
  epoch?: number
  /** Timestamp when folder encryption finished (used to compute full-encryption date). */
  encryptedAt?: Timestampish | null
  createdAt?: Timestampish | null
  updatedAt?: Timestampish | null
}

interface Timestampish {
  seconds: number
}

/**
 * The note's own record, as the margin prints it.
 *
 * Two facts, both already on the note: how many times it has been written
 * (`version` bumps on every save) and when it last was. The date is local and
 * ISO-shaped on purpose — a machine fact should look like one, and a relative
 * "3m ago" needs a clock that ticks and a locale that does not always agree.
 */
export function noteStamp(note: Pick<Note, 'version' | 'updatedAt'>): {
  version: number
  date: string | null
} {
  const seconds = note.updatedAt?.seconds
  if (!seconds) return { version: note.version, date: null }
  const at = new Date(seconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    version: note.version,
    date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
  }
}

export const MAX_MARKDOWN_BYTES = 250_000
export const MAX_TITLE_LENGTH = 300
export const MAX_FOLDER_NAME = 120

// ---------- mapping ----------

function aclFrom(data: Record<string, unknown>): Acl {
  return {
    memberIds: (data.memberIds as string[]) ?? [],
    roles: (data.roles as Record<string, Role>) ?? {},
    access: ((data.access as Access) ?? 'restricted'),
  }
}

export function isEncryptedNote(note: Pick<Note, 'encryption'> | null | undefined): boolean {
  return note?.encryption?.v === 1
}

export function toNote(id: string, data: Record<string, unknown>): Note {
  const encryption =
    data.encryption &&
    typeof data.encryption === 'object' &&
    (data.encryption as { v?: unknown }).v === 1
      ? ({ v: 1 } as const)
      : undefined
  return {
    id,
    ownerId: (data.ownerId as string) ?? '',
    folderId: (data.folderId as string | null) ?? null,
    aclSource: ((data.aclSource as AclSource) ?? 'own'),
    kind: data.kind === 'canvas' ? 'canvas' : 'note',
    ...aclFrom(data),
    title: (data.title as string) ?? '',
    markdown: (data.markdown as string) ?? '',
    markdownBytes: typeof data.markdownBytes === 'number' ? data.markdownBytes : undefined,
    tags: (data.tags as string[]) ?? [],
    order: (data.order as number) ?? 0,
    version: (data.version as number) ?? 0,
    ...(encryption ? { encryption } : {}),
    ...(typeof data.encryptedMeta === 'string' ? { encryptedMeta: data.encryptedMeta } : {}),
    ...(typeof data.encryptedKey === 'string' ? { encryptedKey: data.encryptedKey } : {}),
    ...(typeof data.keyEpoch === 'number' && data.keyEpoch >= 1 ? { keyEpoch: data.keyEpoch } : {}),
    deletedAt: (data.deletedAt as Timestampish | null) ?? null,
    createdAt: (data.createdAt as Timestampish) ?? null,
    updatedAt: (data.updatedAt as Timestampish) ?? null,
  }
}

export function toFolder(id: string, data: Record<string, unknown>): Folder {
  const encryption =
    data.encryption &&
    typeof data.encryption === 'object' &&
    (data.encryption as { v?: unknown }).v === 1
      ? ({ v: 1 } as const)
      : undefined
  return {
    id,
    ownerId: (data.ownerId as string) ?? '',
    name: (data.name as string) ?? '',
    parentId: (data.parentId as string | null) ?? null,
    sort: (data.sort as SortMode | undefined) ?? undefined,
    order: (data.order as number) ?? 0,
    tags: (data.tags as string[]) ?? [],
    ...(encryption ? { encryption } : {}),
    ...(typeof data.encryptedName === 'string' ? { encryptedName: data.encryptedName } : {}),
    ...(typeof data.encryptedKey === 'string' ? { encryptedKey: data.encryptedKey } : {}),
    ...(typeof data.epoch === 'number' && data.epoch >= 1 ? { epoch: data.epoch } : {}),
    ...(data.encryptedAt ? { encryptedAt: data.encryptedAt as Timestampish } : {}),
    ...aclFrom(data),
    createdAt: (data.createdAt as Timestampish) ?? null,
    updatedAt: (data.updatedAt as Timestampish) ?? null,
  }
}

const CLOSED_ACL: Acl = { memberIds: [], roles: {}, access: 'restricted' }

/**
 * A note inherits its folder's ACL unless it carries its own. Unknown or
 * deleted folders resolve to a closed ACL — same fail-closed behaviour the
 * rules implement.
 */
export function effectiveAcl(note: Note, folders: Folder[]): Acl {
  if (note.aclSource === 'folder') {
    const folder = folders.find((f) => f.id === note.folderId)
    return folder
      ? { memberIds: folder.memberIds, roles: folder.roles, access: folder.access }
      : CLOSED_ACL
  }
  return { memberIds: note.memberIds, roles: note.roles, access: note.access }
}

export function noteCanEdit(note: Note, folders: Folder[], uid: string | undefined): boolean {
  return canWriteAcl(effectiveAcl(note, folders), uid)
}

export function noteCanRead(note: Note, folders: Folder[], uid: string | undefined): boolean {
  return canReadAcl(effectiveAcl(note, folders), uid)
}

// ---------- subscriptions ----------

/**
 * Reads a pending `serverTimestamp()` as the local clock instead of `null`.
 *
 * `deletedAt` is what marks a note as trashed: read as `null`, a note just moved
 * to Trash stays in the active list until the server acknowledges the write, and
 * for as long as the device is offline.
 */
const PENDING_TIMESTAMPS = { serverTimestamps: 'estimate' } as const

export function subscribeMyNotes(
  uid: string,
  onChange: (notes: Note[]) => void,
  onError: (message: string) => void
): () => void {
  if (isLocalMode()) return subscribeLocalNotes(uid, onChange)
  if (!db) return () => undefined
  const q = query(
    collection(db, 'notes'),
    where('memberIds', 'array-contains', uid),
    orderBy('updatedAt', 'desc')
  )
  return onSnapshot(
    q,
    (snap) => onChange(snap.docs.map((d) => toNote(d.id, d.data(PENDING_TIMESTAMPS)))),
    (err) => onError(err.message)
  )
}

export function subscribeMyFolders(
  uid: string,
  onChange: (folders: Folder[]) => void,
  onError: (message: string) => void
): () => void {
  if (isLocalMode()) return subscribeLocalFolders(uid, onChange)
  if (!db) return () => undefined
  // No orderBy('name'): encrypted folders store an empty `name` and clients sort in memory.
  const q = query(collection(db, 'folders'), where('memberIds', 'array-contains', uid))
  return onSnapshot(
    q,
    (snap) => onChange(snap.docs.map((d) => toFolder(d.id, d.data()))),
    (err) => onError(err.message)
  )
}

export function subscribeNote(
  noteId: string,
  onChange: (note: Note | null) => void,
  onError: (message: string) => void
): () => void {
  if (isLocalMode()) return subscribeLocalNote(noteId, onChange)
  if (!db) return () => undefined
  return onSnapshot(
    doc(db, 'notes', noteId),
    (snap) => {
      if (!isSnapshotAnswer(snap.exists(), snap.metadata.fromCache)) return
      onChange(snap.exists() ? toNote(snap.id, snap.data(PENDING_TIMESTAMPS)) : null)
    },
    (err) => onError(err.message)
  )
}

/**
 * Whether a document snapshot is an answer the UI may act on.
 *
 * With the persistent cache, the first snapshot of a document the cache has
 * never held arrives *from the cache* and says "does not exist" — before the
 * server has been asked. A tab restored at startup hit exactly that, and the
 * pane said "This note does not exist or you do not have access" for a note
 * that was a few hundred milliseconds from loading. A document that exists is
 * always an answer; a miss only counts once the server has confirmed it.
 */
export function isSnapshotAnswer(exists: boolean, fromCache: boolean): boolean {
  return exists || !fromCache
}

/** The note body document. Kept apart so the workspace list stays small. */
function bodyRef(noteId: string) {
  return doc(db!, 'notes', noteId, 'body', 'main')
}

/**
 * The body of one note, live.
 *
 * This replaces the whole-document subscription the app used to keep per open
 * note: the note's metadata already arrives through the workspace list, so what
 * a pane needs is only the text.
 */
export function subscribeNoteBody(
  noteId: string,
  onChange: (body: string | null) => void,
  onError: (message: string) => void
): () => void {
  if (isLocalMode()) return subscribeLocalBody(noteId, onChange)
  if (!db) return () => undefined
  return onSnapshot(
    bodyRef(noteId),
    (snap) => {
      // Same cache-first miss as `subscribeNote`: reported as `null`, it would
      // open an empty, editable page over a note that has text on the server.
      if (!isSnapshotAnswer(snap.exists(), snap.metadata.fromCache)) return
      onChange(snap.exists() ? ((snap.data().markdown as string) ?? '') : null)
    },
    (err) => onError(err.message)
  )
}

/**
 * Bodies for notes that are not open (export a vault, rename a tag).
 *
 * Notes written before the split still keep the text in the note document, so
 * the fallback reads it from there instead of reporting an empty note.
 */
export async function fetchNoteBodies(
  noteIds: string[],
  options: FetchBodiesOptions = {}
): Promise<Map<string, string>> {
  const { bodies, failed } = await fetchNoteBodiesReport(noteIds, options)
  failed.forEach((noteId) => bodies.set(noteId, ''))
  return bodies
}

interface FetchBodiesOptions {
  onProgress?: (done: number) => void
  concurrency?: number
}

/**
 * Same read, but a body that could not be fetched (offline, no access) is listed
 * in `failed` and left out of `bodies`, so it cannot pass for an empty note.
 */
export async function fetchNoteBodiesReport(
  noteIds: string[],
  { onProgress, concurrency = 8 }: FetchBodiesOptions = {}
): Promise<{ bodies: Map<string, string>; failed: string[] }> {
  if (isLocalMode()) return { bodies: await fetchLocalBodies(noteIds), failed: [] }
  const bodies = new Map<string, string>()
  const failed: string[] = []
  if (!db) return { bodies, failed }
  const database = db
  let done = 0

  for (let start = 0; start < noteIds.length; start += concurrency) {
    const slice = noteIds.slice(start, start + concurrency)
    await Promise.all(
      slice.map(async (noteId) => {
        try {
          const snap = await getDoc(doc(database, 'notes', noteId, 'body', 'main'))
          if (snap.exists()) {
            bodies.set(noteId, (snap.data().markdown as string) ?? '')
            return
          }
          const noteSnap = await getDoc(doc(database, 'notes', noteId))
          bodies.set(noteId, (noteSnap.data()?.markdown as string) ?? '')
        } catch {
          failed.push(noteId)
        }
      })
    )
    done += slice.length
    onProgress?.(done)
  }
  return { bodies, failed }
}

// ---------- notes ----------

/**
 * Client-side id for a note that does not exist yet: lets the tab open on the
 * first frame while Firestore creates the document in the background.
 */
export function reserveNoteId(): string | null {
  if (isLocalMode()) return reserveLocalNoteId()
  if (!db) return null
  return doc(collection(db, 'notes')).id
}

/**
 * The note a tab shows before its document exists.
 *
 * Creating a note is one round trip; without this draft the tab stays empty for
 * that whole time (and for the body subscription after it). The draft has
 * exactly the fields `createNote` writes, so the swap from draft to stored note
 * is invisible.
 */
export function newNoteDraft(
  uid: string,
  folder: Folder | null | undefined,
  id: string,
  kind: NoteKind = 'note'
): Note {
  const acl: Acl = folder
    ? { memberIds: folder.memberIds, roles: folder.roles, access: folder.access }
    : { memberIds: [uid], roles: { [uid]: 'owner' }, access: 'restricted' }
  return {
    id,
    ownerId: uid,
    folderId: folder ? folder.id : null,
    aclSource: folder ? 'folder' : 'own',
    ...acl,
    kind,
    // A new note is nameless: the pane shows "Untitled" as its placeholder, and a
    // note nobody ever names keeps an empty title instead of storing that word.
    title: '',
    markdown: '',
    tags: [],
    order: 0,
    version: 1,
  }
}

export async function createNote(
  uid: string,
  folder?: Folder,
  id?: string,
  kind: NoteKind = 'note'
): Promise<Note> {
  if (isLocalMode()) return createLocalNote(uid, folder, id, kind)
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const ref = id ? doc(db, 'notes', id) : doc(collection(db, 'notes'))
  const now = serverTimestamp()
  const acl: Acl = folder
    ? { memberIds: folder.memberIds, roles: folder.roles, access: folder.access }
    : { memberIds: [uid], roles: { [uid]: 'owner' }, access: 'restricted' }

  const body = kind === 'canvas' ? EMPTY_CANVAS_JSON : ''
  const batch = writeBatch(db)
  batch.set(ref, {
    ownerId: uid,
    folderId: folder ? folder.id : null,
    aclSource: folder ? 'folder' : 'own',
    ...(kind === 'canvas' ? { kind } : {}),
    ...acl,
    title: '',
    markdownBytes: body.length,
    tags: [],
    version: 1,
    createdAt: now,
    updatedAt: now,
  })
  // An empty body document from the start, so every note has the same shape
  // (a canvas starts from the empty JSON Canvas file instead of nothing).
  batch.set(doc(ref, 'body', 'main'), bodyDocument(body, 1))
  await batch.commit()

  return newNoteDraft(uid, folder, ref.id, kind)
}

/** An edit made before the note document existed, waiting for it. */
export interface DeferredWrite {
  patch: { title?: string; markdown?: string; tags?: string[] }
  /** The body limit of the last write (a canvas allows more than markdown). */
  maxChars: number
}

/**
 * Merges an edit into the queue, last value per field. A rename followed by a
 * canvas edit must keep both: replacing the queue would lose the title.
 */
export function mergeDeferred(
  previous: DeferredWrite | null,
  patch: DeferredWrite['patch'],
  maxChars: number
): DeferredWrite {
  return { patch: { ...(previous?.patch ?? {}), ...patch }, maxChars }
}

/**
 * Commits writes sealed with folder keys, only while each key is still the
 * folder's current one.
 *
 * A client can hold the folder key from before a rotation for a moment (or for
 * longer, if fetching its new grant failed). Anything it sealed then would be
 * readable by the member that rotation removed, and by nobody else. The folder
 * name is always sealed with the current key, so a key that does not open it is
 * stale and the commit is refused.
 *
 * Touching the folder makes a rotation running at the same time start over and
 * see these writes (see `rotateAndRemoveEncryptedFolderMember`).
 */
async function commitUnderFolderKeys(
  database: Firestore,
  keys: Map<string, CryptoKey>,
  write: (tx: Transaction) => void
): Promise<void> {
  await runTransaction(database, async (tx) => {
    const refs: DocumentReference[] = []
    for (const [folderId, fk] of keys) {
      const ref = doc(database, 'folders', folderId)
      const encryptedName = (await tx.get(ref)).data()?.encryptedName
      if (typeof encryptedName !== 'string') throw new Error('folder is not encrypted')
      await openFolderName(fk, folderId, encryptedName)
      refs.push(ref)
    }
    write(tx)
    refs.forEach((ref) => tx.update(ref, { updatedAt: serverTimestamp() }))
  })
}

/**
 * Partial update: only the fields present in the patch are written.
 *
 * This used to always write `title`, defaulting to an empty string, so saving
 * markdown (which does not carry the title) wiped the note's title on every
 * save — one second after opening it.
 */
/**
 * Metadata patch for a note. Only the fields present end up in the write; the
 * body never travels in this document (see `bodyDocument`).
 */
export async function createEncryptedNote(
  uid: string,
  folder: Folder,
  fk: CryptoKey,
  id?: string,
  kind: NoteKind = 'note'
): Promise<{ note: Note; ck: CryptoKey }> {
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const ref = id ? doc(db, 'notes', id) : doc(collection(db, 'notes'))
  const now = serverTimestamp()
  const acl: Acl = { memberIds: folder.memberIds, roles: folder.roles, access: folder.access }
  const body = kind === 'canvas' ? EMPTY_CANVAS_JSON : ''
  const { ck, encryptedKey } = await createNoteKey(fk, folder.id, ref.id, folder.epoch)
  const encryptedMeta = await sealNoteMeta(ck, ref.id, { title: '', tags: [] })
  const sealedBody = await sealNoteBody(ck, ref.id, body)
  await commitUnderFolderKeys(db, new Map([[folder.id, fk]]), (tx) => {
    tx.set(ref, {
      ownerId: uid,
      folderId: folder.id,
      aclSource: 'folder',
      ...(kind === 'canvas' ? { kind } : {}),
      ...acl,
      title: '',
      markdownBytes: sealedBody.length,
      tags: [],
      version: 1,
      encryption: { v: 1 },
      encryptedKey,
      encryptedMeta,
      keyEpoch: folder.epoch ?? 1,
      createdAt: now,
      updatedAt: now,
    })
    tx.set(doc(ref, 'body', 'main'), {
      markdown: sealedBody,
      bytes: sealedBody.length,
      version: 1,
      updatedAt: serverTimestamp(),
    })
  })
  const note: Note = {
    ...newNoteDraft(uid, folder, ref.id, kind),
    encryption: { v: 1 },
    encryptedKey,
    encryptedMeta,
    keyEpoch: folder.epoch ?? 1,
  }
  return { note, ck }
}

export async function saveEncryptedNoteContent(
  noteId: string,
  ck: CryptoKey,
  patch: {
    title?: string
    markdown?: string
    tags?: string[]
    version?: number
    /** Used when only title or tags changed so `encryptedMeta` stays complete. */
    currentMeta?: { title: string; tags: string[] }
  }
): Promise<void> {
  const encryptedMeta =
    patch.title !== undefined || patch.tags !== undefined
      ? await sealNoteMeta(ck, noteId, {
          title: patch.title ?? patch.currentMeta?.title ?? '',
          tags: patch.tags ?? patch.currentMeta?.tags ?? [],
        })
      : undefined
  const sealedBody =
    patch.markdown !== undefined ? await sealNoteBody(ck, noteId, patch.markdown) : undefined

  if (proxyEnabled && sealedBody !== undefined) {
    await postBody(
      noteId,
      {
        markdown: sealedBody,
        ...(encryptedMeta !== undefined ? { encryptedMeta } : {}),
        ...(patch.version !== undefined ? { version: patch.version } : {}),
      },
      newOpId()
    )
    return
  }
  if (!db) return
  const batch = writeBatch(db)
  const metadata: Record<string, unknown> = {
    ...buildNoteUpdate({
      encryptedMeta,
      version: patch.version,
      markdownBytes: sealedBody?.length,
    }),
    updatedAt: serverTimestamp(),
  }
  if (sealedBody !== undefined) {
    batch.set(
      bodyRef(noteId),
      {
        markdown: sealedBody,
        bytes: sealedBody.length,
        version: patch.version ?? 0,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    )
  }
  batch.update(doc(db, 'notes', noteId), metadata)
  await batch.commit()
}

export function buildNoteUpdate(patch: {
  title?: string
  tags?: string[]
  encryptedMeta?: string
  version?: number
  markdownBytes?: number
}): Record<string, unknown> {
  const update: Record<string, unknown> = {}
  if (patch.title !== undefined) update.title = patch.title.slice(0, MAX_TITLE_LENGTH)
  if (patch.tags !== undefined) update.tags = patch.tags
  if (patch.encryptedMeta !== undefined) update.encryptedMeta = patch.encryptedMeta
  if (patch.version !== undefined) update.version = patch.version
  if (patch.markdownBytes !== undefined) update.markdownBytes = patch.markdownBytes
  return update
}

/**
 * The note body document: what an editor reads and writes.
 *
 * `maxChars` exists because a canvas that gets sliced is not a short canvas, it
 * is an unparseable one: the caller passes the canvas limit and refuses the
 * write instead of truncating JSON.
 */
export function bodyDocument(
  markdown: string,
  version = 0,
  maxChars = MAX_MARKDOWN_BYTES
): Record<string, unknown> {
  const text = markdown.slice(0, maxChars)
  return { markdown: text, bytes: text.length, version, updatedAt: serverTimestamp() }
}

export interface NewNoteInput {
  title: string
  markdown: string
  tags: string[]
  folder: Folder | null
  order?: number
  /** `canvas` notes store a JSON Canvas document in `markdown`. */
  kind?: NoteKind
}

/**
 * Document data for a note created with its content already in place.
 *
 * The import path used to create an empty note and then send a second write for
 * its markdown: two round trips per note, 1.000 of them for a 500-note vault.
 * The create rule accepts everything in one document (it only asks that
 * `createdAt` and `updatedAt` be the same server timestamp), so one write is
 * enough.
 */
export function buildNoteDocument(
  uid: string,
  input: NewNoteInput,
  now: ReturnType<typeof serverTimestamp>
): Record<string, unknown> {
  const acl: Acl = input.folder
    ? { memberIds: input.folder.memberIds, roles: input.folder.roles, access: input.folder.access }
    : { memberIds: [uid], roles: { [uid]: 'owner' }, access: 'restricted' }

  return {
    ownerId: uid,
    folderId: input.folder ? input.folder.id : null,
    aclSource: input.folder ? 'folder' : 'own',
    ...acl,
    // No invented title: an imported note keeps the name its file gave it, and an
    // empty one is a nameless note, not a note called "Untitled".
    title: input.title.slice(0, MAX_TITLE_LENGTH),
    ...(input.kind === 'canvas' ? { kind: 'canvas' as const } : {}),
    markdownBytes: Math.min(input.markdown.length, MAX_MARKDOWN_BYTES),
    tags: input.tags,
    order: input.order ?? 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  }
}

const IMPORT_CHUNK = 50

/**
 * Creates many notes with one write each, committed in chunks.
 *
 * Chunks keep the batch under Firestore's 500-operation limit and give failures
 * a useful granularity: a failing chunk is retried note by note, so one bad note
 * does not lose the other 49.
 */
export async function importNotes(
  uid: string,
  notes: NewNoteInput[],
  {
    onProgress,
    umk,
  }: { onProgress?: (written: number) => void; umk?: CryptoKey | null } = {}
): Promise<{ created: string[]; failed: number }> {
  if (isLocalMode()) return importLocalNotes(uid, notes)
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const database = db
  const created: string[] = []
  let failed = 0
  const folderKeys = new Map<string, CryptoKey>()

  const prepareWrite = async (
    refId: string,
    input: NewNoteInput
  ): Promise<{ noteDoc: Record<string, unknown>; bodyDoc: Record<string, unknown> }> => {
    if (isEncryptedFolder(input.folder) && input.folder?.encryptedKey) {
      if (!umk) throw new Error('encryption key is required to import into an encrypted folder')
      let fk = folderKeys.get(input.folder.id)
      if (!fk) {
        fk = await openFolderKey(umk, input.folder.id, input.folder.encryptedKey)
        folderKeys.set(input.folder.id, fk)
      }
      const { ck, encryptedKey } = await createNoteKey(
        fk,
        input.folder.id,
        refId,
        input.folder.epoch
      )
      const encryptedMeta = await sealNoteMeta(ck, refId, {
        title: input.title.slice(0, MAX_TITLE_LENGTH),
        tags: input.tags,
      })
      const sealedBody = await sealNoteBody(ck, refId, input.markdown)
      const now = serverTimestamp()
      return {
        noteDoc: {
          ownerId: uid,
          folderId: input.folder.id,
          aclSource: 'folder',
          memberIds: input.folder.memberIds,
          roles: input.folder.roles,
          access: input.folder.access,
          title: '',
          ...(input.kind === 'canvas' ? { kind: 'canvas' as const } : {}),
          markdownBytes: sealedBody.length,
          tags: [],
          order: input.order ?? 0,
          version: 1,
          encryption: { v: 1 },
          encryptedKey,
          encryptedMeta,
          keyEpoch: input.folder.epoch ?? 1,
          createdAt: now,
          updatedAt: now,
        },
        bodyDoc: {
          markdown: sealedBody,
          bytes: sealedBody.length,
          version: 1,
          updatedAt: serverTimestamp(),
        },
      }
    }
    return {
      noteDoc: buildNoteDocument(uid, input, serverTimestamp()),
      bodyDoc: bodyDocument(
        input.markdown,
        1,
        input.kind === 'canvas' ? MAX_CANVAS_CHARS : MAX_MARKDOWN_BYTES
      ),
    }
  }

  const commitNotes = async (items: Array<{ id: string; input: NewNoteInput }>) => {
    const prepared = await Promise.all(
      items.map(async ({ id, input }) => ({ id, ...(await prepareWrite(id, input)) }))
    )
    const write = (target: WriteBatch | Transaction) => {
      for (const { id, noteDoc, bodyDoc } of prepared) {
        const ref = doc(database, 'notes', id)
        // The two `set` signatures match but do not unify as a union.
        const set = target.set.bind(target) as WriteBatch['set']
        set(ref, noteDoc)
        set(doc(ref, 'body', 'main'), bodyDoc)
      }
    }
    const keys = new Map<string, CryptoKey>()
    for (const { input } of items) {
      const fk = input.folder && folderKeys.get(input.folder.id)
      if (input.folder && fk) keys.set(input.folder.id, fk)
    }
    if (keys.size > 0) return commitUnderFolderKeys(database, keys, write)
    const batch = writeBatch(database)
    write(batch)
    await batch.commit()
  }

  for (let start = 0; start < notes.length; start += IMPORT_CHUNK) {
    const items = notes
      .slice(start, start + IMPORT_CHUNK)
      .map((input) => ({ id: doc(collection(database, 'notes')).id, input }))

    try {
      await commitNotes(items)
      created.push(...items.map((item) => item.id))
    } catch {
      // One bad note fails the whole batch: retry them one at a time to keep the
      // rest of the chunk.
      for (const item of items) {
        try {
          await commitNotes([item])
          created.push(item.id)
        } catch {
          failed++
        }
      }
    }
    onProgress?.(created.length + failed)
  }

  return { created, failed }
}

/**
 * Saves a note: the body goes to `notes/{id}/body/main`, the rest stays on the
 * note document, and both land in one commit (one round trip, no half-saved
 * note).
 */
export async function saveNoteContent(
  noteId: string,
  patch: {
    title?: string
    markdown?: string
    tags?: string[]
    version?: number
    /** Canvas notes pass the larger body limit; markdown keeps 250.000 chars. */
    maxChars?: number
  }
): Promise<void> {
  if (isLocalMode()) return saveLocalNoteContent(noteId, patch)
  // El texto va por el proxy, que cobra la escritura en la misma transacción.
  // Sin proxy configurado se mantiene la escritura directa (desarrollo).
  const markdown = patch.markdown
  if (proxyEnabled && markdown !== undefined) {
    // One save is one operation: the id is generated here, before the only
    // attempt, so a caller that retries can reuse it instead of paying twice.
    await postBody(noteId, { ...patch, markdown }, newOpId())
    return
  }
  if (!db) return
  const database = db
  const batch = writeBatch(database)
  const metadata: Record<string, unknown> = {
    ...buildNoteUpdate({
      title: patch.title,
      tags: patch.tags,
      version: patch.version,
      markdownBytes: patch.markdown?.length,
    }),
    updatedAt: serverTimestamp(),
  }
  if (patch.markdown !== undefined) {
    batch.set(
      bodyRef(noteId),
      bodyDocument(patch.markdown, patch.version ?? 0, patch.maxChars ?? MAX_MARKDOWN_BYTES),
      { merge: true }
    )
    // Notes written before the split carried the text inline: once it is in the
    // body document, drop it from here (the list stops downloading it).
    metadata.markdown = deleteField()
  }
  batch.update(doc(database, 'notes', noteId), metadata)
  await batch.commit()
}

export interface RekeyEncryptedNoteParams {
  note: Note
  /** Current note key used to decrypt existing metadata, body, manifest snapshot, and updates. */
  oldCk: CryptoKey
  /** Target wrapper key: destination folder's FK, or owner's UMK when at root. */
  wrapperKey: CryptoKey
  /** `folderKeyId(targetFolderId, targetEpoch)` or `'umk'`. */
  wrapperKeyId: string
  /** Folder key epoch active for the new CK (defaults to target folder's epoch or 1). */
  keyEpoch?: number
  /** Pass `null` to move to root, a `Folder` to move into it, or omit to stay in place. */
  target?: Folder | null
  /** Optional content overrides when re-keying during a save. */
  patch?: {
    title?: string
    markdown?: string
    tags?: string[]
    version?: number
    currentMeta?: { title: string; tags: string[] }
  }
}

export interface RekeyEncryptedNoteResult {
  ck: CryptoKey
  noteEpoch: number
  keyEpoch: number
  encryptedKey: string
  encryptedMeta: string
}

/**
 * Replace an encrypted note's CK with a fresh key and re-encrypt all of its
 * ciphertext together: metadata, body, Yjs manifest snapshot, and any folded
 * Yjs update blocks.
 *
 * Only the exact update docs read and merged into the new snapshot are deleted,
 * so edits written concurrently by another open client under the old CK survive
 * in `updates/` and remain readable to any client holding a `NoteKeyring`.
 */
export async function rekeyEncryptedNote(
  params: RekeyEncryptedNoteParams
): Promise<RekeyEncryptedNoteResult> {
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const database = db
  const { note, oldCk, wrapperKey, wrapperKeyId, target, patch } = params
  if (target !== undefined && target !== null && !isEncryptedFolder(target)) {
    throw new Error('an encrypted note cannot be moved into an unencrypted folder')
  }

  const currentNoteEpoch = note.encryptedMeta ? noteEpochFromEnvelope(note.encryptedMeta) : 1
  const nextNoteEpoch = currentNoteEpoch + 1
  const nextKeyEpoch =
    params.keyEpoch ?? (target !== undefined ? (target ? (target.epoch ?? 1) : 1) : 1)

  const ckRaw = randomKey()
  let ck: CryptoKey
  let encryptedKey: string
  try {
    ck = await aesKey(ckRaw)
    const wrapped = await seal(wrapperKey, ckRaw, {
      keyId: wrapperKeyId,
      slot: `wrap/ck/${note.id}`,
      noteVersion: 0,
    })
    encryptedKey = toB64(wrapped)
  } finally {
    ckRaw.fill(0)
  }

  // Decrypt current meta unless fully supplied.
  let baseMeta = patch?.currentMeta ?? { title: '', tags: [] as string[] }
  if (!patch?.currentMeta && note.encryptedMeta) {
    baseMeta = await openNoteMeta(oldCk, note.id, note.encryptedMeta)
  }
  const meta = {
    title: patch?.title ?? baseMeta.title,
    tags: patch?.tags ?? baseMeta.tags,
  }
  const encryptedMeta = await sealNoteMeta(ck, note.id, meta, nextNoteEpoch)

  // Decrypt current body unless replaced by patch.
  let bodyMarkdown = patch?.markdown
  if (bodyMarkdown === undefined) {
    const bodySnap = await getDoc(doc(database, 'notes', note.id, 'body', 'main'))
    const raw = bodySnap.data()?.markdown
    bodyMarkdown = typeof raw === 'string' && raw.length > 0 ? await openNoteBody(oldCk, note.id, raw) : ''
  }
  const sealedBody = await sealNoteBody(ck, note.id, bodyMarkdown, nextNoteEpoch)

  // Merge and re-encrypt Yjs collaboration state (manifest snapshot + updates).
  const manifestRef = doc(database, 'notes', note.id, 'collab', 'manifest')
  const updatesCol = collection(database, 'notes', note.id, 'updates')
  const [manifestSnap, updatesSnap] = await Promise.all([
    getDoc(manifestRef),
    getDocs(updatesCol),
  ])

  const hasManifest = manifestSnap.exists()
  const updateDocs = [...updatesSnap.docs].sort((a, b) => {
    const ja = typeof a.data().jid === 'number' ? a.data().jid : 0
    const jb = typeof b.data().jid === 'number' ? b.data().jid : 0
    return ja - jb
  })

  let manifestPayload: Record<string, unknown> | null = null
  const foldedUpdateRefs: DocumentReference[] = []

  if (hasManifest || updateDocs.length > 0) {
    const ydoc = new Y.Doc()
    let maxJid = 0

    if (hasManifest) {
      const data = manifestSnap.data()
      if (typeof data.jid === 'number' && data.jid > maxJid) maxJid = data.jid
      if (typeof data.snapshot === 'string' && data.snapshot.length > 0) {
        const { plaintext } = await open(oldCk, fromB64(data.snapshot), {
          slot: `${note.id}/snapshot`,
          noteVersion: 0,
        })
        Y.applyUpdate(ydoc, plaintext)
      }
    }

    for (const uDoc of updateDocs) {
      const data = uDoc.data()
      if (typeof data.data !== 'string' || data.data.length === 0) continue
      try {
        const { plaintext } = await open(oldCk, fromB64(data.data), {
          slot: `${note.id}/update`,
          noteVersion: 0,
        })
        Y.applyUpdate(ydoc, plaintext)
        if (typeof data.jid === 'number' && data.jid > maxJid) maxJid = data.jid
        foldedUpdateRefs.push(uDoc.ref)
      } catch {
        // Leave unreadable/concurrently re-keyed update docs untouched so nothing is lost.
      }
    }

    const rawSnapshot = Y.encodeStateAsUpdate(ydoc)
    const sealedSnapshot = await seal(ck, rawSnapshot, {
      keyId: noteKeyId(note.id, nextNoteEpoch),
      slot: `${note.id}/snapshot`,
      noteVersion: 0,
      gzip: rawSnapshot.byteLength > 1024,
    })
    manifestPayload = {
      epoch: 1,
      snapshot: toB64(sealedSnapshot),
      stateVector: '',
      jid: maxJid,
      bytes: sealedSnapshot.byteLength,
      clientId: ydoc.clientID,
      updatedAt: serverTimestamp(),
    }
    ydoc.destroy()
  }

  const nextVersion = patch?.version ?? (note.version ?? 0) + 1
  const notePatch: Record<string, unknown> = {
    encryptedKey,
    encryptedMeta,
    keyEpoch: nextKeyEpoch,
    markdownBytes: sealedBody.length,
    version: nextVersion,
    updatedAt: serverTimestamp(),
  }
  if (target !== undefined) {
    const acl: Acl = target
      ? { memberIds: target.memberIds, roles: target.roles, access: target.access }
      : { memberIds: [note.ownerId], roles: { [note.ownerId]: 'owner' }, access: 'restricted' }
    notePatch.folderId = target ? target.id : null
    notePatch.aclSource = target ? 'folder' : 'own'
    notePatch.memberIds = acl.memberIds
    notePatch.roles = acl.roles
    notePatch.access = acl.access
  }

  // Commit note, body, manifest, and the first chunk of folded update deletes atomically.
  const firstDeleteLimit = 400 - (manifestPayload ? 3 : 2)
  const firstDeletes = foldedUpdateRefs.slice(0, firstDeleteLimit)
  const remainingDeletes = foldedUpdateRefs.slice(firstDeleteLimit)

  const batch = writeBatch(database)
  batch.update(doc(database, 'notes', note.id), notePatch)
  batch.set(
    doc(database, 'notes', note.id, 'body', 'main'),
    {
      markdown: sealedBody,
      bytes: sealedBody.length,
      version: nextVersion,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  )
  if (manifestPayload) {
    batch.set(manifestRef, manifestPayload)
  }
  for (const ref of firstDeletes) {
    batch.delete(ref)
  }
  await batch.commit()

  // Delete any overflow folded update docs in chunks.
  for (let i = 0; i < remainingDeletes.length; i += 400) {
    const extra = writeBatch(database)
    remainingDeletes.slice(i, i + 400).forEach((ref) => extra.delete(ref))
    await extra.commit()
  }

  return {
    ck,
    noteEpoch: nextNoteEpoch,
    keyEpoch: nextKeyEpoch,
    encryptedKey,
    encryptedMeta,
  }
}

/**
 * Convenience wrapper for moving an encrypted note to another encrypted folder
 * or to the root, minting a fresh CK and re-encrypting all content and collab data.
 */
export async function moveEncryptedNote(params: {
  note: Note
  oldCk: CryptoKey
  target: Folder | null
  wrapperKey: CryptoKey
}): Promise<RekeyEncryptedNoteResult> {
  const { note, oldCk, target, wrapperKey } = params
  if (target && !isEncryptedFolder(target)) {
    throw new Error('an encrypted note cannot be moved into an unencrypted folder')
  }
  const wrapperKeyId = target ? folderKeyId(target.id, target.epoch ?? 1) : 'umk'
  return rekeyEncryptedNote({
    note,
    oldCk,
    wrapperKey,
    wrapperKeyId,
    keyEpoch: target ? (target.epoch ?? 1) : 1,
    target,
  })
}

/**
 * Move a note into a folder (inheriting its ACL) or back to the root, where it
 * becomes private to its owner again.
 *
 * An encrypted note's key is wrapped with its folder's key, so changing folder
 * without `rekey` (a fresh note key and re-encrypted body) would leave a note
 * nobody can open: that move is refused.
 */
export async function moveNoteTo(
  note: Note,
  target: Folder | null,
  rekey?: { encryptedKey: string; encryptedMeta: string; encryptedBody?: string }
): Promise<void> {
  if (isLocalMode()) return moveLocalNoteTo(note, target)
  if (!db) return
  if (isEncryptedNote(note) && !rekey && (target?.id ?? null) !== note.folderId) {
    throw new Error('an encrypted note cannot change folder without a new key')
  }
  const acl: Acl = target
    ? { memberIds: target.memberIds, roles: target.roles, access: target.access }
    : { memberIds: [note.ownerId], roles: { [note.ownerId]: 'owner' }, access: 'restricted' }

  const patch: Record<string, unknown> = {
    folderId: target ? target.id : null,
    aclSource: target ? 'folder' : 'own',
    ...acl,
    updatedAt: serverTimestamp(),
  }
  if (rekey) {
    patch.encryptedKey = rekey.encryptedKey
    patch.encryptedMeta = rekey.encryptedMeta
  }

  if (rekey?.encryptedBody !== undefined) {
    const batch = writeBatch(db)
    batch.update(doc(db, 'notes', note.id), patch)
    batch.set(doc(db, 'notes', note.id, 'body', 'main'), {
      markdown: rekey.encryptedBody,
      bytes: rekey.encryptedBody.length,
      version: (note.version ?? 0) + 1,
      updatedAt: serverTimestamp(),
    })
    await batch.commit()
    return
  }

  await updateDoc(doc(db, 'notes', note.id), patch)
}

export const TRASH_RETENTION_DAYS = 30
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000

/** True when the note is soft-deleted and lives in Trash. */
export function isTrashed(note: Pick<Note, 'deletedAt'>): boolean {
  return Boolean(note.deletedAt?.seconds)
}

/** True when a trashed note has exceeded the 30-day retention window. */
export function isExpiredTrash(note: Pick<Note, 'deletedAt'>, nowMs = Date.now()): boolean {
  const seconds = note.deletedAt?.seconds
  if (!seconds) return false
  return nowMs - seconds * 1000 >= TRASH_RETENTION_MS
}

/** Whole days remaining before a trashed note is auto-purged (0 if expired). */
export function daysUntilPurge(note: Pick<Note, 'deletedAt'>, nowMs = Date.now()): number {
  const seconds = note.deletedAt?.seconds
  if (!seconds) return TRASH_RETENTION_DAYS
  const remainingMs = seconds * 1000 + TRASH_RETENTION_MS - nowMs
  return Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)))
}

/** Soft-delete a note by moving it to Trash (retains body and storageBytes until purged). */
export async function trashNote(noteId: string): Promise<void> {
  if (isLocalMode()) return trashLocalNote(noteId)
  if (!db) return
  await updateDoc(doc(db, 'notes', noteId), {
    deletedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  })
}

/** Restore a soft-deleted note from Trash back to the workspace. */
export async function restoreNote(noteId: string): Promise<void> {
  if (isLocalMode()) return restoreLocalNote(noteId)
  if (!db) return
  await updateDoc(doc(db, 'notes', noteId), {
    deletedAt: deleteField(),
    updatedAt: serverTimestamp(),
  })
}

/**
 * Deletes one expired note. The proxy re-checks the 30 days in its transaction,
 * so a wrong device clock or a restore made meanwhile does not lose the note.
 */
async function purgeNote(noteId: string): Promise<void> {
  if (proxyEnabled && !isLocalMode()) await purgeRemoteNote(noteId)
  else await deleteNote(noteId)
}

/**
 * Permanently purges notes that have been in Trash longer than 30 days. The
 * scheduled job (`server/src/purge.mjs`) does this for every account; an open
 * session is the fallback, and the only purge for a local workspace.
 */
export async function purgeExpiredTrash(
  notes: Note[],
  remove: (noteId: string) => Promise<void> = purgeNote,
  nowMs = Date.now()
): Promise<string[]> {
  const expired = notes.filter((note) => isExpiredTrash(note, nowMs))
  const purged: string[] = []
  for (const note of expired) {
    try {
      await remove(note.id)
      purged.push(note.id)
    } catch {
      // Leave it in Trash for the next pass (offline, no permission, or not expired for the server).
    }
  }
  return purged
}

export async function deleteNote(noteId: string): Promise<void> {
  if (isLocalMode()) return deleteLocalNote(noteId)
  // El proxy es el que lleva el stock de storage: borrar el documento directo
  // dejaba `allowance/{uid}.storageBytes` cobrado para siempre, y una cuenta en
  // `storage-over` no tenía forma de bajar por más notas que borrara.
  if (proxyEnabled) {
    await deleteRemoteNote(noteId)
    return
  }
  if (!db) return
  const database = db
  // The note goes first: it is what grants access to the body. If the second
  // delete fails, what is left is an unreachable orphan, not a resurrected note
  // with an empty body — which is what deleting the body first would produce.
  await deleteDoc(doc(database, 'notes', noteId))
  await deleteDoc(doc(database, 'notes', noteId, 'body', 'main')).catch(() => undefined)
}

// ---------- folders ----------

export function cleanFolderName(name: string): string {
  return name.trim().slice(0, MAX_FOLDER_NAME) || t('app.folderName')
}

/**
 * Client-side id for a folder that does not exist yet, like `reserveNoteId`:
 * the row shows up in the first frame and the document catches up.
 */
export function reserveFolderId(): string | null {
  if (isLocalMode()) return reserveLocalFolderId()
  if (!db) return null
  return doc(collection(db, 'folders')).id
}

/** Exactly what `createFolder` writes, without the round trip. */
export function optimisticFolder(
  uid: string,
  id: string,
  name: string,
  parentId: string | null,
  options: { sort?: SortMode; order?: number } = {}
): Folder {
  return {
    id,
    ownerId: uid,
    name: cleanFolderName(name),
    parentId,
    sort: options.sort ?? DEFAULT_SORT,
    order: options.order ?? 0,
    tags: [],
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
  }
}

export async function createFolder(
  uid: string,
  name: string,
  parentId: string | null = null,
  tags: string[] = [],
  options: { sort?: SortMode; order?: number } = {},
  id?: string
): Promise<Folder> {
  if (isLocalMode()) return createLocalFolder(uid, name, parentId, tags, options, id)
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const ref = id ? doc(db, 'folders', id) : doc(collection(db, 'folders'))
  const now = serverTimestamp()
  const clean = cleanFolderName(name)
  await setDoc(ref, {
    ownerId: uid,
    name: clean,
    parentId,
    // A folder created inside another one inherits its ordering.
    sort: options.sort ?? DEFAULT_SORT,
    order: options.order ?? 0,
    tags,
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
    createdAt: now,
    updatedAt: now,
  })
  return {
    id: ref.id,
    ownerId: uid,
    name: clean,
    parentId,
    sort: options.sort ?? DEFAULT_SORT,
    order: options.order ?? 0,
    tags,
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
  }
}

export async function setFolderSort(folderId: string, sort: SortMode): Promise<void> {
  if (isLocalMode()) return setLocalFolderSort(folderId, sort)
  if (!db) return
  await updateDoc(doc(db, 'folders', folderId), { sort, updatedAt: serverTimestamp() })
}

export interface UserSettings {
  rootSort: SortMode
}

export function subscribeUserSettings(
  uid: string,
  onChange: (settings: UserSettings) => void
): () => void {
  if (isLocalMode()) return subscribeLocalSettings(onChange)
  if (!db) return () => undefined
  return onSnapshot(
    doc(db, 'settings', uid),
    (snap) => {
      const sort = snap.data()?.rootSort
      onChange({ rootSort: (sort as SortMode) ?? DEFAULT_SORT })
    },
    () => onChange({ rootSort: DEFAULT_SORT })
  )
}

export async function setRootSort(uid: string, rootSort: SortMode): Promise<void> {
  if (isLocalMode()) return setLocalRootSort(rootSort)
  if (!db) return
  await setDoc(
    doc(db, 'settings', uid),
    { rootSort, updatedAt: serverTimestamp() },
    { merge: true }
  )
}

/** How many writes fit in one commit (Firestore rejects more than 500). */
const BATCH_LIMIT = 400

/**
 * Persists the order changes of a manual move.
 *
 * Chunked: a renumber writes every sibling, and a folder with more than 500 of
 * them used to throw (`maximum 500 writes allowed per request`).
 */
export async function applyOrder(
  collection: 'folders' | 'notes',
  pairs: Array<{ id: string; order: number }>
): Promise<void> {
  if (isLocalMode()) return applyLocalOrder(collection, pairs)
  if (!db) return
  const database = db
  for (let start = 0; start < pairs.length; start += BATCH_LIMIT) {
    const batch = writeBatch(database)
    pairs.slice(start, start + BATCH_LIMIT).forEach(({ id, order }) => {
      batch.update(doc(database, collection, id), { order, updatedAt: serverTimestamp() })
    })
    await batch.commit()
  }
}

export async function moveFolder(folderId: string, parentId: string | null): Promise<void> {
  if (isLocalMode()) return moveLocalFolder(folderId, parentId)
  if (!db) return
  await updateDoc(doc(db, 'folders', folderId), { parentId, updatedAt: serverTimestamp() })
}

export async function updateFolderTags(folderId: string, tags: string[]): Promise<void> {
  if (isLocalMode()) return updateLocalFolderTags(folderId, tags)
  if (!db) return
  await updateDoc(doc(db, 'folders', folderId), { tags, updatedAt: serverTimestamp() })
}

export async function createEncryptedFolder(
  uid: string,
  name: string,
  umk: CryptoKey,
  parentId: string | null = null,
  tags: string[] = [],
  options: { sort?: SortMode; order?: number } = {},
  id?: string
): Promise<Folder> {
  if (!db) throw new Error(t('error.firebaseNotConfigured'))
  const ref = id ? doc(db, 'folders', id) : doc(collection(db, 'folders'))
  const now = serverTimestamp()
  const clean = cleanFolderName(name)
  const { fk, encryptedKey } = await createFolderKey(umk, ref.id)
  const encryptedName = await sealFolderName(fk, ref.id, clean)
  await setDoc(ref, {
    ownerId: uid,
    name: '',
    encryption: { v: 1 },
    encryptedKey,
    encryptedName,
    parentId,
    sort: options.sort ?? DEFAULT_SORT,
    order: options.order ?? 0,
    tags,
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
    encryptedAt: now,
    createdAt: now,
    updatedAt: now,
  })
  return {
    id: ref.id,
    ownerId: uid,
    name: clean,
    encryption: { v: 1 },
    encryptedKey,
    encryptedName,
    parentId,
    sort: options.sort ?? DEFAULT_SORT,
    order: options.order ?? 0,
    tags,
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
  }
}

export async function renameEncryptedFolder(
  folder: Pick<Folder, 'id' | 'epoch'>,
  name: string,
  fk: CryptoKey
): Promise<void> {
  if (!db) return
  const ref = doc(db, 'folders', folder.id)
  const encryptedName = await sealFolderName(fk, folder.id, cleanFolderName(name), folder.epoch)
  await commitUnderFolderKeys(db, new Map([[folder.id, fk]]), (tx) => {
    tx.update(ref, { name: '', encryptedName })
  })
}

export async function renameFolder(folderId: string, name: string): Promise<void> {
  if (isLocalMode()) return renameLocalFolder(folderId, name)
  if (!db) return
  await updateDoc(doc(db, 'folders', folderId), {
    name: name.trim().slice(0, MAX_FOLDER_NAME) || t('app.folderName'),
    updatedAt: serverTimestamp(),
  })
}

export async function setFolderAccess(folderId: string, access: Access): Promise<void> {
  if (!db) return
  await updateDoc(doc(db, 'folders', folderId), { access, updatedAt: serverTimestamp() })
}

/**
 * The patch that sends a note back to the root list when its folder goes away.
 *
 * The author keeps the note, not the person deleting the folder: the note may
 * have been written by an agent or by a co-editor invited into it, and the rules
 * only accept the move when nobody's ownership is rewritten.
 */
export function rootPatch(data: Record<string, unknown>): Record<string, unknown> {
  const ownerId = data.ownerId as string
  return {
    folderId: null,
    aclSource: 'own',
    memberIds: [ownerId],
    roles: { [ownerId]: 'owner' },
    access: 'restricted',
  }
}

/**
 * Applies every write, and refuses to let one document sink the rest.
 *
 * A batch is atomic, so a single document the caller may not touch used to take
 * every other write with it: one note written by somebody else left the whole
 * folder undeletable, forever, with "Missing or insufficient permissions" as the
 * only symptom. On refusal the writes are retried one at a time, and the ones
 * still refused are returned so the caller can decide what that means.
 */
export async function settleWrites<T>(
  ops: T[],
  commitBatch: (ops: T[]) => Promise<void>,
  writeOne: (op: T) => Promise<void>
): Promise<T[]> {
  if (ops.length === 0) return []
  try {
    await commitBatch(ops)
    return []
  } catch {
    const refused: T[] = []
    for (const op of ops) {
      try {
        await writeOne(op)
      } catch {
        refused.push(op)
      }
    }
    return refused
  }
}

/**
 * A workspace-wide list the rules will let through.
 *
 * Rules prove `uid() in memberIds` from an `array-contains` filter and from
 * nothing else: a query without it is denied even when every document it would
 * return lists the caller (`tests/firestore.rules.test.ts` pins that). So the
 * constraint is always there and the folder filter is applied in memory — the
 * same shape the agent CLI uses. Adding `folderId ==` to the query would need a
 * composite index for one destructive action that already reads the workspace.
 */
function myDocs(database: Firestore, kind: 'notes' | 'folders', uid: string) {
  return query(collection(database, kind), where('memberIds', 'array-contains', uid))
}

/** Remove the folder, moving its notes back to the root first. */
export async function deleteFolder(
  folderId: string,
  opts?: { umk?: CryptoKey | null }
): Promise<void> {
  if (isLocalMode()) return deleteLocalFolder(folderId)
  if (!db) return
  const database = db
  const uid = auth?.currentUser?.uid
  if (!uid) return
  type Write = { ref: DocumentReference; patch: Record<string, unknown> }
  const commit = (writes: Write[]) => {
    const batch = writeBatch(database)
    writes.forEach(({ ref, patch }) => batch.update(ref, patch))
    return batch.commit()
  }
  const one = ({ ref, patch }: Write) => updateDoc(ref, patch)

  const folderSnap = await getDoc(doc(database, 'folders', folderId))
  const folderData = folderSnap.data()
  const isEncrypted =
    folderData?.encryption &&
    typeof folderData.encryption === 'object' &&
    (folderData.encryption as { v?: unknown }).v === 1

  const notesSnap = await getDocs(myDocs(database, 'notes', uid))
  const folderNoteDocs = notesSnap.docs.filter((docSnap) => docSnap.data().folderId === folderId)

  if (isEncrypted) {
    const umk = opts?.umk
    if (!umk || typeof folderData?.encryptedKey !== 'string') {
      throw new Error('encryption key is required to delete an encrypted folder')
    }
    const encryptedNotes = folderNoteDocs.filter((d) => {
      const enc = d.data().encryption
      return enc && typeof enc === 'object' && (enc as { v?: unknown }).v === 1
    })
    // Encrypted notes authored by someone else cannot be re-wrapped under their
    // UMK (we do not hold it). Detaching them would destroy their only key path,
    // so refuse to delete the folder and keep every note readable.
    if (encryptedNotes.some((d) => d.data().ownerId !== uid)) {
      throw new Error(t('error.folderNotEmpty'))
    }
    const fk = await openFolderKey(umk, folderId, folderData.encryptedKey)
    for (const docSnap of encryptedNotes) {
      const note = toNote(docSnap.id, docSnap.data())
      if (!note.encryptedKey) continue
      const oldCk = await openNoteKey(fk, note.id, note.encryptedKey)
      await rekeyEncryptedNote({
        note,
        oldCk,
        wrapperKey: umk,
        wrapperKeyId: 'umk',
        keyEpoch: 1,
        target: null,
      })
    }
    const plainNotes = folderNoteDocs.filter((d) => {
      const enc = d.data().encryption
      return !(enc && typeof enc === 'object' && (enc as { v?: unknown }).v === 1)
    })
    const strandedPlain = await settleWrites(
      plainNotes.map(
        (docSnap): Write => ({
          ref: docSnap.ref,
          patch: { ...rootPatch(docSnap.data()), updatedAt: serverTimestamp() },
        })
      ),
      commit,
      one
    )
    if (strandedPlain.length > 0) throw new Error(t('error.folderNotEmpty'))
  } else {
    const stranded = await settleWrites(
      folderNoteDocs.map(
        (docSnap): Write => ({
          ref: docSnap.ref,
          patch: { ...rootPatch(docSnap.data()), updatedAt: serverTimestamp() },
        })
      ),
      commit,
      one
    )
    // A note left behind would point at a folder that no longer exists, and the
    // rules fail closed on exactly that: nobody, not even its author, could read it
    // again. Better to keep the folder and say so.
    if (stranded.length > 0) throw new Error(t('error.folderNotEmpty'))
  }

  // Nested folders are re-attached to the deleted folder's parent. One we may
  // not touch keeps pointing at the deleted folder instead, and the tree already
  // renders orphans at the root: nothing is lost and nobody's folder moves
  // without permission.
  const childSnap = await getDocs(myDocs(database, 'folders', uid))
  const children = childSnap.docs.filter((child) => child.data().parentId === folderId)
  if (children.length > 0) {
    const parentId = folderData?.parentId ?? null
    await settleWrites(
      children.map(
        (child): Write => ({
          ref: child.ref,
          patch: { parentId, updatedAt: serverTimestamp() },
        })
      ),
      commit,
      one
    )
  }

  await deleteDoc(doc(database, 'folders', folderId))
}

// ---------- sharing ----------

function withMember(acl: Acl, uid: string, role: Role): Acl {
  const memberIds = Array.from(new Set([...acl.memberIds, uid]))
  return { ...acl, memberIds, roles: { ...acl.roles, [uid]: role } }
}

function withoutMember(acl: Acl, uid: string, ownerId: string): Acl {
  if (uid === ownerId) return acl
  const roles = { ...acl.roles }
  delete roles[uid]
  return { ...acl, memberIds: acl.memberIds.filter((m) => m !== uid), roles }
}

export async function updateNoteSharing(
  note: Note,
  change: { access?: Access; addMember?: { uid: string; role: Role }; removeMember?: string; setRole?: { uid: string; role: Role } }
): Promise<void> {
  // A visitor's workspace has no one to share with: the ACL stays local.
  if (isLocalMode()) return
  if (!db) return
  if (note.aclSource === 'folder') {
    throw new Error(t('error.folderInheritedAcl'))
  }

  let next: Acl = { memberIds: note.memberIds, roles: note.roles, access: note.access }
  if (change.access) next = { ...next, access: change.access }
  if (change.addMember) next = withMember(next, change.addMember.uid, change.addMember.role)
  if (change.setRole) next = withMember(next, change.setRole.uid, change.setRole.role)
  if (change.removeMember) next = withoutMember(next, change.removeMember, note.ownerId)

  await updateDoc(doc(db, 'notes', note.id), { ...next, updatedAt: serverTimestamp() })
}

export async function updateFolderSharing(
  folder: Folder,
  change: { access?: Access; addMember?: { uid: string; role: Role }; removeMember?: string; setRole?: { uid: string; role: Role } }
): Promise<void> {
  // A visitor's workspace has no one to share with: the ACL stays local.
  if (isLocalMode()) return
  if (!db) return

  let next: Acl = { memberIds: folder.memberIds, roles: folder.roles, access: folder.access }
  if (change.access) next = { ...next, access: change.access }
  if (change.addMember) next = withMember(next, change.addMember.uid, change.addMember.role)
  if (change.setRole) next = withMember(next, change.setRole.uid, change.setRole.role)
  if (change.removeMember) next = withoutMember(next, change.removeMember, folder.ownerId)

  await updateDoc(doc(db, 'folders', folder.id), { ...next, updatedAt: serverTimestamp() })

  // Security already follows the folder document (rules resolve inherited ACLs
  // live). This only refreshes the copies used by the sidebar query.
  await propagateFolderAcl(folder.id, next)
}

/** Store a per-epoch encrypted folder key grant in `folders/{folderId}/keyGrants/{epoch}_{memberId}`. */
export async function writeFolderKeyGrant(
  folderId: string,
  grant: { memberId: string; epoch: number; epk: string; ck: string }
): Promise<void> {
  if (!db) return
  const grantId = `${grant.epoch}_${grant.memberId}`
  await setDoc(doc(db, 'folders', folderId, 'keyGrants', grantId), {
    memberId: grant.memberId,
    epoch: grant.epoch,
    epk: grant.epk,
    ck: grant.ck,
    createdAt: serverTimestamp(),
  })
}

/** Load all per-epoch key grants issued to `memberId` for an encrypted folder. */
export async function loadMyFolderKeyGrants(
  folderId: string,
  memberId: string
): Promise<Array<{ memberId: string; epoch: number; epk: string; ck: string }>> {
  if (!db) return []
  const q = query(
    collection(db, 'folders', folderId, 'keyGrants'),
    where('memberId', '==', memberId)
  )
  const snap = await getDocs(q)
  return snap.docs.map((d) => {
    const data = d.data()
    return {
      memberId: data.memberId as string,
      epoch: data.epoch as number,
      epk: data.epk as string,
      ck: data.ck as string,
    }
  })
}

/**
 * Grant an encrypted folder's key to a new member, persist the grant and ACL,
 * and pin the recipient's public key only after both writes succeed.
 */
export async function grantEncryptedFolderMember(params: {
  folder: Folder
  umk: CryptoKey
  memberId: string
  role: Role
  recipientPublicKey: string
  allowChangedKey?: boolean
  pinStore?: PinStore
}): Promise<void> {
  const {
    folder,
    umk,
    memberId,
    role,
    recipientPublicKey,
    allowChangedKey,
    pinStore = defaultPinStore,
  } = params
  if (!folder.encryptedKey) {
    throw new Error('encrypted folder is missing encryptedKey')
  }
  const epoch = folder.epoch ?? 1
  const fkRaw = await openRawFolderKey(umk, folder.id, folder.encryptedKey)
  try {
    const grant = await grantFolderKey(
      fkRaw,
      folder.id,
      epoch,
      memberId,
      recipientPublicKey,
      pinStore,
      { allowChangedKey, deferPin: true }
    )
    await writeFolderKeyGrant(folder.id, grant)
    await updateFolderSharing(folder, { addMember: { uid: memberId, role } })
    pinStore.set(memberId, recipientPublicKey)
  } finally {
    fkRaw.fill(0)
  }
}

/**
 * Remove a member from an encrypted folder and rotate its key to `epoch + 1`.
 *
 * One atomic commit carries the new folder key, the ACL without the member, the
 * grants for everyone who stays, the deletion of the removed member's grants and
 * the re-wrapped key of every note. The old folder key is overwritten here, so a
 * partial write would leave notes nobody can open: either all of it lands or the
 * folder stays exactly as it was and the removal can be retried.
 *
 * It is a transaction on the folder because every write sealed with the folder
 * key touches it too (`commitUnderFolderKeys`): a note created after the notes
 * were listed makes this start over instead of being left under the old key.
 */
export async function rotateAndRemoveEncryptedFolderMember(params: {
  folder: Folder
  umk: CryptoKey
  removedMemberId: string
  pinStore?: PinStore
  getPublicKey?: (uid: string) => Promise<string | null>
}): Promise<number> {
  const {
    folder,
    umk,
    removedMemberId,
    pinStore = defaultPinStore,
    getPublicKey = getProfilePublicKey,
  } = params
  const uid = auth?.currentUser?.uid
  if (!db || !uid) throw new Error(t('error.firebaseNotConfigured'))
  const database = db
  if (!folder.encryptedKey) {
    throw new Error('encrypted folder is missing encryptedKey')
  }
  const oldFk = await openFolderKey(umk, folder.id, folder.encryptedKey)
  const rotationMembers: RotationMember[] = []
  for (const memberId of folder.memberIds) {
    if (memberId === removedMemberId || memberId === folder.ownerId) continue
    const publicKey = await getPublicKey(memberId)
    // Without a key there is no grant: they would lose the folder in silence.
    if (!publicKey) {
      const name = (await getProfileName(memberId)) ?? memberId
      throw new Error(t('share.memberKeyMissing', { name }))
    }
    rotationMembers.push({ uid: memberId, publicKey })
  }

  const rotation = await rotateFolderKey(
    folder.id,
    folder.epoch ?? 1,
    folder.name,
    umk,
    rotationMembers,
    pinStore
  )
  try {
    const acl = withoutMember(
      { memberIds: folder.memberIds, roles: folder.roles, access: folder.access },
      removedMemberId,
      folder.ownerId
    )
    const grantsRef = collection(database, 'folders', folder.id, 'keyGrants')
    const revoked = await getDocs(query(grantsRef, where('memberId', '==', removedMemberId)))
    const folderRef = doc(database, 'folders', folder.id)
    await runTransaction(database, async (tx) => {
      await tx.get(folderRef)
      const notes = await getDocsFromServer(myDocs(database, 'notes', uid))
      tx.update(folderRef, {
        ...acl,
        epoch: rotation.epoch,
        encryptedKey: rotation.encryptedKey,
        encryptedName: rotation.encryptedName,
        updatedAt: serverTimestamp(),
      })
      for (const grant of rotation.grants) {
        tx.set(doc(grantsRef, folderGrantId(grant.epoch, grant.memberId)), {
          ...grant,
          createdAt: serverTimestamp(),
        })
      }
      revoked.docs.forEach((grant) => tx.delete(grant.ref))
      for (const note of notes.docs) {
        const data = note.data()
        if (
          data.folderId !== folder.id ||
          data.aclSource !== 'folder' ||
          data.encryption?.v !== 1 ||
          typeof data.encryptedKey !== 'string'
        ) {
          continue
        }
        let encryptedKey: string
        try {
          encryptedKey = await rewrapNoteKey(
            oldFk,
            rotation.fk,
            folder.id,
            rotation.epoch,
            note.id,
            data.encryptedKey
          )
        } catch {
          // Not a late write: those cannot commit under an old key. This key was
          // corrupted on purpose, nobody in the folder can open it, and failing
          // here would let a member block their own removal by writing one.
          continue
        }
        tx.update(note.ref, { encryptedKey, updatedAt: serverTimestamp() })
      }
    })
    await propagateFolderAcl(folder.id, acl)
    return rotation.epoch
  } finally {
    rotation.fkRaw.fill(0)
  }
}

async function propagateFolderAcl(folderId: string, acl: Acl): Promise<void> {
  if (!db) return
  const uid = auth?.currentUser?.uid
  if (!uid) return
  const snap = await getDocs(myDocs(db, 'notes', uid))
  const stale = snap.docs.filter(
    (d) => d.data().folderId === folderId && d.data().aclSource === 'folder'
  )
  if (stale.length === 0) return

  const batch = writeBatch(db)
  stale.forEach((docSnap) => {
    batch.update(docSnap.ref, {
      memberIds: acl.memberIds,
      roles: acl.roles,
      access: acl.access,
      updatedAt: serverTimestamp(),
    })
  })
  await batch.commit()
}

export async function getFolder(folderId: string): Promise<Folder | null> {
  if (isLocalMode()) return getLocalFolder(folderId)
  if (!db) return null
  const snap = await getDoc(doc(db, 'folders', folderId))
  return snap.exists() ? toFolder(snap.id, snap.data()) : null
}

// ---------- migration ----------

const MIGRATION_FLAG = 'firemd-migrated-v2'

/**
 * One-time move of bodies that still live inside the note document.
 *
 * The workspace list is the only thing that still receives them, so it is also
 * what feeds this: each note gets its `body/main` document and loses the inline
 * field in the same commit. A failed note is left untouched and still readable
 * through the fallback, so a half-finished migration loses nothing.
 */
export async function migrateNoteBodies(
  notes: Note[],
  { onProgress, chunkSize = 20 }: { onProgress?: (done: number) => void; chunkSize?: number } = {}
): Promise<{ migrated: string[]; failed: string[] }> {
  if (!db) return { migrated: [], failed: [] }
  const database = db
  const legacy = notes.filter((note) => (note.markdown ?? '') !== '' && note.markdownBytes === undefined)
  const migrated: string[] = []
  const failed: string[] = []

  for (let start = 0; start < legacy.length; start += chunkSize) {
    const chunk = legacy.slice(start, start + chunkSize)
    const batch = writeBatch(database)
    chunk.forEach((note) => {
      batch.set(doc(database, 'notes', note.id, 'body', 'main'), bodyDocument(note.markdown, note.version))
      batch.update(doc(database, 'notes', note.id), {
        markdown: deleteField(),
        markdownBytes: note.markdown.length,
      })
    })
    try {
      await batch.commit()
      migrated.push(...chunk.map((note) => note.id))
    } catch {
      // Try them one by one so a single rejection does not stall the rest.
      for (const note of chunk) {
        try {
          const single = writeBatch(database)
          single.set(doc(database, 'notes', note.id, 'body', 'main'), bodyDocument(note.markdown, note.version))
          single.update(doc(database, 'notes', note.id), {
            markdown: deleteField(),
            markdownBytes: note.markdown.length,
          })
          await single.commit()
          migrated.push(note.id)
        } catch {
          // Leave it inline: the fallback keeps working, and the caller decides
          // whether to try again (a permission error is not worth a retry storm).
          failed.push(note.id)
        }
      }
    }
    onProgress?.(migrated.length)
  }

  return { migrated, failed }
}

export async function migrateLegacyNotes(uid: string): Promise<number> {
  if (!db) return 0
  const legacy = await getDocs(collection(db, 'users', uid, 'notes'))
  if (legacy.empty) return 0

  let migrated = 0
  for (const legacyDoc of legacy.docs) {
    const data = legacyDoc.data()
    const target = doc(collection(db, 'notes'))
    const now = serverTimestamp()
    try {
      const body = String(data.content ?? '').slice(0, MAX_MARKDOWN_BYTES)
      const batch = writeBatch(db!)
      batch.set(target, {
        ownerId: uid,
        folderId: null,
        aclSource: 'own',
        memberIds: [uid],
        roles: { [uid]: 'owner' },
        access: 'restricted',
        title: String(data.title ?? '').slice(0, MAX_TITLE_LENGTH),
        markdownBytes: body.length,
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      batch.set(doc(target, 'body', 'main'), bodyDocument(body, 1))
      await batch.commit()
      await deleteDoc(legacyDoc.ref)
      migrated++
    } catch {
      // Keep the legacy document when the copy fails.
    }
  }
  return migrated
}

export { MIGRATION_FLAG }
