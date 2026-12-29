// Router del proxy: sin framework, sin dependencias, testeable con objetos
// request/response falsos o con el servidor HTTP real.
import { createHash } from 'node:crypto'
import { applySubscriptionEvent, activateTeamSubscription, creditTopUp, linkTeamPayer } from './billing.mjs'
import {
  MAX_ATTACHMENT_BYTES,
  deleteAttachmentOperation,
  getAttachmentOperation,
  listAttachmentsOperation,
  uploadAttachmentOperation,
} from './attachments.mjs'
import {
  MAX_TOP_UP_USD,
  MIN_TOP_UP_USD,
  deleteNoteOperation,
  describeAccount,
  docPath,
  executeNoteOperation,
} from './core.mjs'
import { clientIp, createProxyRateLimiters } from './rateLimit.mjs'
import { TEAM_MAX_SEATS, TEAM_PRICE_USD } from './teams.mjs'
import { createSubscriptionLimiter, subscribedFromClaim } from './subscription.mjs'
import { getMetricsSummary, recordClientMetricEvent } from './metrics.mjs'
import {
  SYNC_FLUSH_EVERY,
  SYNC_FLUSH_INTERVAL_MS,
  SYNC_HEARTBEAT_MS,
  SYNC_RETRY_MS,
  handleSyncEvents,
} from './syncEvents.mjs'

const MAX_BODY_BYTES = 1024 * 1024
/** Un evento de analítica son unos pocos campos cortos. */
const MAX_METRIC_BODY_BYTES = 4096
/** Un cliente sano manda uno o dos por sesión; más que esto es un bucle. */
export const METRIC_EVENTS_PER_MINUTE = 10

/** Lo único que el navegador puede mostrar desde este origen: mapas de bits. */
const INLINE_ATTACHMENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
])

/** `filename*` (RFC 5987): `encodeURIComponent` deja pasar cuatro que no van. */
function encodeFileName(name) {
  return encodeURIComponent(String(name).toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, X-Op-Id, X-Attachment-Name, X-FireMD-Actor, X-FireMD-Client, X-Firebase-AppCheck, X-Firemd-Source',
  'Access-Control-Max-Age': '600',
}

/**
 * Where checkout and the billing portal may send someone back to. The URL is
 * client supplied, so without a check the proxy would mint a Polar page that
 * ends on any site (an open redirect wearing our checkout). `ALLOWED_ORIGINS`
 * extends the list; anything else is dropped and Polar uses its default page.
 */
const APP_ORIGINS = [
  'https://firemd.app',
  'https://www.firemd.app',
  'https://md-sync-app.web.app',
  'https://md-sync-app.firebaseapp.com',
]

export function safeReturnUrl(value, allowedOrigins = []) {
  if (typeof value !== 'string' || !value) return undefined
  let url
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const local = url.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname)
  const known = APP_ORIGINS.includes(url.origin) || allowedOrigins.includes(url.origin)
  return local || known ? url.href : undefined
}

/**
 * Quién es el cliente. Se niega por defecto: solo cuenta como humano el pedido
 * que trae la marca web (`X-FireMD-Client: web`) **y** un token de App Check
 * verificado (`X-Firebase-AppCheck`). Un header suelto o con token inválido cae
 * a `'undeclared'`, que el core cobra como automatización (`agentOps`, sin plan
 * D15), igual que un agente declarado. Un claim de agente en el token le gana a
 * todo (`isAgentIdentity`).
 */
async function resolveActor(req, payload = null, verifyAppCheckToken = null) {
  if (payload?.actor === 'agent' || req.headers['x-firemd-actor'] === 'agent') return 'agent'
  if (req.headers['x-firemd-client'] !== 'web') return 'undeclared'
  const appCheckToken = req.headers['x-firebase-appcheck']
  if (
    typeof appCheckToken !== 'string' ||
    !appCheckToken ||
    typeof verifyAppCheckToken !== 'function'
  ) {
    return 'undeclared'
  }
  try {
    const verified = await verifyAppCheckToken(appCheckToken)
    return verified ? 'human' : 'undeclared'
  } catch {
    return 'undeclared'
  }
}

class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function readBody(req, limit = MAX_BODY_BYTES) {
  return readRawBody(req, limit).then((buf) => buf.toString('utf8'))
}

