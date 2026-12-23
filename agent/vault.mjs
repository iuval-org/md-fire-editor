// Vault sync: mirror the notes as .md files on disk (Obsidian-compatible).
//
// Local-first, but the server stays authoritative: every push carries the etag
// the file had when it was pulled, so a stale file can never overwrite a newer
// remote edit — it becomes a `<name>.conflicto-YYYYMMDDhhmm.md` next to it.

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { AgentError, listNotes, readNote, replaceNote, resolveFolder, resolveNote } from './core.mjs'

const MANIFEST = '.firemd/manifest.json'
// A conflict copy is local work kept out of the way. Pushing it back would
// upload a duplicate note on the next run, so it is never treated as a note.
const CONFLICT_FILE = /\.conflicto-\d{12}\.(md|canvas)$/i
// `listNotes` returns at most 200 notes. Pulling a page that size cannot prove
// which notes are missing, so `--prune` has to stay off for it.
const LISTING_CAP = 200
// The app used to be called mdfire. A vault synced before the rename has its
// manifest one directory over; reading it means the next push still recognises
// the files it already uploaded instead of re-creating them as duplicates.
const LEGACY_MANIFEST = '.mdfire/manifest.json'

export function safeName(name, fallback = 'sin-titulo') {
  const clean = String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return clean || fallback
}

export function defaultDir() {
  return join(homedir(), 'firemd-vault')
}

export async function readManifest(dir) {
  for (const path of [MANIFEST, LEGACY_MANIFEST]) {
    try {
      return JSON.parse(await readFile(join(dir, path), 'utf8'))
    } catch {
      // Missing or corrupt: try the next location.
    }
  }
  return { version: 1, files: {} }
}

async function writeManifest(dir, manifest) {
  await mkdir(join(dir, '.firemd'), { recursive: true })
  await writeFile(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
}

async function listMarkdown(dir, base = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await listMarkdown(full, base, out)
    // Canvases are vault files too; anything else is not a note.
    else if (/\.(md|canvas)$/i.test(entry.name) && !CONFLICT_FILE.test(entry.name)) {
      out.push(relative(base, full))
    }
  }
  return out
}

const ATTACHMENT_EXT = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|pdf)$/i
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

export function isAttachmentFile(file) {
  return ATTACHMENT_EXT.test(file)
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function listAttachments(dir, base = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await listAttachments(full, base, out)
    else if (isAttachmentFile(entry.name)) out.push(relative(base, full))
  }
  return out
}

function mimeForFile(file) {
  const ext = file.split('.').pop()?.toLowerCase() ?? ''
  const map = {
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
  return map[ext] ?? 'application/octet-stream'
}

export function safeAttachmentName(name, hash) {
  const fallback = String(hash ?? '').slice(0, 12) || 'attachment'
  const cleaned = safeName(name, fallback)
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) {
    return fallback
  }
  return cleaned
}

function dedupedAttachmentPath(baseName, hash, claimedByHash) {
  const baseRel = join('attachments', baseName)
  const baseKey = baseRel.toLowerCase()
  const existingHash = claimedByHash.get(baseKey)
  if (!existingHash || existingHash === hash) {
    claimedByHash.set(baseKey, hash)
    return baseRel
  }
  const short = String(hash ?? '').slice(0, 8)
  const dot = baseName.lastIndexOf('.')
  const dedupedName =
    dot > 0
      ? `${baseName.slice(0, dot)}-${short}${baseName.slice(dot)}`
      : `${baseName}-${short}`
  const dedupedRel = join('attachments', dedupedName)
  claimedByHash.set(dedupedRel.toLowerCase(), hash)
  return dedupedRel
}

/**
 * Sync binary attachments from the proxy to disk (`attachments/<name>`).
 * Skipped gracefully when the proxy is not configured on `db`.
 */
