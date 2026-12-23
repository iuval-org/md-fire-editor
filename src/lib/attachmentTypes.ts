/**
 * What counts as an attachment: size cap, extensions and MIME types.
 *
 * Pure on purpose (no Firebase, no proxy): the vault reader needs these to plan
 * a ZIP and must not initialise an auth client to do it.
 */

/** 10 MB per attachment (mirrors `server/src/attachments.mjs`). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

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
