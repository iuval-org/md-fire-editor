import { auth } from '../firebase'
import { proxyEnabled } from './proxy'
import { ProxyError, ProxyRejection, isProxyRejection, isQuotaState } from './quotaWall'
import { t } from '../i18n/index.ts'
import { MAX_ATTACHMENT_BYTES, isImagePath, mimeForPath } from './attachmentTypes'
import { safeFileName } from './export'
import type { VaultAttachment } from './vault'

export * from './attachmentTypes'

const base = ((import.meta.env.VITE_PROXY_URL as string | undefined) ?? '').replace(/\/+$/, '')

export interface AttachmentMeta {
  hash: string
  name: string
  contentType: string
  bytes: number
  url: string
  deduplicated?: boolean
  storageBytes?: number
  storageLimit?: number
}

const PROXY_ATTACHMENT_PATH = /^(?:\/api)?\/v1\/notes\/[^/]+\/attachments\/[0-9a-f]{64}$/

/** The only origin that may receive the reader's ID token. */
function proxyOrigin(): string | null {
  const page = typeof location === 'undefined' ? undefined : location.href
  try {
    return new URL(base || '/', page).origin
  } catch {
    return null
  }
}

/**
 * True only for attachments served by *our* proxy: a root-relative path, or an
 * absolute URL on the configured origin. A note body is written by other people,
 * so a look-alike URL on any other host is an ordinary external link and must
 * never be fetched with the reader's token.
 */
