import { t } from '../i18n/index.ts'
import type { Folder, Note } from './notes'
import { MAX_CANVAS_CHARS, parseCanvas, serializeCanvas } from './canvas/model'
import { resolveCanvasFile, type CanvasFileRef } from './canvas/files'
import { noteToMarkdown, safeFileName, zipStoredBlob, type ZipEntry } from './export'
import { unzipEach, zipEntryInfos } from './unzip'
import {
  MAX_ATTACHMENT_BYTES,
  isAttachmentPath,
  mimeForPath,
} from './attachmentTypes'

/**
 * Obsidian vault <-> FireMD.
 *
 * A vault is a folder of `.md` files plus a `.obsidian/` config directory.
 * FireMD folders are one level deep, so importing a nested vault flattens it:
 * the first path segment becomes the folder, deeper segments stay in the file
 * name. Attachments (images, PDFs) are not supported yet — they are reported,
 * never silently dropped.
 */

const IGNORED_PREFIXES = ['.obsidian/', '.trash/', '.git/', '.firemd/', '.stfolder/']
const MAX_NAME_LENGTH = 120
const MAX_MARKDOWN_BYTES = 250_000
const OBSIDIAN_MINIMAL_APP_JSON = '{}\n'

export interface VaultEntry {
  path: string
  folder: string | null
  title: string
  markdown: string
  /** `.canvas` files are notes whose body is JSON Canvas, not markdown. */
  kind?: 'canvas'
}

export interface VaultAttachment {
  path: string
  name: string
  contentType: string
  bytes: Uint8Array
}

export interface VaultImport {
  entries: VaultEntry[]
  attachments: VaultAttachment[]
  skipped: { path: string; reason: 'attachment' | 'too-large' | 'not-markdown' | 'junk' }[]
  /** Wrapper directories that were stripped, outermost first. */
  roots: string[]
}

/** AppleDouble files: macOS resource forks that ZIPs carry next to every file. */
function isAppleDouble(path: string, bytes: Uint8Array): boolean {
  const name = path.split('/').pop() ?? ''
  if (name.startsWith('._')) return true
  // 00 05 16 07 followed by "Mac OS X" is the AppleDouble magic.
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x05 && bytes[2] === 0x16 && bytes[3] === 0x07) {
    return true
  }
  // Reject anything that NUL-terminates early: markdown is UTF-8 text.
  const head = bytes.subarray(0, 64)
  return head.includes(0)
}

/**
 * Removes repeated wrapper directories. A vault zipped from its parent — or
 * zipped twice — arrives as `ObsidianVault/ObsidianVault/…`, which would
 * otherwise turn the vault name into a folder and flatten everything below it.
 */
export function stripWrapperRoots(paths: string[]): { paths: string[]; stripped: string[] } {
  let current = [...paths]
  const stripped: string[] = []

  for (let pass = 0; pass < 4; pass++) {
    if (current.length === 0) break
    const roots = new Set(current.map((path) => path.split('/')[0]))
    if (roots.size !== 1) break
    if (!current.every((path) => path.split('/').length > 1)) break

    const without = current.map((path) => path.split('/').slice(1).join('/'))
    // Do not erase the only folder level: keep it when everything would end up flat.
    if (without.every((path) => !path.includes('/'))) break

    stripped.push(Array.from(roots)[0])
    current = without
  }

  return { paths: current, stripped }
}

function folderPath(relativePath: string): string | null {
  const segments = relativePath.split('/')
  if (segments.length < 2) return null
  return segments
    .slice(0, -1)
    // macOS writes decomposed (NFD) names; normalizing avoids two folders that
    // look identical but differ by bytes.
    .map((segment) => safeFileName(segment.normalize('NFC'), t('app.folderFile')))
    .join('/')
    .slice(0, MAX_NAME_LENGTH)
}

function titleFromPath(path: string): string {
  const name = path.split('/').pop() ?? path
  return name.replace(/\.md$/i, '')
}

export function titleFromMarkdown(markdown: string, fallback: string): string {
  const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim()
  return (heading || fallback).slice(0, 300) || t('app.untitled')
}

