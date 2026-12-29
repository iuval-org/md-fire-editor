// Agent-facing core: token-lean note access, authenticated as the agent's own
// Firebase user (an anonymous account paired from the web app).
//
// Every call goes through security rules, exactly like a person's session: a
// viewer can read, an editor can write, and removing the agent from the folder
// revokes it immediately.
//
// Response shapes are chosen for token cost:
//   - listings are TSV with short ids, never JSON
//   - reads return raw markdown plus a separate etag
//   - writes replace exact substrings and return only the delta

import { createHash } from 'node:crypto'
import { currentUid, idToken, readCredentials } from './auth.mjs'
import { loadUnlockedFolderKey, loadUnlockedUmk } from './device-keys.mjs'
import { fromB64, open as fmd1Open, randomKey, seal as fmd1Seal, toB64 } from './fmd1.mjs'
import { RestStore } from './firestore-rest.mjs'
import { ProxyClient, ProxyError, newOpId, resolveProxyUrl } from './proxy.mjs'

import { t } from './i18n.mjs'

const GZIP_THRESHOLD_BYTES = 1024
const LOCKED_LABEL = '[encrypted]'
const utf8Enc = new TextEncoder()
const utf8Dec = new TextDecoder('utf-8', { fatal: true })

export function isEncryptedDoc(doc) {
  return doc?.data?.encryption?.v === 1
}

/** Stable opId derived from ciphertext bytes (never plaintext). */
export function ciphertextOpId(noteId, version, ciphertextB64) {
  return createHash('sha256')
    .update(String(noteId))
    .update('\0')
    .update(String(version))
    .update('\0')
    .update(String(ciphertextB64))
    .digest('hex')
    .slice(0, 32)
}

async function folderKeyFor(db, folderId) {
  if (!folderId) return null
  if (!db._fkCache) db._fkCache = new Map()
  if (db._fkCache.has(folderId)) return db._fkCache.get(folderId)

  let fk = null
  if (db.folderKeys instanceof Map && db.folderKeys.has(folderId)) {
    fk = db.folderKeys.get(folderId)
  } else {
    fk = await loadUnlockedFolderKey(folderId).catch(() => null)
  }

  if (!fk) {
    const umk = db.umk ?? (await loadUnlockedUmk().catch(() => null))
    if (umk) {
      const folder = await db.get('folders', folderId).catch(() => null)
      if (folder?.data?.encryptedKey) {
        try {
          fk = fmd1Open(umk, fromB64(folder.data.encryptedKey), {
            slot: `wrap/fk/${folderId}`,
            noteVersion: 0,
          }).plaintext
        } catch {
          fk = null
        }
      }
    }
  }

  if (fk) db._fkCache.set(folderId, fk)
  return fk
}

async function noteKeyFor(db, note) {
  if (!isEncryptedDoc(note)) return null
  if (!note.data?.encryptedKey) {
    throw new AgentError('Encrypted note is missing its key envelope', 'E_LOCKED')
  }
  const fk = await folderKeyFor(db, note.data.folderId)
  if (!fk) {
    throw new AgentError('Encrypted note: no key granted for this folder', 'E_LOCKED')
  }
  try {
    return fmd1Open(fk, fromB64(note.data.encryptedKey), {
      slot: `wrap/ck/${note.id}`,
      noteVersion: 0,
    }).plaintext
  } catch {
    throw new AgentError('Encrypted note: failed to unwrap note key', 'E_LOCKED')
  }
}

async function decryptNoteMetaDoc(db, note) {
  if (!isEncryptedDoc(note) || !note.data?.encryptedMeta) {
    return { title: String(note.data?.title ?? ''), tags: note.data?.tags ?? [], locked: false }
  }
  try {
    const ck = await noteKeyFor(db, note)
    const { plaintext } = fmd1Open(ck, fromB64(note.data.encryptedMeta), {
      slot: `${note.id}/meta`,
      noteVersion: 0,
    })
    const parsed = JSON.parse(utf8Dec.decode(plaintext))
    return {
      title: typeof parsed.title === 'string' ? parsed.title : '',
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter((x) => typeof x === 'string') : [],
      locked: false,
    }
  } catch {
    return { title: LOCKED_LABEL, tags: [], locked: true }
  }
}

async function decryptFolderNameDoc(db, folderDoc) {
  if (!isEncryptedDoc(folderDoc) || !folderDoc.data?.encryptedName) {
    return String(folderDoc.data?.name || t('core.defaultFolderName'))
  }
  try {
    const fk = await folderKeyFor(db, folderDoc.id)
    if (!fk) return LOCKED_LABEL
    const { plaintext } = fmd1Open(fk, fromB64(folderDoc.data.encryptedName), {
      slot: `${folderDoc.id}/name`,
      noteVersion: 0,
    })
    return utf8Dec.decode(plaintext) || t('core.defaultFolderName')
  } catch {
    return LOCKED_LABEL
  }
}

export class AgentError extends Error {
  constructor(message, code, extra = {}) {
    super(message)
    this.code = code
    if (extra.status !== undefined) this.status = extra.status
    if (extra.state !== undefined) this.state = extra.state
    if (extra.renewsAt !== undefined) this.renewsAt = extra.renewsAt
  }
}

