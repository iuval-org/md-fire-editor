// Router del proxy: sin framework, sin dependencias, testeable con objetos
// request/response falsos o con el servidor HTTP real.
import { applySubscriptionEvent, activateTeamSubscription, creditTopUp, linkTeamPayer } from './billing.mjs'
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

const MAX_BODY_BYTES = 1024 * 1024
/** Un evento de analítica son unos pocos campos cortos. */
const MAX_METRIC_BODY_BYTES = 4096
/** Un cliente sano manda uno o dos por sesión; más que esto es un bucle. */
export const METRIC_EVENTS_PER_MINUTE = 10

const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, X-Op-Id, X-FireMD-Actor, X-FireMD-Client, X-Firemd-Source',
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
 * Quién dice ser el cliente. Se niega por defecto: solo cuenta como humano el
 * pedido que trae la marca de la app web (`X-FireMD-Client: web`). Sin marca es
 * `'undeclared'`, que el core cobra como automatización (pool `agentOps`, sin
 * plan D15), igual que un agente declarado. Un claim de agente en el token le
 * gana a la marca (`isAgentIdentity`).
 *
 * La marca clasifica, no autentica: un cliente que la falsifica pasa por web.
 * Cerrar eso requiere App Check (docs/proxy.md §9).
 */
function declaredActor(req, payload = null) {
  if (payload?.actor === 'agent' || req.headers['x-firemd-actor'] === 'agent') return 'agent'
  return req.headers['x-firemd-client'] === 'web' ? 'human' : 'undeclared'
}

class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function readBody(req, limit = MAX_BODY_BYTES) {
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
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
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
  verifyIdToken,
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
        const actor = declaredActor(req, payload)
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
        const actor = declaredActor(req)
        const result = await deleteNoteOperation(store, {
          senderUid: identity.uid,
          noteId,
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