export interface PlannedNote {
  /** Path exactly as the ZIP stores it (the key pass 2 matches on). */
  source: string
  /** Path with the wrapper folder already stripped. */
  path: string
  folder: string | null
  /** Title from the path, until the body is read. */
  title: string
  kind?: 'canvas'
}

export interface PlannedAttachment {
  /** Path exactly as the ZIP stores it. */
  source: string
  /** Path with the wrapper folder already stripped. */
  path: string
  name: string
  contentType: string
  size: number
}

export interface VaultPlan {
  notes: PlannedNote[]
  attachments: PlannedAttachment[]
  /** Populated while reading: junk/attachment/too-large are known up front. */
  skipped: VaultImport['skipped']
  /** Wrapper directories that were stripped, outermost first. */
  roots: string[]
}

/**
 * Pass 1 of an import: which notes, in which folder, and what to report.
 *
 * Only the ZIP's central directory is read (names and sizes), so the whole plan
 * for a vault costs a few hundred KB instead of the vault itself. The bodies are
 * read in pass 2 (`streamVaultNotes`), one at a time.
 */
export function planVault(zipBytes: Uint8Array): VaultPlan {
  const skipped: VaultImport['skipped'] = []
  const candidates: { path: string; size: number }[] = []
  const attachmentCandidates: { path: string; size: number }[] = []

  for (const info of zipEntryInfos(zipBytes)) {
    const path = info.path.replace(/\\/g, '/')
    const segments = path.split('/')

    // macOS resource forks and the `__MACOSX` tree (also when nested inside the
    // vault by a double zip): never notes, always noise.
    if (
      segments.includes('__MACOSX') ||
      path.startsWith('__MACOSX/') ||
      segments.some((segment) => segment.startsWith('._'))
    ) {
      skipped.push({ path, reason: 'junk' })
      continue
    }
    if (IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix))) continue
    if (segments.some((segment) => segment.startsWith('.'))) continue

    const isMarkdown = /\.(md|markdown)$/i.test(path)
    // Canvases are vault files too: a vault that arrives with its `.canvas`
    // files must land them as canvas notes, not as "adjuntos omitidos".
    const isCanvas = /\.canvas$/i.test(path)
    if (!isMarkdown && !isCanvas) {
      if (isAttachmentPath(path)) {
        if (info.size > MAX_ATTACHMENT_BYTES) {
          skipped.push({ path, reason: 'too-large' })
        } else {
          attachmentCandidates.push({ path, size: info.size })
        }
        continue
      }
      skipped.push({ path, reason: 'attachment' })
      continue
    }
    if (info.size > (isCanvas ? MAX_CANVAS_CHARS : MAX_MARKDOWN_BYTES)) {
      skipped.push({ path, reason: 'too-large' })
      continue
    }
    candidates.push({ path, size: info.size })
  }

  const allPaths = [
    ...candidates.map((candidate) => candidate.path),
    ...attachmentCandidates.map((candidate) => candidate.path),
  ]
  const { paths: strippedAll, stripped } = stripWrapperRoots(allPaths)
  const paths = strippedAll.slice(0, candidates.length)
  const attachmentPaths = strippedAll.slice(candidates.length)

  return {
    notes: paths.map((relative, index) => ({
      source: candidates[index].path,
      path: relative,
      folder: folderPath(relative),
      title: titleFromPath(relative).replace(/\.canvas$/i, ''),
      ...(/\.canvas$/i.test(relative) ? { kind: 'canvas' as const } : {}),
    })),
    attachments: attachmentPaths.map((relative, index) => {
      const name = relative.split('/').pop() ?? relative
      return {
        source: attachmentCandidates[index].path,
        path: relative,
        name,
        contentType: mimeForPath(name),
        size: attachmentCandidates[index].size,
      }
    }),
    skipped,
    roots: stripped,
  }
}