let cache = null

/**
 * Opens (and memoizes) a rules-bound store for the current agent identity.
 * `source` (`cli` | `mcp`) only labels the proxy's analytics.
 */
export async function openStore({ source = 'cli' } = {}) {
  const token = await idToken()
  const creds = await readCredentials()
  const projectId = process.env.FIREMD_PROJECT || creds?.projectId || 'md-sync-app'
  const proxyUrl = resolveProxyUrl()
  if (
    !cache ||
    cache.token !== token ||
    cache.projectId !== projectId ||
    cache.proxyUrl !== proxyUrl
  ) {
    cache = new RestStore({ projectId, token })
    cache.token = token
    cache.projectId = projectId
    cache.proxyUrl = proxyUrl
    cache.proxy = proxyUrl ? new ProxyClient({ url: proxyUrl, token, source }) : null
    cache.uid = await currentUid()
  }
  return cache
}

export function hash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

export function etagOf(data) {
  return `${data.version ?? 0}-${hash(String(data.markdown ?? ''))}`
}

// --- tags (mirrors src/lib/tags.ts; the CLI must keep the denormalized field
// in sync because the app filters on it without downloading note bodies) ---

const MAX_TAGS = 30
const MAX_TAG_LENGTH = 50
// Mismos topes que las reglas: `title` hasta 300, `folders.name` hasta 120.
const MAX_TITLE = 300
const MAX_FOLDER_NAME = 120
const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm
const INLINE_CODE = /`[^`\n]*`/g
const INLINE_TAG = /(^|[\s([{,;:'"])#([\p{L}\p{N}_/-]+)/gu

function normalizeTag(raw) {
  const clean = String(raw)
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_/-]/gu, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '')
  // Obsidian requires at least one non-numerical character: `#123` is not a tag.
  return !clean || clean.length > MAX_TAG_LENGTH || !/\p{L}/u.test(clean) ? null : clean
}