export async function pullAttachments(db, { dir, notes, manifest, nextManifest, fetchFn = fetch }) {
  const proxyUrl = (db?.proxyUrl ?? process.env.FIREMD_PROXY_URL ?? '').replace(/\/+$/, '')
  const token = db?.idToken ?? null
  nextManifest.attachments = nextManifest.attachments ?? {}
  if (!proxyUrl || !token || !notes.length) {
    // Nothing was looked at, so nothing is forgotten.
    nextManifest.attachments = { ...manifest.attachments, ...nextManifest.attachments }
    return { written: 0, skipped: 0, skippedLocal: 0, conflicts: [], errors: [] }
  }

  const target = resolve(dir)
  let written = 0
  let skipped = 0
  const errors = []
  /** Files with local bytes the cloud does not have: left alone for `push`. */
  const local = new Set()
  /** The subset where the cloud also has something else under that name. */
  const conflicts = new Set()
  const unlisted = new Set()
  const claimedByHash = new Map()
  const headers = { Authorization: `Bearer ${token}` }

  for (const noteId of notes) {
    let res
    try {
      res = await fetchFn(`${proxyUrl}/v1/notes/${encodeURIComponent(noteId)}/attachments`, { headers })
    } catch (err) {
      errors.push(`${noteId}: ${err?.message ?? 'list attachments failed'}`)
      unlisted.add(noteId)
      continue
    }
    if (!res?.ok) {
      errors.push(`${noteId}: ${res?.statusText || 'list attachments failed'}`)
      unlisted.add(noteId)
      continue
    }
    const data = await res.json().catch(() => ({}))
    const list = [...(data.attachments ?? [])].sort((a, b) =>
      String(a.name ?? '').localeCompare(String(b.name ?? '')) || String(a.hash ?? '').localeCompare(String(b.hash ?? ''))
    )
    for (const att of list) {
      const baseName = safeAttachmentName(att.name, att.hash)
      const relPath = dedupedAttachmentPath(baseName, att.hash, claimedByHash)
      const full = resolve(target, relPath)
      if (full === target || !full.startsWith(`${target}${sep}`)) {
        errors.push(`${relPath}: unsafe attachment path`)
        continue
      }

      const already = nextManifest.attachments[relPath]
      if (already?.hash === att.hash) {
        const noteIds = new Set(Array.isArray(already.noteIds) ? already.noteIds : already.noteId ? [already.noteId] : [])
        noteIds.add(noteId)
        already.noteIds = [...noteIds].sort()
        skipped++
        continue
      }

      const prev = manifest.attachments?.[relPath]
      const withNote = (entry) => {
        const ids = Array.isArray(entry.noteIds) ? entry.noteIds : entry.noteId ? [entry.noteId] : []
        return { ...entry, noteIds: [...new Set([...ids, noteId])].sort() }
      }
      let localHash = null
      try {
        localHash = sha256Hex(await readFile(full))
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          // It is there and we cannot tell what it holds: do not write over it.
          errors.push(`${relPath}: ${err?.message ?? 'read failed'}`)
          if (prev) nextManifest.attachments[relPath] = prev
          continue
        }
      }

      if (localHash === att.hash) {
        const info = await stat(full)
        nextManifest.attachments[relPath] = withNote(
          prev?.hash === att.hash
            ? prev
            : { noteId, hash: att.hash, path: relPath, bytes: info.size, mtime: info.mtimeMs }
        )
        skipped++
        continue
      }
      if (localHash !== null && localHash !== prev?.hash) {
        // Unpushed local bytes. The previous entry (if any) stays as it was, so
        // the next push still sees a change; the cloud copy keeps its own hash.
        if (prev) nextManifest.attachments[relPath] = prev
        local.add(relPath)
        if (prev?.hash !== att.hash) conflicts.add(relPath)
        continue
      }

      let dl
      try {
        dl = await fetchFn(`${proxyUrl}/v1/notes/${encodeURIComponent(noteId)}/attachments/${att.hash}`, { headers })
      } catch (err) {
        errors.push(`${relPath}: ${err?.message ?? 'download failed'}`)
        if (prev) nextManifest.attachments[relPath] = prev
        continue
      }
      if (!dl?.ok) {
        errors.push(`${relPath}: ${dl?.statusText || 'download failed'}`)
        if (prev) nextManifest.attachments[relPath] = prev
        continue
      }
      try {
        const buf = Buffer.from(await dl.arrayBuffer())
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, buf)
        const info = await stat(full)
        nextManifest.attachments[relPath] = {
          noteId,
          noteIds: [noteId],
          hash: att.hash,
          path: relPath,
          bytes: buf.length,
          mtime: info.mtimeMs,
        }
        written++
      } catch (err) {
        errors.push(`${relPath}: ${err?.message ?? 'write failed'}`)
      }
    }
  }

  // A note we could not list says nothing about its attachments. Forgetting them
  // would turn every untouched file into a "local edit" on the next pull.
  for (const [relPath, entry] of Object.entries(manifest.attachments ?? {})) {
    const ids = entry?.noteIds ?? [entry?.noteId]
    if (!nextManifest.attachments[relPath] && ids.some((id) => unlisted.has(id))) {
      nextManifest.attachments[relPath] = entry
    }
  }
  return { written, skipped, skippedLocal: local.size, conflicts: [...conflicts], errors }
}