/**
 * Pass 2: the note bodies, one at a time.
 *
 * The caller writes each note and drops it; the decoded markdown never lives
 * beside every other note of the vault. `plan.skipped` grows as AppleDouble
 * resource forks are recognised (that check needs the bytes).
 */
export async function* streamVaultNotes(
  zipBytes: Uint8Array,
  plan: VaultPlan
): AsyncGenerator<VaultEntry> {
  const decoder = new TextDecoder()
  const byPath = new Map(plan.notes.map((note) => [note.source, note]))
  const taken = new Set<string>()

  for await (const file of unzipEach(zipBytes, { want: (path) => byPath.has(path.replace(/\\/g, '/')) })) {
    const path = file.path.replace(/\\/g, '/')
    const planned = byPath.get(path)
    if (!planned || taken.has(path)) continue
    if (isAppleDouble(path, file.bytes)) {
      plan.skipped.push({ path, reason: 'junk' })
      continue
    }
    taken.add(path)
    const markdown = decoder.decode(file.bytes)
    if (planned.kind === 'canvas') {
      // Verbatim: the file belongs to Obsidian and must survive the trip.
      yield {
        path: planned.path,
        folder: planned.folder,
        title: planned.title,
        markdown,
        kind: 'canvas',
      }
      continue
    }
    yield {
      path: planned.path,
      folder: planned.folder,
      title: titleFromMarkdown(markdown, planned.title),
      markdown,
    }
  }
}

/**
 * Pass 2 (attachments): binary attachments, one at a time.
 *
 * `sources` narrows it to some entries (their `PlannedAttachment.source`), and
 * only those are inflated: an import asks for one note's files, uploads them and
 * lets them go, so a vault of photos never sits in memory whole.
 */
export async function* streamVaultAttachments(
  zipBytes: Uint8Array,
  plan: VaultPlan,
  sources?: ReadonlySet<string>
): AsyncGenerator<VaultAttachment> {
  const wanted = sources
    ? plan.attachments.filter((att) => sources.has(att.source))
    : plan.attachments
  if (wanted.length === 0) return
  const byPath = new Map(wanted.map((att) => [att.source, att]))
  const taken = new Set<string>()

  for await (const file of unzipEach(zipBytes, { want: (path) => byPath.has(path.replace(/\\/g, '/')) })) {
    const path = file.path.replace(/\\/g, '/')
    const planned = byPath.get(path)
    if (!planned || taken.has(path)) continue
    taken.add(path)
    yield {
      path: planned.path,
      name: planned.name,
      contentType: planned.contentType,
      bytes: file.bytes,
    }
  }
}

/**
 * Rewrites Obsidian `![[file.ext]]` embeds and Markdown `![alt](target)` /
 * `[label](target)` attachment links using a path/name → target URL map.
 */
export function rewriteAttachmentLinks(
  markdown: string,
  mapping: Map<string, string>
): string {
  if (mapping.size === 0 || !markdown) return markdown

  const resolve = (raw: string): string | undefined => {
    const cleaned = raw.trim().replace(/^\.\//, '')
    // A URL on the web is not a vault file, whatever its basename is.
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return undefined
    if (mapping.has(cleaned)) return mapping.get(cleaned)
    const base = cleaned.split('/').pop() ?? cleaned
    if (mapping.has(base)) return mapping.get(base)
    try {
      const decoded = decodeURIComponent(cleaned)
      if (mapping.has(decoded)) return mapping.get(decoded)
      const decodedBase = decoded.split('/').pop() ?? decoded
      if (mapping.has(decodedBase)) return mapping.get(decodedBase)
    } catch {
      /* invalid percent-encoding */
    }
    return undefined
  }

  // ![[image.png]] or ![[folder/image.png|alt]]
  let out = markdown.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (full, target, alias) => {
    const mapped = resolve(target)
    if (!mapped) return full
    const label = (alias ?? target.split('/').pop() ?? target).trim()
    return `![${label}](${mapped})`
  })

  // ![alt](path) or [label](path)
  out = out.replace(/(!?\[[^\]]*\])\(([^)]+)\)/g, (full, labelPart, href) => {
    const mapped = resolve(href)
    if (!mapped) return full
    return `${labelPart}(${mapped})`
  })

  return out
}

