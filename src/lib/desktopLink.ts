/**
 * Puente entre el sitio y la app de escritorio (FireMD Sync).
 *
 * Google rechaza el OAuth dentro de webviews embebidos, así que la app abre el
 * navegador del sistema en esta página: acá la sesión de Google ya existe y sólo
 * hace falta devolverle el refresh token al puerto local que la app dejó
 * escuchando. Es el patrón de `gh auth login`: loopback + nonce de un solo uso.
 */

export interface DesktopLinkRequest {
  /** Puerto local efímero que abrió la app. */
  port: number
  /** Nonce que la app espera de vuelta; sin él rechaza el handshake. */
  state: string
  /** Optional base64url-encoded 65-byte uncompressed P-256 device public key. */
  pk?: string
}

/** Lee `?desktop=<puerto>&state=<nonce>[&pk=<base64url>]` del query string. */
export function readDesktopLinkParams(search: string): DesktopLinkRequest | null {
  const params = new URLSearchParams(search)
  const rawPort = params.get('desktop')
  const state = params.get('state')
  if (!rawPort || !state) return null
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const pk = params.get('pk') || undefined
  return { port, state, ...(pk ? { pk } : {}) }
}

/** Decode a base64url-encoded 65-byte uncompressed P-256 public key. */
export function decodeDevicePublicKey(pk: string): Uint8Array {
  const padded = pk.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (pk.length % 4)) % 4)
  const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
  if (raw.length !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid device public key')
  }
  return raw
}

/** Short human-comparable fingerprint of a device public key. */
export async function deviceKeyFingerprint(publicKey: Uint8Array): Promise<string> {
  const ab = publicKey.buffer.slice(publicKey.byteOffset, publicKey.byteOffset + publicKey.byteLength) as ArrayBuffer
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', ab))
  const hex = Array.from(digest.subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
}

/** Siempre 127.0.0.1: el servidor de la app escucha sólo en loopback. */
export function handshakeUrl(port: number): string {
  return `http://127.0.0.1:${port}/handshake`
}

/**
 * El refresh token no está en la API pública del SDK, pero el objeto `User` lo
 * guarda en `stsTokenManager` — es justo lo que usa para renovar la sesión. Sin
 * él la app de escritorio tendría que pedir login cada hora.
 */
export function refreshTokenOf(user: unknown): string | null {
  const token = (user as { stsTokenManager?: { refreshToken?: unknown } } | null)?.stsTokenManager
    ?.refreshToken
  return typeof token === 'string' && token.length > 0 ? token : null
}