function attachmentTargetKeys(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^\.\//, '').replace(/\\/g, '/')
  // A URL on the web is not a vault file: its basename must not match one.
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return []
  const keys = [cleaned]
  const base = cleaned.split('/').pop() ?? cleaned
  if (base !== cleaned) keys.push(base)
  try {
    const decoded = decodeURIComponent(cleaned)
    if (decoded !== cleaned) {
      keys.push(decoded)
      const decodedBase = decoded.split('/').pop() ?? decoded
      if (decodedBase !== decoded) keys.push(decodedBase)
    }
  } catch {
    // invalid percent-encoding
  }
  return keys
}

function collectReferencedKeys(markdown) {
  const keys = new Set()
  if (!markdown) return keys
  const embedRe = /!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
  let m
  while ((m = embedRe.exec(markdown)) !== null) {
    for (const k of attachmentTargetKeys(m[1])) keys.add(k)
  }
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g
  while ((m = linkRe.exec(markdown)) !== null) {
    for (const k of attachmentTargetKeys(m[1])) keys.add(k)
  }
  return keys
}

/**
 * Push local binary attachments to the proxy, linking each attachment to every
 * manifest note whose markdown references it (content-addressed per owner, so
 * storage is charged once).
 */
export async function pushAttachments(db, { dir, manifest, fetchFn = fetch }) {
  const proxyUrl = (db?.proxyUrl ?? process.env.FIREMD_PROXY_URL ?? '').replace(/\/+$/, '')
  const token = db?.idToken ?? null
  if (!proxyUrl || !token) return { uploaded: 0, unchanged: 0, errors: [] }

  const files = await listAttachments(dir)
  if (files.length === 0) return { uploaded: 0, unchanged: 0, errors: [] }

  const manifestEntries = Object.entries(manifest.files ?? {}).filter(([, entry]) => entry?.id)
  if (manifestEntries.length === 0) return { uploaded: 0, unchanged: 0, errors: [] }

  const noteRefs = []
  for (const [relNote, entry] of manifestEntries) {
    const content = await readFile(join(dir, relNote), 'utf8').catch(() => '')
    const keys = collectReferencedKeys(content)
    if (keys.size > 0) noteRefs.push({ id: entry.id, keys })
  }

  manifest.attachments = manifest.attachments ?? {}
  let uploaded = 0
  let unchanged = 0
  const errors = []

  for (const file of files) {
    const full = join(dir, file)
    const buf = await readFile(full)
    if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) {
      errors.push(`${file}: invalid attachment size`)
      continue
    }
    const normalizedFile = file.replace(/\\/g, '/')
    const baseName = normalizedFile.split('/').pop() ?? normalizedFile
    const targetNoteIds = [...new Set(
      noteRefs
        .filter((n) => n.keys.has(normalizedFile) || n.keys.has(baseName))
        .map((n) => n.id)
    )].sort()
    if (targetNoteIds.length === 0) continue

    const hash = sha256Hex(buf)
    const prev = manifest.attachments[file]
    const prevNoteIds = Array.isArray(prev?.noteIds)
      ? [...prev.noteIds].sort()
      : prev?.noteId
        ? [prev.noteId]
        : []
    const sameLinks =
      prev?.hash === hash &&
      prevNoteIds.length === targetNoteIds.length &&
      prevNoteIds.every((id, i) => id === targetNoteIds[i])
    if (sameLinks) {
      unchanged++
      continue
    }

    const linkedNoteIds = []
    for (const noteId of targetNoteIds) {
      const res = await fetchFn(
        `${proxyUrl}/v1/notes/${encodeURIComponent(noteId)}/attachments`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': mimeForFile(file),
            'X-Attachment-Name': encodeURIComponent(baseName),
          },
          body: buf,
        }
      ).catch((err) => ({ ok: false, statusText: err.message }))
      if (!res?.ok) {
        errors.push(`${file} (${noteId}): ${res?.statusText ?? 'upload failed'}`)
        continue
      }
      linkedNoteIds.push(noteId)
    }

    if (linkedNoteIds.length > 0) {
      const info = await stat(full)
      manifest.attachments[file] = {
        noteId: linkedNoteIds[0],
        noteIds: linkedNoteIds,
        hash,
        path: file,
        bytes: buf.length,
        mtime: info.mtimeMs,
      }
      uploaded++
    }
  }

  return { uploaded, unchanged, errors }
}

