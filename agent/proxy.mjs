// Prepaid proxy client for the FireMD CLI & MCP server (Stage E4).
//
// Routes note writes (`body`) and deletes (`DELETE`) through the Cloud Run
// proxy so `config/proxy.enforced == true` can be turned on without breaking
// agents, and so `agentOps` is counted server-side in `allowance` (non-writable
// by clients).

import { randomBytes } from 'node:crypto'

export const DEFAULT_PROXY_URL = 'https://firemd.app/api'

/**
 * Resolves the proxy base URL:
 * - `FIREMD_PROXY_URL` wins when set (an empty string disables the proxy).
 * - Against the Firestore emulator without an explicit URL, stay offline.
 * - Against production, default to `https://firemd.app/api`.
 */
export function resolveProxyUrl(env = process.env) {
  if ('FIREMD_PROXY_URL' in env) {
    return String(env.FIREMD_PROXY_URL ?? '').trim().replace(/\/+$/, '')
  }
  if (env.FIRESTORE_EMULATOR_HOST) return ''
  return DEFAULT_PROXY_URL
}

/** 32-char hex idempotency key accepted by `executeNoteOperation` (`/^[A-Za-z0-9_-]{8,64}$/`). */
export function newOpId() {
  return randomBytes(16).toString('hex')
}

export class ProxyError extends Error {
  constructor(message, { status = 500, code = 'E_PROXY', state = null, renewsAt = null } = {}) {
    super(message)
    this.status = status
    this.code = code
    this.state = state
    this.renewsAt = renewsAt
  }
}

function formatQuotaRejection(data) {
  const state = data?.state
  if (state === 'storage-over') {
    return 'Almacenamiento completo (100 MB). Borrá notas en FireMD para liberar espacio.'
  }
  if (state === 'pay-exhausted') {
    return 'Saldo agotado en FireMD. Cargá saldo en https://firemd.app para seguir usando la CLI/MCP.'
  }
  const quota = Number(data?.allowance?.agentQuota ?? 700)
  return (
    `Cuota gratuita de agentes agotada (${quota.toLocaleString('es')}/día). ` +
    'Cargá saldo en FireMD para seguir usando la CLI/MCP (se renueva a las 00:00 UTC).'
  )
}

export class ProxyClient {
  constructor({ url, token, source = 'cli' }) {
    this.base = String(url).replace(/\/+$/, '')
    this.token = token
    this.source = source
  }

  async request(path, init = {}) {
    const response = await fetch(`${this.base}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-FireMD-Actor': 'agent',
        // De dónde viene el muro, para la analítica (`/v1/admin/metrics`).
        'X-Firemd-Source': this.source,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })

    const text = await response.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }

    if (!response.ok) {
      if (response.status === 402) {
        const renewsAt = data?.renewsAt ?? data?.allowance?.renewsAt ?? null
        throw new ProxyError(formatQuotaRejection(data), {
          status: 402,
          code: 'E_QUOTA',
          state: data?.state ?? 'free-exhausted',
          renewsAt,
        })
      }
      if (response.status === 409 && data?.error === 'precondition-failed') {
        throw new ProxyError('la nota cambió mientras editabas (reintentá con un etag nuevo)', {
          status: 409,
          code: 'E_ETAG',
        })
      }
      if (response.status === 403) {
        throw new ProxyError('el agente no tiene permiso para esto (revisá el rol en la app)', {
          status: 403,
          code: 'PERMISSION_DENIED',
        })
      }
      if (response.status === 404) {
        throw new ProxyError(data?.error || 'no encontré la nota', {
          status: 404,
          code: 'E_NOT_FOUND',
        })
      }
      throw new ProxyError(data?.error || `proxy HTTP ${response.status}`, {
        status: response.status,
        code: data?.error || 'E_PROXY',
      })
    }

    return data
  }

  postBody(noteId, body, { opId = newOpId() } = {}) {
    return this.request(`/v1/notes/${encodeURIComponent(noteId)}/body`, {
      method: 'POST',
      headers: { 'X-Op-Id': opId },
      body: JSON.stringify({ opId, actor: 'agent', body }),
    })
  }

  deleteNote(noteId) {
    return this.request(`/v1/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
    })
  }

  fetchAccount() {
    return this.request('/v1/account', { method: 'GET' })
  }
}