export function extractTags(markdown) {
  if (!markdown) return []
  const withoutCode = String(markdown).replace(FENCED_CODE, ' ').replace(INLINE_CODE, ' ')
  const found = new Set()

  if (String(markdown).startsWith('---')) {
    const end = String(markdown).indexOf('\n---', 3)
    if (end !== -1) {
      const block = String(markdown).slice(3, end)
      const inline = block.match(/^tags?:\s*\[(.*?)\]\s*$/m)
      // `list` se declara afuera del else: la comprobación de abajo lo lee
      // siempre, y con `const` dentro del bloque tiraba ReferenceError.
      let list = null
      if (inline) {
        inline[1].split(',').forEach((tag) => {
          const normalized = normalizeTag(tag)
          if (normalized) found.add(normalized)
        })
      } else {
        list = block.match(/^tags?:[ \t]*\n((?:[ \t]*-[ \t]*.+\n?)+)/m)
        if (list) {
          list[1].split('\n').forEach((line) => {
            const normalized = normalizeTag(line.replace(/^[ \t]*-[ \t]*/, ''))
            if (normalized) found.add(normalized)
          })
        }
      }
      if (!inline && !list) {
        const single = block.match(/^tag:[ \t]*(.+)$/m)
        if (single) {
          single[1]
            .trim()
            .replace(/^["']|["']$/g, '')
            .split(/[,\s]+/)
            .filter(Boolean)
            .forEach((tag) => {
              const normalized = normalizeTag(tag)
              if (normalized) found.add(normalized)
            })
        }
      }
    }
  }

  for (const match of withoutCode.matchAll(INLINE_TAG)) {
    const normalized = normalizeTag(match[2])
    if (normalized) found.add(normalized)
  }

  return Array.from(found).sort().slice(0, MAX_TAGS)
}

export function shortId(id) {
  return id.slice(0, 8)
}

/** Rules only allow listing documents the caller is a member of, and they can
 * only prove that from an `array-contains` constraint. Every list query needs it. */
function memberFilter(db) {
  return {
    compositeFilter: {
      op: 'AND',
      filters: [fieldFilter('memberIds', 'ARRAY_CONTAINS', { stringValue: db.uid })],
    },
  }
}

function stamp(ts) {
  if (!ts) return '-'
  const date = ts instanceof Date ? ts : new Date(ts)
  return Number.isNaN(date.getTime()) ? '-' : date.toISOString().slice(0, 10)
}

function uniquePrefixMatch(docs, ref, label) {
  const prefix = ref.slice(0, 8)
  const matches = docs.filter((doc) => doc.id.startsWith(prefix))
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) throw new AgentError(t('core.notFound', { label, ref }), 'E_NOT_FOUND')
  throw new AgentError(
    t('core.ambiguous', { label, ref, matches: matches.map((m) => shortId(m.id)).join(', ') }),
    'E_AMBIGUOUS'
  )
}

/** In the app's Trash: gone for the CLI and MCP until its owner restores it. */
function inTrash(doc) {
  return doc?.data?.deletedAt != null
}

/** Past this many documents a listing stops looking for notes among the trashed. */
const MAX_SCAN = 3200

/**
 * The caller's notes without the ones in Trash, at most `limit`.
 *
 * Firestore cannot filter on a missing field, so Trash is dropped here. The cap
 * applies to what is left: with it on the query, 200 notes just moved to Trash
 * would hide every other one. `complete` is false when there may be more notes,
 * which is what stops `vault pull --prune` from deleting files.
 */
async function queryNotes(db, { fields, orderBy, limit }) {
  for (let scan = limit; ; scan *= 2) {
    const docs = await db.query('notes', {
      where: memberFilter(db),
      ...(orderBy ? { orderBy } : {}),
      select: { fields: [...fields, 'memberIds', 'deletedAt'].map((fieldPath) => ({ fieldPath })) },
      limit: scan,
    })
    const live = docs.filter((doc) => !inTrash(doc))
    const exhausted = docs.length < scan
    if (exhausted || live.length >= limit || scan >= MAX_SCAN) {
      return { docs: live.slice(0, limit), complete: exhausted && live.length <= limit }
    }
  }
}

export async function resolveNote(db, ref) {
  if (!ref) throw new AgentError(t('core.missingNoteId'), 'E_USAGE')
  // A 403 here means "not found, or not yours": either way fall through to the
  // prefix search, which never leaks whether somebody else's note exists.
  const direct = await db.get('notes', ref).catch(() => null)
  if (inTrash(direct)) throw new AgentError(t('core.noteInTrash', { ref }), 'E_NOT_FOUND')
  if (direct) return direct
  const { docs } = await queryNotes(db, { fields: ['title'], limit: 300 })
  // The list is projected (cheap); fetch the full document once we know the id.
  const match = uniquePrefixMatch(docs, ref, 'note')
  return db.get('notes', match.id)
}

export async function resolveFolder(db, ref) {
  if (!ref) throw new AgentError(t('core.missingFolder'), 'E_USAGE')
  const direct = await db.get('folders', ref).catch(() => null)
  if (direct) return direct
  const docs = await db.query('folders', {
    where: memberFilter(db),
    select: { fields: [{ fieldPath: 'name' }, { fieldPath: 'memberIds' }] },
    limit: 300,
  })
  const wanted = String(ref).toLowerCase()
  const names = await folderNames(db)
  const matches = docs.filter(
    (doc) =>
      doc.id.startsWith(wanted) ||
      String(doc.data.name ?? '').toLowerCase() === wanted ||
      String(names.get(doc.id) ?? '').toLowerCase() === wanted
  )
  if (matches.length === 1) return db.get('folders', matches[0].id)
  if (matches.length === 0) throw new AgentError(t('core.folderNotFound', { ref }), 'E_NOT_FOUND')
  throw new AgentError(t('core.ambiguousFolder', { ref }), 'E_AMBIGUOUS')
}

/**
 * `id  title  updated  folder` — one line per note, no bodies.
 *
 * The membership filter is mandatory: rules only allow listing docs the caller
 * is a member of, and they can only prove it from an `array-contains` query.
 * Folder filtering happens in memory to avoid an extra composite index.
 */
export async function listNotes(db, options) {
  return (await listNotesPage(db, options)).listing
}

/** `listNotes` plus whether it covers every note (`complete`). */
export async function listNotesPage(db, { folder, limit = 50 } = {}) {
  if (!db.uid) throw new AgentError(t('agents.noIdentity'), 'E_USAGE')

  const { docs, complete } = await queryNotes(db, {
    fields: ['title', 'updatedAt', 'folderId', 'tags', 'encryption', 'encryptedMeta', 'encryptedKey'],
    orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'DESCENDING' }],
    limit: 200,
  })

  const wanted = folder === 'root' ? null : folder ? (await resolveFolder(db, folder)).id : undefined
  const filtered =
    wanted === undefined
      ? docs
      : docs.filter((doc) => (wanted === null ? !doc.data.folderId : doc.data.folderId === wanted))

  const limited = filtered.slice(0, Math.min(Number(limit) || 50, 200))
  const whole = complete && limited.length === filtered.length
  if (limited.length === 0) return { listing: '', complete: whole }
  const folders = await folderNames(db)
  const lines = []
  for (const doc of limited) {
    const meta = await decryptNoteMetaDoc(db, doc)
    const folderName = doc.data.folderId ? (folders.get(doc.data.folderId) ?? shortId(doc.data.folderId)) : '-'
    lines.push(
      `${shortId(doc.id)}\t${String(meta.title || t('core.untitled')).replace(/\s+/g, ' ')}\t${stamp(doc.data.updatedAt)}\t${folderName}`
    )
  }
  return { listing: lines.join('\n'), complete: whole }
}

function fieldFilter(fieldPath, op, value) {
  return { fieldFilter: { field: { fieldPath }, op, value } }
}