export function isProxyAttachmentUrl(src: string): boolean {
  if (PROXY_ATTACHMENT_PATH.test(src)) return true
  if (!/^https?:\/\//i.test(src)) return false
  try {
    const url = new URL(src)
    return (
      url.origin === proxyOrigin() &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      PROXY_ATTACHMENT_PATH.test(url.pathname)
    )
  } catch {
    return false
  }
}

/** `scheme:` or protocol-relative: a link to somewhere else, not to the vault. */
const EXTERNAL_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

/**
 * Normalizes a markdown link target for matching against vault attachment paths
 * and basenames (handles `./` prefixes and percent-encoding).
 */
function targetCandidates(raw: string): string[] {
  const cleaned = raw.trim().replace(/^\.\//, '')
  // An absolute URL names a place on the web, never a file in the vault: its
  // basename (`https://x/logo.png`) must not match an attachment `logo.png`.
  if (EXTERNAL_TARGET.test(cleaned)) return []
  const out = [cleaned]
  const base = cleaned.split('/').pop() ?? cleaned
  if (base !== cleaned) out.push(base)
  try {
    const decoded = decodeURIComponent(cleaned)
    if (decoded !== cleaned) {
      out.push(decoded)
      const decodedBase = decoded.split('/').pop() ?? decoded
      if (decodedBase !== decoded) out.push(decodedBase)
    }
  } catch {
    /* invalid percent-encoding */
  }
  return out
}

/**
 * Returns the subset of `attachments` (identified by `path`) referenced by
 * `markdown` via Obsidian `![[target]]` embeds or Markdown links/images.
 */
export function findReferencedAttachments<T extends { path: string; name: string }>(
  markdown: string,
  attachments: readonly T[]
): T[] {
  if (!markdown || attachments.length === 0) return []
  const matchedKeys = new Set<string>()

  // ![[image.png]] or ![[folder/image.png|alt]]
  const embedRe = /!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = embedRe.exec(markdown)) !== null) {
    for (const key of targetCandidates(m[1])) matchedKeys.add(key)
  }

  // ![alt](path) or [label](path)
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g
  while ((m = linkRe.exec(markdown)) !== null) {
    for (const key of targetCandidates(m[1])) matchedKeys.add(key)
  }

  if (matchedKeys.size === 0) return []
  return attachments.filter((att) => {
    const normalizedPath = att.path.trim().replace(/^\.\//, '')
    return matchedKeys.has(normalizedPath) || matchedKeys.has(att.name)
  })
}

/**
 * Formats an uploaded attachment as standard Markdown:
 * images as `![name](url)`, other binaries (PDFs) as `[name](url)`.
 */
export function attachmentMarkdown(att: Pick<AttachmentMeta, 'name' | 'url' | 'contentType'>): string {
  const label = att.name.replace(/[[\]]/g, '')
  const isImage = att.contentType.startsWith('image/') || isImagePath(att.name)
  return isImage ? `![${label}](${att.url})` : `[${label}](${att.url})`
}

function apiUrlFor(path: string): string {
  if (/^https?:\/\//.test(path)) return path
  if (path.startsWith('/api/') && base === '') return path
  const normalized = path.startsWith('/api/') ? path.slice(4) : path
  return `${base}${normalized}`
}

async function authHeader(): Promise<string> {
  const user = auth?.currentUser
  if (!user) throw new Error(t('error.firebaseNotConfigured'))
  const token = await user.getIdToken()
  return `Bearer ${token}`
}

/** The single authenticated read. Refuses anything that is not our proxy. */
async function fetchProxyAttachment(src: string): Promise<Response> {
  if (!isProxyAttachmentUrl(src)) throw new Error('not a proxy attachment URL')
  return fetch(apiUrlFor(src), { headers: { Authorization: await authHeader() } })
}

export async function uploadAttachment(
  noteId: string,
  file: Blob & { name?: string }
): Promise<AttachmentMeta> {
  if (!proxyEnabled) {
    throw new ProxyError('Attachments require the proxy server', 503)
  }
  const name = file.name || (file.type?.startsWith('image/') ? `image.${file.type.split('/')[1] || 'png'}` : 'attachment')
  // The server refuses it anyway: do not send 40 MB up a phone line to learn that.
  if (file.size > MAX_ATTACHMENT_BYTES) throw new ProxyError('attachment-too-large', 413)
  const contentType = file.type || mimeForPath(name)
  const response = await fetch(
    `${base}/v1/notes/${encodeURIComponent(noteId)}/attachments`,
    {
      method: 'POST',
      headers: {
        Authorization: await authHeader(),
        'Content-Type': contentType,
        'X-Attachment-Name': encodeURIComponent(name),
      },
      body: file,
    }
  )

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      state?: unknown
      error?: string
      renewsAt?: string
      allowance?: { renewsAt?: string }
    }
    if (response.status === 402) {
      const state = isQuotaState(body.state) ? body.state : 'storage-over'
      const renewsAt = body.renewsAt ?? body.allowance?.renewsAt ?? null
      throw new ProxyRejection(t('error.storageOver'), state, renewsAt)
    }
    if (response.status === 403) throw new ProxyError(t('error.noPermissionEdit'), 403)
    throw new ProxyError(body.error ?? `proxy ${response.status}`, response.status)
  }

  return (await response.json()) as AttachmentMeta
}

export async function listNoteAttachments(noteId: string): Promise<AttachmentMeta[]> {
  if (!proxyEnabled) return []
  const response = await fetch(
    `${base}/v1/notes/${encodeURIComponent(noteId)}/attachments`,
    {
      headers: { Authorization: await authHeader() },
    }
  )
  // An empty list and a failed one are different facts: an export that treats
  // them alike drops files without saying so.
  if (!response.ok) throw new ProxyError(`proxy ${response.status}`, response.status)
  const data = (await response.json()) as { attachments?: AttachmentMeta[] }
  return data.attachments ?? []
}

export async function downloadAttachmentBytes(url: string): Promise<Uint8Array | null> {
  const response = await fetchProxyAttachment(url)
  if (!response.ok) return null
  return new Uint8Array(await response.arrayBuffer())
}

export async function deleteAttachment(noteId: string, hash: string): Promise<boolean> {
  if (!proxyEnabled) return false
  const response = await fetch(
    `${base}/v1/notes/${encodeURIComponent(noteId)}/attachments/${encodeURIComponent(hash)}`,
    {
      method: 'DELETE',
      headers: { Authorization: await authHeader() },
    }
  )
  return response.ok
}

