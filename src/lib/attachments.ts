import { auth } from '../firebase'
import { proxyEnabled } from './proxy'
import { ProxyError, ProxyRejection, isQuotaState } from './quotaWall'
import { t } from '../i18n/index.ts'

/** 10 MB per attachment (mirrors `server/src/attachments.mjs`). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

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

export const ATTACHMENT_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'bmp',
  'ico',
  'pdf',
])

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'bmp',
  'ico',
])

export const EXTENSION_TO_MIME: Record<string, string> = {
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

export function extensionOf(path: string): string {
  const name = path.split('/').pop() ?? path
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot + 1).toLowerCase()
}

export function isAttachmentPath(path: string): boolean {
  return ATTACHMENT_EXTENSIONS.has(extensionOf(path))
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path))
}

export function mimeForPath(path: string): string {
  return EXTENSION_TO_MIME[extensionOf(path)] ?? 'application/octet-stream'
}

export function isSupportedAttachmentFile(file: { name?: string; type?: string }): boolean {
  if (file.type?.startsWith('image/') || file.type === 'application/pdf') return true
  if (file.name && isAttachmentPath(file.name)) return true
  return false
}

export function isImageFile(file: { name?: string; type?: string }): boolean {
  if (file.type?.startsWith('image/')) return true
  if (file.name && isImagePath(file.name)) return true
  return false
}

const PROXY_ATTACHMENT_URL = /^(?:https?:\/\/[^/]+)?(?:\/api)?\/v1\/notes\/([^/]+)\/attachments\/([0-9a-f]{64})$/

export function isProxyAttachmentUrl(src: string): boolean {
  return PROXY_ATTACHMENT_URL.test(src)
}

/**
 * Normalizes a markdown link target for matching against vault attachment paths
 * and basenames (handles `./` prefixes and percent-encoding).
 */
function targetCandidates(raw: string): string[] {
  const cleaned = raw.trim().replace(/^\.\//, '')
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

export async function uploadAttachment(
  noteId: string,
  file: Blob & { name?: string }
): Promise<AttachmentMeta> {
  if (!proxyEnabled) {
    throw new ProxyError('Attachments require the proxy server', 503)
  }
  const name = file.name || (file.type?.startsWith('image/') ? `image.${file.type.split('/')[1] || 'png'}` : 'attachment')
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
  if (!response.ok) return []
  const data = (await response.json()) as { attachments?: AttachmentMeta[] }
  return data.attachments ?? []
}

export async function downloadAttachmentBytes(url: string): Promise<Uint8Array | null> {
  const response = await fetch(apiUrlFor(url), {
    headers: { Authorization: await authHeader() },
  })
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
    const response = await fetch(apiUrlFor(src), {
      headers: { Authorization: await authHeader() },
    })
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
    const response = await fetch(apiUrlFor(src), {
      headers: { Authorization: await authHeader() },
    })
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