/** id → full path (`GUIONES/V3`), walking parentId like the app does. */
export async function folderNames(db) {
  const docs = await db.query('folders', {
    where: memberFilter(db),
    select: {
      fields: [
        { fieldPath: 'name' },
        { fieldPath: 'parentId' },
        { fieldPath: 'memberIds' },
        { fieldPath: 'encryption' },
        { fieldPath: 'encryptedName' },
        { fieldPath: 'encryptedKey' },
      ],
    },
    limit: 300,
  })

  const decryptedNames = new Map()
  for (const doc of docs) {
    decryptedNames.set(doc.id, await decryptFolderNameDoc(db, doc))
  }
  const byId = new Map(docs.map((doc) => [doc.id, doc.data]))
  const cache = new Map()
  const pathOf = (id) => {
    if (cache.has(id)) return cache.get(id)
    const chain = []
    let cursorId = id
    let guard = 0
    while (cursorId && guard++ < 32) {
      const cursor = byId.get(cursorId)
      if (!cursor) break
      chain.unshift(decryptedNames.get(cursorId) || t('core.defaultFolderName'))
      cursorId = cursor.parentId || null
    }
    const path = chain.join('/')
    cache.set(id, path)
    return path
  }

  const map = new Map()
  docs.forEach((doc) => map.set(doc.id, pathOf(doc.id)))
  return map
}

export async function listFolders(db) {
  const docs = await db.query('folders', {
    where: memberFilter(db),
    select: {
      fields: [
        { fieldPath: 'name' },
        { fieldPath: 'memberIds' },
        { fieldPath: 'encryption' },
        { fieldPath: 'encryptedName' },
        { fieldPath: 'encryptedKey' },
      ],
    },
    limit: 200,
  })
  if (docs.length === 0) return ''
  const rows = []
  for (const doc of docs) {
    rows.push({ id: doc.id, name: await decryptFolderNameDoc(db, doc) })
  }
  rows.sort((a, b) => a.name.localeCompare(b.name))
  return rows.map((row) => `${shortId(row.id)}\t${row.name}`).join('\n')
}

/**
 * The note body lives in its own document (`notes/{id}/body/main`) so the web
 * app's workspace list never downloads every body. Notes written before the
 * split still carry `markdown` inline; both are read here.
 */
export async function readNoteBody(db, note) {
  const body = await db.get(`notes/${note.id}/body`, 'main').catch(() => null)
  const raw = body
    ? String(body.data.markdown ?? '')
    : typeof note.data?.markdown === 'string'
      ? note.data.markdown
      : String((await db.get('notes', note.id).catch(() => null))?.data?.markdown ?? '')

  if (!isEncryptedDoc(note)) return raw
  const ck = await noteKeyFor(db, note)
  if (!raw) return ''
  const { plaintext } = fmd1Open(ck, fromB64(raw), {
    slot: `${note.id}/body`,
    noteVersion: 0,
  })
  return utf8Dec.decode(plaintext)
}

function isCanvasDoc(doc) {
  return doc?.data?.kind === 'canvas'
}

/** A canvas body is JSON Canvas: text find/replace would corrupt the file. */
function assertCanvasJson(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AgentError(t('core.canvasNotJson'), 'E_CANVAS')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AgentError(t('core.canvasNotJsonCanvas'), 'E_CANVAS')
  }
  if (parsed.nodes !== undefined && !Array.isArray(parsed.nodes)) {
    throw new AgentError(t('core.canvasNodesNotList'), 'E_CANVAS')
  }
  if (parsed.edges !== undefined && !Array.isArray(parsed.edges)) {
    throw new AgentError(t('core.canvasEdgesNotList'), 'E_CANVAS')
  }
  return parsed
}

function mapProxyError(error) {
  if (!(error instanceof ProxyError)) return error
  if (['E_QUOTA', 'E_ETAG', 'E_NOT_FOUND'].includes(error.code)) {
    return new AgentError(error.message, error.code, {
      status: error.status,
      state: error.state,
      renewsAt: error.renewsAt,
    })
  }
  // El resto (403 PERMISSION_DENIED, 400 de validación, 5xx) también es un
  // rechazo del proxy: sale como AgentError con su mensaje y su estado, no con
  // el stack crudo de un ProxyError en la terminal del agente.
  return new AgentError(error.message, error.code ?? 'E_PROXY', { status: error.status })
}