/** Cloud → disk. Returns the number of files written. */
export async function pull(db, { dir = defaultDir(), prune = false } = {}) {
  const target = resolve(dir)
  await mkdir(target, { recursive: true })

  // Folder names are needed for the path, and listNotes already resolves them.
  const listing = await listNotes(db, { limit: LISTING_CAP })
  const notes = listing ? listing.split('\n').map((line) => line.split('\t')) : []

  const manifest = await readManifest(target)
  const nextManifest = { version: 1, files: {}, attachments: {} }
  const pruned = []
  let written = 0

  for (const [short, title, , folderName] of notes) {
    const note = await readNote(db, short)
    const folder = folderName && folderName !== '-' ? safeName(folderName) : ''
    const extension = note.kind === 'canvas' ? '.canvas' : '.md'
    const file = join(folder, `${safeName(note.title || title)}${extension}`)
    const full = join(target, file)

    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, note.body)
    // Record the mtime the file has just after writing it: `push` uses it to
    // skip files nobody touched, so pulling and pushing again costs no writes.
    const info = await stat(full)
    nextManifest.files[file] = { id: note.id, etag: note.etag, path: file, mtime: info.mtimeMs }
    written++
  }

  // Keep entries for notes that were not listed (shared with the agent later),
  // unless `--prune` says the note is gone from the cloud. A truncated listing
  // never prunes: those files may belong to notes past the cap.
  const complete = notes.length < LISTING_CAP
  for (const [file, entry] of Object.entries(manifest.files ?? {})) {
    if (nextManifest.files[file]) continue
    if (!prune || !complete) {
      nextManifest.files[file] = entry
      continue
    }
    // The manifest is a file on disk: never follow a path out of the vault.
    const full = resolve(target, file)
    if (full === target || !full.startsWith(`${target}${sep}`)) {
      nextManifest.files[file] = entry
      continue
    }
    try {
      await rm(full, { force: true })
      pruned.push(file)
    } catch {
      // A file we cannot delete is not a file we forget: keep its entry.
      nextManifest.files[file] = entry
    }
  }

  const noteIds = Object.values(nextManifest.files).map((f) => f.id).filter(Boolean)
  const attachments = await pullAttachments(db, {
    dir: target,
    notes: noteIds,
    manifest,
    nextManifest,
  })

  await writeManifest(target, nextManifest)
  return { written, pruned, attachments, dir: target, pruneSkipped: prune && !complete }
}

/** Disk → cloud. Only files the agent can already see are pushed. */
export async function push(db, { dir = defaultDir() } = {}) {
  const target = resolve(dir)
  const manifest = await readManifest(target)
  const files = await listMarkdown(target)
  const result = { updated: 0, unchanged: 0, conflicts: [], created: [], errors: [] }

  for (const file of files) {
    const full = join(target, file)
    const entry = manifest.files?.[file]
    const info = await stat(full)
    const content = await readFile(full, 'utf8')

    const isCanvas = /\.canvas$/i.test(file)
    if (!entry) {
      // A new file can only land inside a folder the agent can write to.
      const segments = file.split('/')
      if (segments.length < 2) {
        result.errors.push(`${file}: creá la nota desde la app (el agente no puede crear notas sueltas)`)
        continue
      }
      try {
        const folder = await resolveFolder(db, segments[0])
        const { createNote } = await import('./core.mjs')
        const created = await createNote(db, {
          title: isCanvas
            ? file.replace(/\.canvas$/i, '').split('/').pop()
            : (content.match(/^#\s+(.+)$/m)?.[1] ?? file.replace(/\.md$/i, '')),
          folder: folder.id,
          body: content,
          kind: isCanvas ? 'canvas' : 'note',
        })
        manifest.files[file] = { id: created.id, etag: null, path: file }
        result.created.push(file)
      } catch (error) {
        result.errors.push(`${file}: ${error.message}`)
      }
      continue
    }

    const stamp = entry.mtime ?? 0
    if (info.mtimeMs <= stamp) {
      result.unchanged++
      continue
    }

    try {
      const note = await replaceNote(db, entry.id, content, {
        etag: entry.etag ?? undefined,
        canvas: isCanvas,
      })
      manifest.files[file] = { id: note.id, etag: note.etag, path: file, mtime: info.mtimeMs }
      result.updated++
    } catch (error) {
      if (error instanceof AgentError && error.code === 'E_ETAG') {
        // Keep the local work: never discard it silently.
        const stampDate = new Date().toISOString().slice(0, 16).replace(/[:T-]/g, '').slice(0, 12)
        const conflictFile = isCanvas
          ? file.replace(/\.canvas$/i, `.conflicto-${stampDate}.canvas`)
          : file.replace(/\.md$/i, `.conflicto-${stampDate}.md`)
        await writeFile(join(target, conflictFile), content)
        result.conflicts.push({ file, conflict: conflictFile })
        continue
      }
      if (error instanceof AgentError && error.code === 'E_QUOTA') {
        await writeManifest(target, manifest)
        throw error
      }
      result.errors.push(`${file}: ${error.message}`)
    }
  }

  const attachments = await pushAttachments(db, { dir: target, manifest })
  await writeManifest(target, manifest)
  return { ...result, attachments }
}