export function readRawBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'payload-too-large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => reject(new HttpError(400, 'body-read-failed')))
  })
}

function json(res, status, data, cors, extraHeaders) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...(cors ? CORS_HEADERS : {}),
    ...extraHeaders,
  })
  res.end(body)
}

function parseJson(raw, code = 'invalid-json') {
  try {
    return JSON.parse(raw || '{}')
  } catch {
    throw new HttpError(400, code)
  }
}

/** Rechazos del core → respuesta HTTP con el estado que la UI necesita. */
function sendOperation(res, result, cors) {
  if (result.ok) {
    json(res, 200, result, cors)
    return
  }
  const status = result.status ?? 400
  json(res, status, result, cors)
}

export function createProxyHandler({
  store,
  blobStore = null,
  verifyIdToken,
  /** Verifica `X-Firebase-AppCheck` para distinguir tráfico web de scripts. */
  verifyAppCheckToken = null,
  checkout = null,
  now = () => new Date(),
  allowedOrigins = [],
  logger = console,
  quota,
  /** Escribe el Custom Claim del entitlement (D15); inyectable para tests. */
  setClaim = null,
  /** Techo antiabuso de las operaciones cubiertas por el plan. */
  subscriptionLimiter = null,
  /** Techo por cuenta y por minuto de `POST /v1/metrics/event`. */
  metricsLimiter = createSubscriptionLimiter({ limit: METRIC_EVENTS_PER_MINUTE }),
  /** Per-UID / per-IP rate limiters (anti-abuse §6). Pass `false` to disable. */
  rateLimiters = createProxyRateLimiters({ now: () => now().getTime() }),
  /** Watcher inyectado para `GET /v1/sync/events` (SSE, D4 fase 2 / D19). */
  watchNotes = null,
  syncHeartbeatMs = SYNC_HEARTBEAT_MS,
  syncFlushIntervalMs = SYNC_FLUSH_INTERVAL_MS,
  syncFlushEvery = SYNC_FLUSH_EVERY,
  syncRetryMs = SYNC_RETRY_MS,
} = {}) {
  if (!store) throw new Error('createProxyHandler: falta store')
  if (typeof verifyIdToken !== 'function') throw new Error('createProxyHandler: falta verifyIdToken')

  function enforceRateLimit(res, bucket, identity, req, cors) {
    if (!rateLimiters) return true
    const result = rateLimiters.check(bucket, { uid: identity.uid, ip: clientIp(req) })
    if (result.allowed) return true
    const retryAfterSec = Math.max(1, result.retryAfterSec ?? 1)
    json(
      res,
      429,
      { error: 'rate-limited', retryAfterSec },
      cors,
      { 'Retry-After': String(retryAfterSec) }
    )
    return false
  }

  async function authenticate(req) {
    const header = req.headers.authorization ?? ''
    const match = /^Bearer (.+)$/.exec(header)
    if (!match) throw new HttpError(401, 'missing-token')
    const identity = await verifyIdToken(match[1])
    if (!identity?.uid) throw new HttpError(401, 'invalid-token')
    return identity
  }

  return async function handler(req, res) {
    const origin = req.headers.origin
    const cors = typeof origin === 'string' && allowedOrigins.includes(origin)
    if (cors) res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')

    try {
      const url = new URL(req.url ?? '/', 'http://proxy.invalid')
      const rawPath = url.pathname.replace(/\/+$/, '') || '/'
      // Mismo origen vía Firebase Hosting: la rewrite `/api/**` conserva el
      // prefijo, así que el router lo descarta (`/api/v1/account` → `/v1/account`).
      const path = rawPath.startsWith('/api/') ? rawPath.slice(4) : rawPath

      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS)
        res.end()
        return
      }

      // `/healthz` exacto lo intercepta el frontend de Cloud Run (devuelve el
      // 404 HTML de Google y nunca llega al contenedor): la ruta viva es
      // `/health`. Se mantiene el alias para el smoke test local.
      if (path === '/health' || path === '/healthz') {
        json(res, 200, { ok: true }, cors)
        return
      }

      // El webhook viene del MoR, no de un usuario: se autentica con la firma.
      if (path === '/v1/billing/webhook') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!checkout) throw new HttpError(503, 'checkout-not-configured')
        const raw = await readBody(req)
        const event = await checkout.parseWebhook(raw, req.headers)
        if (event.ignored) {
          json(res, 200, { ok: true, ignored: true, event: event.eventName }, cors)
          return
        }
        // Dos familias de evento: la recarga acredita saldo, la suscripción
        // mantiene el entitlement individual (D15) y la del plan Equipo activa
        // `teams/{id}.subscription` (D14). El `kind` lo decide el proveedor
        // (polar.mjs), no el cuerpo; una transacción distinta cada una.
        const result =
          event.kind === 'team'
            ? await activateTeamSubscription(store, { ...event, now: now() })
            : event.kind === 'subscription'
              ? await applySubscriptionEvent(store, event, { now: now(), setClaim })
            : await creditTopUp(store, { ...event, now: now() })
        json(res, 200, result, cors)
        return
      }

      const identity = await authenticate(req)

      if (path === '/v1/account') {
        if (req.method !== 'GET') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'account', identity, req, cors)) return
        const account = await describeAccount(store, identity.uid, {
          now: now(),
          quota,
          emailVerified: identity.emailVerified === true,
        })
        json(res, 200, account, cors)
        return
      }

      if (path === '/v1/sync/events') {
        if (req.method !== 'GET') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'account', identity, req, cors)) return
        await handleSyncEvents({
          req,
          res,
          identity,
          store,
          watchNotes,
          now,
          cors,
          corsHeaders: CORS_HEADERS,
          sendJson: json,
          heartbeatMs: syncHeartbeatMs,
          flushIntervalMs: syncFlushIntervalMs,
          flushEvery: syncFlushEvery,
          retryMs: syncRetryMs,
          logger,
        })
        return
      }

      const attachmentItemRoute = /^\/v1\/notes\/([^/]+)\/attachments\/([^/]+)$/.exec(path)
      if (attachmentItemRoute) {
        const noteId = decodeURIComponent(attachmentItemRoute[1])
        const hash = decodeURIComponent(attachmentItemRoute[2])
        if (req.method === 'GET') {
          const result = await getAttachmentOperation(store, blobStore, {
            senderUid: identity.uid,
            noteId,
            hash,
          })
          if (!result.ok) {
            sendOperation(res, result, cors)
            return
          }
          // Bytes ajenos servidos desde el origen de la API: sólo las imágenes de
          // mapa de bits se muestran en la pestaña. Un PDF o un SVG pueden llevar
          // código, así que se descargan, y nada de esto corre con este origen.
          // La app no lo nota: baja los adjuntos con `fetch` y abre un `blob:`.
          const inline = INLINE_ATTACHMENT_TYPES.has(result.contentType)
          res.writeHead(200, {
            'Content-Type': result.contentType,
            'Content-Length': result.bytes.length,
            'Cache-Control': 'private, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeFileName(result.name)}`,
            ...(cors ? CORS_HEADERS : {}),
          })
          res.end(result.bytes)
          return
        }
        if (req.method === 'DELETE') {
          const result = await deleteAttachmentOperation(store, blobStore, {
            senderUid: identity.uid,
            noteId,
            hash,
          })
          sendOperation(res, result, cors)
          return
        }
        throw new HttpError(405, 'method-not-allowed')
      }

      const attachmentsRoute = /^\/v1\/notes\/([^/]+)\/attachments$/.exec(path)
      if (attachmentsRoute) {
        const noteId = decodeURIComponent(attachmentsRoute[1])
        if (req.method === 'GET') {
          const result = await listAttachmentsOperation(store, {
            senderUid: identity.uid,
            noteId,
          })
          sendOperation(res, result, cors)
          return
        }
        if (req.method === 'POST') {
          const contentTypeHeader = String(req.headers['content-type'] ?? '')
          let bytes
          let name
          let contentType
          if (contentTypeHeader.toLowerCase().includes('application/json')) {
            const raw = await readBody(req, Math.ceil(MAX_ATTACHMENT_BYTES * 1.4))
            const payload = parseJson(raw)
            name = payload.name ?? req.headers['x-attachment-name'] ?? 'attachment'
            contentType = payload.contentType ?? ''
            if (typeof payload.data !== 'string' || !payload.data) {
              throw new HttpError(400, 'invalid-attachment-data')
            }
            bytes = Buffer.from(payload.data, 'base64')
          } else {
            bytes = await readRawBody(req, MAX_ATTACHMENT_BYTES)
            const rawHeaderName = req.headers['x-attachment-name']
            name = typeof rawHeaderName === 'string' && rawHeaderName
              ? decodeURIComponent(rawHeaderName)
              : 'attachment'
            contentType = contentTypeHeader
          }
          const result = await uploadAttachmentOperation(store, blobStore, {
            senderUid: identity.uid,
            noteId,
            bytes,
            name,
            contentType,
            now: now(),
          })
          sendOperation(res, result, cors)
          return
        }
        throw new HttpError(405, 'method-not-allowed')
      }

      if (path === '/v1/directory/lookup') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'directory', identity, req, cors)) return
        const payload = parseJson(await readBody(req, MAX_METRIC_BODY_BYTES))
        const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : ''
        if (!email || !email.includes('@')) throw new HttpError(400, 'invalid-email')
        const id = createHash('sha256').update(email).digest('hex')
        const data = await store.readDoc(`userIndex/${id}`)
        if (!data?.uid) {
          json(res, 200, { entry: null }, cors)
          return
        }
        json(res, 200, { entry: { uid: data.uid, name: data.name ?? '' } }, cors)
        return
      }

      if (path === '/v1/admin/metrics') {
        if (req.method !== 'GET') throw new HttpError(405, 'method-not-allowed')
        const isAdmin = (await store.readDoc(docPath.admin(identity.uid))) != null
        if (!isAdmin) throw new HttpError(403, 'forbidden')
        const days = Number(url.searchParams.get('days') ?? 30)
        const summary = await getMetricsSummary(store, { days, now: now() })
        json(res, 200, summary, cors)
        return
      }

      if (path === '/v1/metrics/event') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!metricsLimiter.allow(identity.uid)) throw new HttpError(429, 'rate-limited')
        const payload = parseJson(await readBody(req, MAX_METRIC_BODY_BYTES)) ?? {}
        const props = payload.props ?? payload
        const at = now()
        const result = await recordClientMetricEvent(store, {
          uid: identity.uid,
          name: payload.name,
          payload: { ...props, source: req.headers['x-firemd-source'] ?? props.source },
          subscribed: subscribedFromClaim(identity.claims, at),
          now: at,
        })
        sendOperation(res, result, cors)
        return
      }

      const noteRoute = /^\/v1\/notes\/([^/]+)\/(blocks|body|compact)$/.exec(path)
      if (noteRoute) {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'notes', identity, req, cors)) return
        const noteId = decodeURIComponent(noteRoute[1])
        const kind = noteRoute[2] === 'blocks' ? 'block' : noteRoute[2]
        const raw = await readBody(req)
        const payload = parseJson(raw)
        const opId = payload.opId ?? req.headers['x-op-id']
        const opPayload =
          kind === 'block' ? payload.block : kind === 'body' ? payload.body : payload.compact
        const actor = await resolveActor(req, payload, verifyAppCheckToken)
        const result = await executeNoteOperation(store, {
          senderUid: identity.uid,
          noteId,
          kind,
          opId,
          payload: opPayload,
          now: now(),
          quota,
          actor,
          // El claim de la suscripción viaja en el token verificado: el proxy
          // no gasta una lectura por operación para saber si el plan está activo.
          claims: identity.claims ?? null,
          emailVerified: identity.emailVerified === true,
          subscriptionLimiter,
          source: req.headers['x-firemd-source'] ?? payload.source ?? 'web',
        })
        sendOperation(res, result, cors)
        return
      }

      if (path === '/v1/billing/portal') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'billing', identity, req, cors)) return
        if (!checkout) throw new HttpError(503, 'checkout-not-configured')
        const raw = await readBody(req)
        const payload = parseJson(raw)
        // El portal sigue disponible para ver comprobantes y medios de pago.
        await checkout.ensureCustomer({ uid: identity.uid, email: identity.email })
        const session = await checkout.createPortalSession({
          uid: identity.uid,
          returnUrl: safeReturnUrl(payload.returnUrl, allowedOrigins),
        })
        json(res, 200, session, cors)
        return
      }

      // Plan Equipo (D14): $12/mes hasta 5 personas. El equipo lo crea el
      // dueño en Firestore (las reglas validan los invariantes); acá se marca
      // quién paga y se abre la suscripción recurrente del MoR.
      if (path === '/v1/team/checkout') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'billing', identity, req, cors)) return
        if (!checkout) throw new HttpError(503, 'checkout-not-configured')
        if (checkout.teamEnabled === false) throw new HttpError(503, 'team-not-configured')
        const raw = await readBody(req)
        const payload = parseJson(raw)
        const teamId =
          typeof payload.teamId === 'string' && payload.teamId ? payload.teamId : identity.uid
        const linked = await linkTeamPayer(store, { teamId, uid: identity.uid, now: now() })
        if (!linked.ok) throw new HttpError(linked.status ?? 400, linked.error)
        const session = await checkout.createTeamSession({
          uid: identity.uid,
          email: identity.email,
          teamId,
          successUrl: safeReturnUrl(payload.successUrl, allowedOrigins),
        })
        json(
          res,
          200,
          { ...session, teamId, priceUsd: TEAM_PRICE_USD, maxSeats: TEAM_MAX_SEATS },
          cors
        )
        return
      }

      // Suscripción individual (D15): $5/mes que apaga el medidor humano.
      if (path === '/v1/billing/subscribe') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'billing', identity, req, cors)) return
        if (!checkout) throw new HttpError(503, 'checkout-not-configured')
        if (checkout.subscriptionEnabled === false) {
          throw new HttpError(503, 'subscription-not-configured')
        }
        const payload = parseJson(await readBody(req))
        await checkout.ensureCustomer?.({ uid: identity.uid, email: identity.email })
        const session = await checkout.createSubscriptionSession({
          uid: identity.uid,
          email: identity.email,
          successUrl: safeReturnUrl(payload.successUrl, allowedOrigins),
        })
        json(res, 200, session, cors)
        return
      }

      if (path === '/v1/billing/checkout') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'billing', identity, req, cors)) return
        if (!checkout) throw new HttpError(503, 'checkout-not-configured')
        const raw = await readBody(req)
        const payload = parseJson(raw)
        // Monto libre: los presets son de la UI, el único límite es el rango.
        const amountUsd = Number(payload.amountUsd ?? payload.packUsd)
        if (
          !Number.isFinite(amountUsd) ||
          amountUsd < MIN_TOP_UP_USD ||
          amountUsd > MAX_TOP_UP_USD
        ) {
          throw new HttpError(400, 'invalid-amount')
        }
        const session = await checkout.createSession({
          uid: identity.uid,
          packUsd: amountUsd,
          email: identity.email,
          successUrl: safeReturnUrl(payload.successUrl, allowedOrigins),
          cancelUrl: safeReturnUrl(payload.cancelUrl, allowedOrigins),
        })
        json(res, 200, { ...session, amountUsd }, cors)
        return
      }

      // Borrar devuelve el stock de storage, así que es el proxy el que borra:
      // un `deleteDoc` del cliente dejaba `allowance/{uid}.storageBytes` inflado
      // para siempre (ticket #15).
      const deleteRoute = /^\/v1\/notes\/([^/]+)$/.exec(path)
      if (deleteRoute) {
        if (req.method !== 'DELETE') throw new HttpError(405, 'method-not-allowed')
        if (!enforceRateLimit(res, 'notes', identity, req, cors)) return
        const noteId = decodeURIComponent(deleteRoute[1])
        const actor = await resolveActor(req, null, verifyAppCheckToken)
        const result = await deleteNoteOperation(store, {
          senderUid: identity.uid,
          noteId,
          // La purga de una sesión abierta: el servidor decide si ya venció.
          onlyExpired: url.searchParams.get('onlyExpired') === '1',
          blobStore,
          actor,
          claims: identity.claims ?? null,
          now: now(),
          source: req.headers['x-firemd-source'] ?? 'web',
        })
        sendOperation(res, result, cors)
        return
      }

      throw new HttpError(404, 'not-found')
    } catch (err) {
      const status = Number(err?.status) || 500
      if (status >= 500) logger.error?.('proxy error', err)
      // A 5xx message can carry an upstream body (Polar's error detail, a stack
      // frame): it goes to the log, never to the caller.
      const code = err?.code ?? (status < 500 ? err?.message : null) ?? 'internal-error'
      json(res, status, { error: code }, cors)
    }
  }
}