/** Writes the body and the note metadata in one atomic commit (or via proxy). */
async function writeNoteBody(db, note, markdown, { opId } = {}) {
  const next = String(markdown ?? '')
  const version = (note.data.version ?? 0) + 1
  const canvas = isCanvasDoc(note)
  const tags = canvas ? [] : extractTags(next)
  const encrypted = isEncryptedDoc(note)

  if (encrypted) {
    const ck = await noteKeyFor(db, note)
    const plainBytes = utf8Enc.encode(next)
    const sealedBody = toB64(
      fmd1Seal(ck, plainBytes, {
        keyId: `${note.id}:1`,
        slot: `${note.id}/body`,
        noteVersion: 0,
        gzip: plainBytes.byteLength > GZIP_THRESHOLD_BYTES,
      })
    )
    const currentMeta = await decryptNoteMetaDoc(db, note)
    const encryptedMeta = toB64(
      fmd1Seal(ck, utf8Enc.encode(JSON.stringify({ title: currentMeta.title, tags })), {
        keyId: `${note.id}:1`,
        slot: `${note.id}/meta`,
        noteVersion: 0,
      })
    )
    const resolvedOpId = opId ?? ciphertextOpId(note.id, version, sealedBody)

    if (db.proxy) {
      try {
        const receipt = await db.proxy.postBody(
          note.id,
          {
            markdown: sealedBody,
            encryptedMeta,
            tags: [],
            version,
            maxChars: 600000,
            expectedVersion: note.data.version ?? 0,
            ...(note.updateTime ? { expectedUpdateTime: note.updateTime } : {}),
          },
          { opId: resolvedOpId }
        )
        if (db.metering && db.usage) {
          db.usage.writes += 3
          db.usage.bytesWritten += Buffer.byteLength(sealedBody, 'utf8')
        }
        return { markdown: next, version, receipt }
      } catch (error) {
        throw mapProxyError(error)
      }
    }

    await db.patchMany([
      {
        collection: `notes/${note.id}/body`,
        id: 'main',
        fields: { markdown: sealedBody, bytes: sealedBody.length, version },
        transforms: [{ fieldPath: 'updatedAt' }],
      },
      {
        collection: 'notes',
        id: note.id,
        fields: { markdownBytes: sealedBody.length, tags: [], encryptedMeta },
        transforms: [{ fieldPath: 'version', increment: 1 }, { fieldPath: 'updatedAt' }],
        updateTime: note.updateTime,
      },
    ])
    return { markdown: next, version }
  }

  if (db.proxy) {
    try {
      const receipt = await db.proxy.postBody(
        note.id,
        {
          markdown: next,
          tags,
          version,
          maxChars: canvas ? 600000 : 250000,
          expectedVersion: note.data.version ?? 0,
          ...(note.updateTime ? { expectedUpdateTime: note.updateTime } : {}),
        },
        { opId: opId ?? newOpId() }
      )
      if (db.metering && db.usage) {
        db.usage.writes += 3
        db.usage.bytesWritten += Buffer.byteLength(next, 'utf8')
      }
      return { markdown: next, version, receipt }
    } catch (error) {
      throw mapProxyError(error)
    }
  }

  await db.patchMany([
    {
      collection: `notes/${note.id}/body`,
      id: 'main',
      fields: { markdown: next, bytes: next.length, version },
      transforms: [{ fieldPath: 'updatedAt' }],
    },
    {
      // Compare-and-swap rides on the note document; the commit is atomic, so a
      // concurrent edit fails before the body is written.
      collection: 'notes',
      id: note.id,
      // A canvas has no frontmatter: its tags would come from raw JSON.
      fields: { markdownBytes: next.length, tags },
      transforms: [{ fieldPath: 'version', increment: 1 }, { fieldPath: 'updatedAt' }],
      updateTime: note.updateTime,
    },
  ])
  return { markdown: next, version }
}

/** Raw markdown only; the etag is returned separately so it never pollutes the body. */
export async function readNote(db, ref, { maxBytes = 0 } = {}) {
  const doc = await resolveNote(db, ref)
  const full = await readNoteBody(db, doc)
  const meta = isEncryptedDoc(doc) ? await decryptNoteMetaDoc(db, doc) : { title: doc.data.title ?? '' }
  let body = full
  let truncated = false
  if (maxBytes && full.length > maxBytes) {
    body = `${full.slice(0, maxBytes)}\n…[truncado ${full.length - maxBytes} bytes]`
    truncated = true
  }
  return {
    id: doc.id,
    title: meta.title,
    kind: isCanvasDoc(doc) ? 'canvas' : 'note',
    body,
    // The etag always covers the full body, which no longer lives on the note
    // document. A truncated read still yields a usable etag, so `cat
    // --max-bytes --etag` followed by `patch --etag` is not a false conflict.
    etag: etagOf({ markdown: full, version: doc.data.version ?? 0 }),
    truncated,
  }
}

/** Exact-substring edits; returns byte deltas instead of the new document. */
export async function patchNote(db, ref, edits, { etag, replaceAll = false, opId } = {}) {
  if (!Array.isArray(edits) || edits.length === 0) throw new AgentError(t('core.noEdits'), 'E_USAGE')

  const doc = await resolveNote(db, ref)
  if (isCanvasDoc(doc)) {
    throw new AgentError(
      t('core.editOnCanvas'),
      'E_CANVAS'
    )
  }
  const current = await readNoteBody(db, doc)
  const currentEtag = etagOf({ markdown: current, version: doc.data.version ?? 0 })

  if (etag && etag !== currentEtag) {
    throw new AgentError(t('core.staleEtag', { etag: currentEtag }), 'E_ETAG')
  }

  let next = current
  const applied = []
  for (const edit of edits) {
    const find = String(edit.find ?? '')
    const replace = String(edit.replace ?? '')
    if (!find) throw new AgentError(t('core.editWithoutFind'), 'E_USAGE')

    const first = next.indexOf(find)
    if (first === -1) throw new AgentError(t('core.textNotFound', { text: JSON.stringify(find.slice(0, 60)) }), 'E_NOT_FOUND')

    if (replaceAll) {
      next = next.split(find).join(replace)
    } else {
      const second = next.indexOf(find, first + find.length)
      if (second !== -1) {
        throw new AgentError(
          t('core.ambiguousFind', { sample: JSON.stringify(find.slice(0, 60)) }),
          'E_AMBIGUOUS'
        )
      }
      next = next.slice(0, first) + replace + next.slice(first + find.length)
    }
    applied.push({ find: find.slice(0, 40), delta: replace.length - find.length })
  }

  try {
    // Compare-and-swap on the read revision: a concurrent edit fails here
    // instead of silently overwriting. Body and note commit together.
    await writeNoteBody(db, doc, next, { opId })
  } catch (error) {
    // Errores del proxy (400 de validación, 403, 5xx) no son un etag vencido:
    // solo el 409 de precondición se traduce a E_ETAG (en mapProxyError).
    if (error instanceof AgentError || error instanceof ProxyError) throw error
    if (error.status === 400 || error.code === 'FAILED_PRECONDITION') {
      throw new AgentError(t('core.noteChanged'), 'E_ETAG')
    }
    throw error
  }

  return {
    id: doc.id,
    etag: etagOf({ markdown: next, version: (doc.data.version ?? 0) + 1 }),
    delta: next.length - current.length,
    edits: applied.length,
  }
}