const blobUrlCache = new Map<string, string>()

/**
 * Resolves a proxy attachment URL into an object `blob:` URL so `<img>` tags
 * can render authenticated attachments without exposing bearer tokens in URLs.
 */
export async function resolveAttachmentObjectUrl(src: string): Promise<string | null> {
  if (!isProxyAttachmentUrl(src)) return src
  const cached = blobUrlCache.get(src)
  if (cached) return cached
  try {
    const response = await fetchProxyAttachment(src)
    if (!response.ok) return null
    const blob = await response.blob()
    const objectUrl = URL.createObjectURL(blob)
    blobUrlCache.set(src, objectUrl)
    return objectUrl
  } catch {
    return null
  }
}

/**
 * Builds a markdown link rewrite map from uploaded attachments keyed by
 * normalized vault path. Bare basenames are only added when unique across
 * `allAttachments` so same-basename files in different folders never overwrite
 * each other (last-wins).
 */
export function buildAttachmentLinkMap(
  uploaded: ReadonlyArray<{ path: string; name: string; url: string }>,
  allAttachments: ReadonlyArray<{ path: string; name: string }> = uploaded
): Map<string, string> {
  const nameCounts = new Map<string, number>()
  for (const att of allAttachments) {
    nameCounts.set(att.name, (nameCounts.get(att.name) ?? 0) + 1)
  }
  const linkMap = new Map<string, string>()
  for (const att of uploaded) {
    linkMap.set(att.path, att.url)
    if (nameCounts.get(att.name) === 1 && !linkMap.has(att.name)) {
      linkMap.set(att.name, att.url)
    }
  }
  return linkMap
}