/** Reads a whole vault at once. Prefer plan + stream when importing. */
export async function readVault(zipBytes: Uint8Array): Promise<VaultImport> {
  const plan = planVault(zipBytes)
  const entries: VaultEntry[] = []
  for await (const entry of streamVaultNotes(zipBytes, plan)) entries.push(entry)
  const attachments: VaultAttachment[] = []
  for await (const attachment of streamVaultAttachments(zipBytes, plan)) attachments.push(attachment)
  return { entries, attachments, skipped: plan.skipped, roots: plan.roots }
}

export interface VaultExport {
  /** The ZIP itself, ready for `download`: no assembled copy in memory. */
  blob: Blob
  fileName: string
  notes: number
  folders: number
}

/** Builds a ZIP Obsidian can open directly: notes in folders + `.obsidian/`. */
/** A canvas note's body with `file` cards pointing at the current vault paths. */
function canvasForExport(note: Note, refs: CanvasFileRef[]): string {
  const text = note.markdown ?? ''
  try {
    const parsed = parseCanvas(text).canvas
    const nodes = parsed.nodes.map((node) => {
      if (node.type !== 'file' || !node.file) return node
      const resolved = resolveCanvasFile(refs, node.file)
      return resolved ? { ...node, file: resolved.path } : node
    })
    return serializeCanvas({ nodes, edges: parsed.edges })
  } catch {
    // A body that does not parse is still the user's file: hand it back as is
    // instead of replacing it with an empty canvas.
    return text
  }
}

export function buildVault(
  notes: Note[],
  folders: Folder[],
  now = new Date(),
  attachments: VaultAttachment[] = []
): VaultExport {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const pathOf = (id: string): string => {
    const chain: string[] = []
    let cursor = byId.get(id)
    let guard = 0
    while (cursor && guard++ < 32) {
      chain.unshift(safeFileName(cursor.name, 'carpeta'))
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    return chain.join('/')
  }
  const folderName = new Map(folders.map((f) => [f.id, pathOf(f.id)]))
  const used = new Set<string>()
  const files: ZipEntry[] = [{ name: '.obsidian/app.json', content: OBSIDIAN_MINIMAL_APP_JSON }]

  const ordered = [...notes].sort((a, b) => (a.title || '').localeCompare(b.title || ''))
  // `file` cards carry vault paths: export rewrites them to where the note is
  // now, which is what Obsidian does when a file moves.
  const refs: CanvasFileRef[] = ordered
    .filter((note) => note.kind !== 'canvas')
    .map((note) => ({
      id: note.id,
      title: note.title,
      path: `${note.folderId ? `${folderName.get(note.folderId) ?? t('app.folderFile')}/` : ''}${safeFileName(note.title)}.md`,
    }))

  for (const note of ordered) {
    const dir = note.folderId ? `${folderName.get(note.folderId) ?? t('app.folderFile')}/` : ''
    const base = safeFileName(note.title)
    const extension = note.kind === 'canvas' ? '.canvas' : '.md'
    let name = `${dir}${base}${extension}`
    let counter = 2
    while (used.has(name.toLowerCase())) {
      name = `${dir}${base} ${counter}${extension}`
      counter++
    }
    used.add(name.toLowerCase())
    if (note.kind === 'canvas') {
      files.push({ name, content: canvasForExport(note, refs) })
    } else {
      files.push({ name, content: noteToMarkdown(note) })
    }
  }

  for (const att of attachments) {
    const normalized = att.path.replace(/^\/+/, '')
    if (!normalized || used.has(normalized.toLowerCase())) continue
    used.add(normalized.toLowerCase())
    files.push({ name: normalized, content: att.bytes })
  }

  return {
    blob: zipStoredBlob(files, now),
    fileName: `firemd-vault-${now.toISOString().slice(0, 10)}.zip`,
    notes: notes.length,
    folders: new Set(notes.map((n) => n.folderId).filter(Boolean)).size,
  }
}