/**
 * Replaces the whole body (disk → cloud). Used by `vault push`: the etag makes
 * a stale local copy fail instead of overwriting somebody else's edit.
 */
export async function replaceNote(db, ref, markdown, { etag, canvas = false, opId } = {}) {
  const doc = await resolveNote(db, ref)
  const current = await readNoteBody(db, doc)
  const currentEtag = etagOf({ markdown: current, version: doc.data.version ?? 0 })
  if (etag && etag !== currentEtag) {
    throw new AgentError(t('core.staleEtag', { etag: currentEtag }), 'E_ETAG')
  }
  const next = String(markdown ?? '')
  const canvasNote = isCanvasDoc(doc)
  if (canvasNote && !canvas) {
    throw new AgentError(
      t('core.pushWholeCanvas'),
      'E_CANVAS'
    )
  }
  if (canvas || canvasNote) {
    assertCanvasJson(next)
    if (next.length > 600000) throw new AgentError(t('core.canvasTooBig'), 'E_USAGE')
  } else if (next.length > 250000) {
    throw new AgentError(t('core.noteTooBig'), 'E_USAGE')
  }

  try {
    await writeNoteBody(db, doc, next, { opId })
  } catch (error) {
    // Errores del proxy (400 de validación, 403, 5xx) no son un etag vencido:
    // solo el 409 de precondición se traduce a E_ETAG (en mapProxyError).
    if (error instanceof AgentError || error instanceof ProxyError) throw error
    if (error.status === 400 || error.code === 'FAILED_PRECONDITION') {
      throw new AgentError(t('core.noteChanged'), 'E_ETAG')
    }
    throw error
  }

  return {
    id: doc.id,
    etag: etagOf({ markdown: next, version: (doc.data.version ?? 0) + 1 }),
    delta: next.length - current.length,
  }
}

export async function appendNote(db, ref, text, { opId } = {}) {
  if (!text) throw new AgentError(t('core.missingText'), 'E_USAGE')
  const doc = await resolveNote(db, ref)
  if (isCanvasDoc(doc)) {
    throw new AgentError(t('core.canvasNoAppend'), 'E_CANVAS')
  }
  const current = await readNoteBody(db, doc)
  const next = current.endsWith('\n') ? `${current}${text}` : `${current}\n${text}`

  try {
    await writeNoteBody(db, doc, next, { opId })
  } catch (error) {
    // Errores del proxy (400 de validación, 403, 5xx) no son un etag vencido:
    // solo el 409 de precondición se traduce a E_ETAG (en mapProxyError).
    if (error instanceof AgentError || error instanceof ProxyError) throw error
    if (error.status === 400 || error.code === 'FAILED_PRECONDITION') {
      throw new AgentError(t('core.noteChanged'), 'E_ETAG')
    }
    throw error
  }

  return {
    id: doc.id,
    etag: etagOf({ markdown: next, version: (doc.data.version ?? 0) + 1 }),
    delta: next.length - current.length,
  }
}

/**
 * Creates a note as the agent. The rules require the agent to mirror the
 * folder's ACL, which is exactly what a note created in a folder does.
 */