/** A path as a Markdown link target: spaces and parentheses would end the link. */
function markdownTarget(path: string): string {
  return encodeURI(path).replace(/[()?#]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)
}

export interface ExportedAttachments {
  attachments: VaultAttachment[]
  /** Proxy URL → link target inside the exported vault. */
  links: Map<string, string>
  /** Attachments the ZIP is missing, so the export can say so. */
  missing: number
}

/**
 * Downloads every attachment of `notes` for a vault export. A failure never
 * aborts the export, but it is counted: the note keeps its live link and the
 * reader has to know the file is not in the ZIP.
 */
export async function collectExportAttachments(
  notes: ReadonlyArray<{ id: string; markdown: string }>,
  io: {
    list: (noteId: string) => Promise<AttachmentMeta[]>
    download: (url: string) => Promise<Uint8Array | null>
  } = { list: listNoteAttachments, download: downloadAttachmentBytes }
): Promise<ExportedAttachments> {
  const attachments: VaultAttachment[] = []
  const links = new Map<string, string>()
  const hashByPath = new Map<string, string>()
  let missing = 0

  for (const note of notes) {
    let list: AttachmentMeta[]
    try {
      list = await io.list(note.id)
    } catch {
      // Unknown how many it had: count the ones its text links, at least one.
      const linked = note.markdown.match(/\/v1\/notes\/[^/\s)]+\/attachments\/[0-9a-f]{64}/g)
      missing += Math.max(1, new Set(linked).size)
      continue
    }
    for (const att of list) {
      if (links.has(att.url)) continue
      let path = `attachments/${safeFileName(att.name, att.hash.slice(0, 12))}`
      const taken = hashByPath.get(path.toLowerCase())
      if (taken !== undefined && taken !== att.hash) {
        const dot = path.lastIndexOf('.')
        const suffix = `-${att.hash.slice(0, 8)}`
        path =
          dot > 'attachments/'.length
            ? `${path.slice(0, dot)}${suffix}${path.slice(dot)}`
            : `${path}${suffix}`
      }
      // The same file linked from two notes is stored once.
      if (hashByPath.get(path.toLowerCase()) !== att.hash) {
        const bytes = await io.download(att.url).catch(() => null)
        if (!bytes) {
          missing += 1
          continue
        }
        hashByPath.set(path.toLowerCase(), att.hash)
        attachments.push({ path, name: att.name, contentType: att.contentType, bytes })
      }
      links.set(att.url, markdownTarget(path))
    }
  }
  return { attachments, links, missing }
}

export interface ImportedAttachments {
  /** Vault paths of the files the note still lacks (or still links locally). */
  failed: string[]
  /** The plan wall's sentence, when that is why an upload was refused. */
  wall: string | null
}

/**
 * Uploads the attachments a just-imported note references and points its
 * markdown at them. Nothing here throws: every file that did not make it all the
 * way — not read, not uploaded, or uploaded but not linked because the rewrite
 * could not be saved — comes back in `failed`.
 */
export async function importNoteAttachments(input: {
  noteId: string
  markdown: string
  referenced: ReadonlyArray<{ path: string; name: string }>
  /** Every attachment in the vault: a repeated basename is ambiguous. */
  all: ReadonlyArray<{ path: string; name: string }>
  read: AsyncIterable<VaultAttachment>
  rewrite: (markdown: string, links: Map<string, string>) => string
  save: (markdown: string) => Promise<void>
  upload?: typeof uploadAttachment
}): Promise<ImportedAttachments> {
  const { noteId, markdown, referenced, all, read, rewrite, save, upload = uploadAttachment } = input
  const uploaded: { path: string; name: string; url: string }[] = []
  let wall: string | null = null
  try {
    for await (const att of read) {
      try {
        const blob = new Blob([new Uint8Array(att.bytes)], { type: att.contentType })
        const { url } = await upload(noteId, Object.assign(blob, { name: att.name }))
        uploaded.push({ path: att.path, name: att.name, url })
      } catch (error) {
        if (isProxyRejection(error)) wall = error.message
      }
    }
  } catch {
    // The archive itself could not be read: what is left counts as failed.
  }
  const done = new Set(uploaded.map((att) => att.path))
  const failed = referenced.filter((att) => !done.has(att.path)).map((att) => att.path)
  const next = rewrite(markdown, buildAttachmentLinkMap(uploaded, all))
  if (next !== markdown) {
    try {
      await save(next)
    } catch (error) {
      if (isProxyRejection(error)) wall = error.message
      failed.push(...done)
    }
  }
  return { failed, wall }
}

/** Why an upload did not happen, in words the person can act on. */
export function uploadErrorMessage(error: unknown, fileName: string): string {
  // The walls and the permission refusal already carry their own sentence.
  if (isProxyRejection(error)) return error.message
  if (error instanceof ProxyError) {
    if (error.status === 403) return error.message
    if (error.status === 413) return t('error.attachmentTooLarge', { name: fileName })
  }
  return t('error.attachmentUploadFailed', { name: fileName })
}

const SAFE_OPEN_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'application/pdf',
])

export async function openProxyAttachment(src: string): Promise<boolean> {
  if (!isProxyAttachmentUrl(src)) return false
  try {
    const response = await fetchProxyAttachment(src)
    if (!response.ok) return false
    const blob = await response.blob()
    const rawType = (blob.type || response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
    // Active content like image/svg+xml must never open top-level in the app
    // origin where blob: URLs ignore the proxy CSP.
    const safeBlob = SAFE_OPEN_TYPES.has(rawType)
      ? blob
      : new Blob([blob], { type: 'application/octet-stream' })
    const objectUrl = URL.createObjectURL(safeBlob)
    window.open(objectUrl, '_blank', 'noopener,noreferrer')
    return true
  } catch {
    return false
  }
}

export function clearAttachmentCache(): void {
  for (const url of blobUrlCache.values()) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      /* ignore */
    }
  }
  blobUrlCache.clear()
}