export async function createNote(db, { title = t('core.untitled'), folder, body = '', kind = 'note' } = {}) {
  if (!folder) throw new AgentError(t('core.missingFolderFlag'), 'E_USAGE')
  if (kind === 'canvas') assertCanvasJson(String(body))
  const target = await resolveFolder(db, folder)
  const acl = {
    memberIds: target.data.memberIds,
    roles: target.data.roles,
    access: target.data.access,
  }

  const id = db.newId()
  const markdown = String(body)
  const tags = kind === 'canvas' ? [] : extractTags(markdown)

  if (isEncryptedDoc(target)) {
    const fk = await folderKeyFor(db, target.id)
    if (!fk) {
      throw new AgentError('Encrypted folder: no key granted for this folder', 'E_LOCKED')
    }
    const ck = randomKey()
    try {
      const encryptedKey = toB64(
        fmd1Seal(fk, ck, { keyId: `${target.id}:1`, slot: `wrap/ck/${id}`, noteVersion: 0 })
      )
      const encryptedMeta = toB64(
        fmd1Seal(ck, utf8Enc.encode(JSON.stringify({ title: String(title).slice(0, MAX_TITLE), tags })), {
          keyId: `${id}:1`,
          slot: `${id}/meta`,
          noteVersion: 0,
        })
      )
      const plainBytes = utf8Enc.encode(markdown)
      const sealedBody = toB64(
        fmd1Seal(ck, plainBytes, {
          keyId: `${id}:1`,
          slot: `${id}/body`,
          noteVersion: 0,
          gzip: plainBytes.byteLength > GZIP_THRESHOLD_BYTES,
        })
      )
      await db.createMany([
        {
          collection: 'notes',
          id,
          fields: {
            ownerId: db.uid,
            folderId: target.id,
            aclSource: 'folder',
            ...acl,
            title: '',
            ...(kind === 'canvas' ? { kind: 'canvas' } : {}),
            encryption: { v: 1 },
            encryptedKey,
            encryptedMeta,
            markdownBytes: sealedBody.length,
            tags: [],
            version: 1,
          },
          transforms: [{ fieldPath: 'createdAt' }, { fieldPath: 'updatedAt' }],
        },
        {
          collection: `notes/${id}/body`,
          id: 'main',
          fields: { markdown: sealedBody, bytes: sealedBody.length, version: 1 },
          transforms: [{ fieldPath: 'updatedAt' }],
        },
      ])
    } finally {
      ck.fill(0)
    }
    return { id, short: shortId(id) }
  }

  await db.createMany([
    {
      collection: 'notes',
      id,
      fields: {
        // Rules require the creator to own the note; the ACL still comes from the
        // folder, so the agent cannot widen access.
        ownerId: db.uid,
        folderId: target.id,
        aclSource: 'folder',
        ...acl,
        title: String(title).slice(0, MAX_TITLE),
        ...(kind === 'canvas' ? { kind: 'canvas' } : {}),
        markdownBytes: markdown.length,
        tags: kind === 'canvas' ? [] : extractTags(markdown),
        version: 1,
      },
      transforms: [{ fieldPath: 'createdAt' }, { fieldPath: 'updatedAt' }],
    },
    {
      collection: `notes/${id}/body`,
      id: 'main',
      fields: { markdown, bytes: markdown.length, version: 1 },
      transforms: [{ fieldPath: 'updatedAt' }],
    },
  ])

  return { id, short: shortId(id) }
}

export async function deleteNote(db, ref) {
  const doc = await resolveNote(db, ref)
  if (db.proxy) {
    try {
      await db.proxy.deleteNote(doc.id)
      if (db.metering && db.usage) db.usage.deletes += 1
      return { id: doc.id }
    } catch (error) {
      throw mapProxyError(error)
    }
  }
  // The note goes first: it is what grants access to the body. An orphan body
  // (if the second call fails) is unreachable; a note with no body would look
  // like an empty note.
  await db.remove('notes', doc.id)
  await db.remove(`notes/${doc.id}/body`, 'main').catch(() => undefined)
  return { id: doc.id }
}

/**
 * Renames a note. The rules treat the title as content, so an editor can rename
 * too; only the owner can do the things that move access around (see `moveNote`).
 * The etag does not move because the body does not change.
 */
export async function renameNote(db, ref, title) {
  if (!ref) throw new AgentError(t('core.missingNoteId'), 'E_USAGE')
  const next = String(title ?? '').trim()
  if (!next) throw new AgentError(t('core.missingTitle'), 'E_USAGE')
  if (next.length > MAX_TITLE) {
    throw new AgentError(t('core.titleTooLong', { max: MAX_TITLE }), 'E_USAGE')
  }

  const doc = await resolveNote(db, ref)
  if (isEncryptedDoc(doc)) {
    const ck = await noteKeyFor(db, doc)
    const currentMeta = await decryptNoteMetaDoc(db, doc)
    // Resealing over metadata we could not read would drop the note's tags.
    if (currentMeta.locked) {
      throw new AgentError('Encrypted note: failed to decrypt its metadata', 'E_LOCKED')
    }
    const encryptedMeta = toB64(
      fmd1Seal(ck, utf8Enc.encode(JSON.stringify({ title: next, tags: currentMeta.tags })), {
        keyId: `${doc.id}:1`,
        slot: `${doc.id}/meta`,
        noteVersion: 0,
      })
    )
    await db.patch('notes', doc.id, { title: '', encryptedMeta }, {
      transforms: [{ fieldPath: 'updatedAt' }],
    })
    return { id: doc.id, title: next }
  }
  await db.patch('notes', doc.id, { title: next }, {
    transforms: [{ fieldPath: 'updatedAt' }],
  })
  return { id: doc.id, title: next }
}

/**
 * Moves a note into a folder (inheriting its ACL) or to the root, where it goes
 * back to being private to its author. Mirrors `moveNoteTo` in the app.
 *
 * Only the note's owner may do it: the rules read a folder move as an ACL change.
 */
export async function moveNote(db, ref, folder) {
  if (!ref) throw new AgentError(t('core.missingNoteId'), 'E_USAGE')
  const wanted = String(folder ?? '').trim()
  if (!wanted) throw new AgentError(t('core.missingFolderOrRoot'), 'E_USAGE')

  const doc = await resolveNote(db, ref)
  const target = wanted.toLowerCase() === 'root' ? null : await resolveFolder(db, wanted)
  const acl = target
    ? { memberIds: target.data.memberIds, roles: target.data.roles, access: target.data.access }
    : {
        memberIds: [doc.data.ownerId],
        roles: { [doc.data.ownerId]: 'owner' },
        access: 'restricted',
      }

  const patch = { folderId: target ? target.id : null, aclSource: target ? 'folder' : 'own', ...acl }

  if (isEncryptedDoc(doc)) {
    if (!target) {
      throw new AgentError(
        'Cannot move an encrypted note to root: no folder key to wrap its key',
        'E_USAGE'
      )
    }
    if (!isEncryptedDoc(target)) {
      throw new AgentError('Cannot move an encrypted note to an unencrypted folder', 'E_USAGE')
    }
    const ck = await noteKeyFor(db, doc)
    const targetFk = await folderKeyFor(db, target.id)
    if (!targetFk) {
      throw new AgentError('Encrypted note: no key granted for the target folder', 'E_LOCKED')
    }
    patch.encryptedKey = toB64(
      fmd1Seal(targetFk, ck, {
        keyId: `${target.id}:1`,
        slot: `wrap/ck/${doc.id}`,
        noteVersion: 0,
      })
    )
  } else if (target && isEncryptedDoc(target)) {
    throw new AgentError('Cannot move an unencrypted note to an encrypted folder', 'E_USAGE')
  }

  await db.patch('notes', doc.id, patch, { transforms: [{ fieldPath: 'updatedAt' }] })

  if (!target) return { id: doc.id, folder: '-' }
  const path = (await folderNames(db)).get(target.id) ?? shortId(target.id)
  return { id: doc.id, folder: path }
}

/**
 * Creates a folder owned by the agent's own identity, which is what the rules
 * accept (`notAnonymous()`): an anonymous agent mirrors the ACLs it was granted,
 * it cannot mint new documents. Mirrors `createFolder` in the app.
 */
export async function createFolder(db, { name, parent } = {}) {
  const clean = String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) throw new AgentError(t('core.missingFolderName'), 'E_USAGE')
  if (clean.length > MAX_FOLDER_NAME) {
    throw new AgentError(t('core.folderNameTooLong', { max: MAX_FOLDER_NAME }), 'E_USAGE')
  }
  if (!db.uid) throw new AgentError(t('agents.noIdentity'), 'E_USAGE')

  const parentDoc = parent ? await resolveFolder(db, parent) : null
  const id = db.newId()
  await db.create(
    'folders',
    id,
    {
      ownerId: db.uid,
      name: clean,
      parentId: parentDoc ? parentDoc.id : null,
      sort: 'name',
      order: 0,
      tags: [],
      memberIds: [db.uid],
      roles: { [db.uid]: 'owner' },
      access: 'restricted',
    },
    { transforms: [{ fieldPath: 'createdAt' }, { fieldPath: 'updatedAt' }] }
  )

  return { id, short: shortId(id), name: clean }
}

/** Tag inventory with counts, from the notes this identity can see. */
export async function listTags(db) {
  const { docs } = await queryNotes(db, { fields: ['tags'], limit: 300 })

  const counts = new Map()
  for (const doc of docs) {
    for (const tag of doc.data.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  if (counts.size === 0) return ''
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => `${tag}\t${count}`)
    .join('\n')
}

/** Searches bodies; returns `id:line: text` with no surrounding context by default. */
export async function searchNotes(db, query, { limit = 20, context = 0, notes = 200, tag } = {}) {
  if (!query && !tag) throw new AgentError(t('core.missingQuery'), 'E_USAGE')
  const needle = String(query ?? '').toLowerCase()
  const wantedTag = tag ? String(tag).replace(/^#/, '').toLowerCase() : null

  // Bodies are separate documents now: this pass is metadata-only and the text
  // is read for the candidates that survive the tag filter.
  const { docs } = await queryNotes(db, {
    fields: ['title', 'tags', 'folderId', 'encryption', 'encryptedMeta', 'encryptedKey'],
    orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'DESCENDING' }],
    limit: Math.min(Number(notes) || 200, 300),
  })

  const out = []
  for (const doc of docs) {
    const meta = isEncryptedDoc(doc)
      ? await decryptNoteMetaDoc(db, doc)
      : { title: doc.data.title ?? '', tags: doc.data.tags ?? [], locked: false }
    if (meta.locked) continue
    if (wantedTag && !meta.tags.includes(wantedTag)) continue
    let body
    try {
      body = await readNoteBody(db, doc)
    } catch (error) {
      if (error instanceof AgentError && error.code === 'E_LOCKED') continue
      throw error
    }
    const lines = body.split('\n')
    if (!needle) {
      out.push(`${shortId(doc.id)}: ${meta.title}`)
      if (out.length >= limit) return out.join('\n')
      continue
    }
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(needle)) continue
      if (context > 0) {
        const from = Math.max(0, i - context)
        const to = Math.min(lines.length, i + context + 1)
        out.push(`${shortId(doc.id)}:${i + 1}: ${lines.slice(from, to).join(' ⏎ ')}`)
      } else {
        out.push(`${shortId(doc.id)}:${i + 1}: ${lines[i].trim()}`)
      }
      if (out.length >= limit) return out.join('\n')
    }
  }
  return out.join('\n')
}
