// Polar como merchant of record (E6).
//
// Cobra, factura y liquida (Stripe Connect Express), y acepta comercios en
// Uruguay. Lemon Squeezy cerró las altas nuevas y apaga el 31-mar-2027.
//
// Un producto por pack (`POLAR_PRODUCT_5/20`) es el modo normal: cada pack se
// ve y se edita en el dashboard de Polar como cualquier producto. El pack de $1
// se retiró: con el fee del MoR deja 45 % neto (ticket #6).
// Si en cambio se pasa un solo `productId`, el monto va como precio ad-hoc:
//   products: [PRODUCT_ID]
//   prices:   { [PRODUCT_ID]: [{ amount_type: 'fixed', price_amount: cents }] }
//
// El plan Equipo (D14) es una suscripción recurrente: un producto propio en el
// dashboard (`POLAR_TEAM_PRODUCT_ID`, $12/mes) y eventos `subscription.*`.
//
// Variables: POLAR_ACCESS_TOKEN (polar_oat_…), POLAR_PRODUCT_5/20 (o
// POLAR_PRODUCT_ID para el modo ad-hoc), POLAR_TEAM_PRODUCT_ID,
// POLAR_WEBHOOK_SECRET y POLAR_SERVER.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { MIN_TOP_UP_USD } from '../core.mjs'

const BASE_URLS = {
  production: 'https://api.polar.sh/v1',
  sandbox: 'https://sandbox-api.polar.sh/v1',
}

/** Tolerancia del timestamp del webhook (Standard Webhooks). */
const TOLERANCE_SECONDS = 300

const b64 = (buffer) => Buffer.from(buffer).toString('base64')

function safeEqual(a, b) {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Standard Webhooks: `whsec_<base64>` como clave, HMAC-SHA256 sobre
 * `${id}.${timestamp}.${body}` y header `webhook-signature: v1,<base64>`.
 * Los secretos viejos de Polar (antes del 2026-09-08) firmaban el cuerpo en hex
 * con el secreto tal cual; se aceptan los dos para no romper al desplegar.
 */
export function verifySignature({ rawBody, headers, secret, now = Date.now }) {
  if (!secret) return false
  const signature = headers['webhook-signature'] ?? headers['Webhook-Signature']
  if (typeof signature !== 'string' || !signature) return false

  const id = headers['webhook-id'] ?? headers['Webhook-Id'] ?? ''
  const timestamp = headers['webhook-timestamp'] ?? headers['Webhook-Timestamp'] ?? ''

  if (secret.startsWith('whsec_')) {
    if (!id || !timestamp) return false
    const seconds = Number(timestamp)
    if (!Number.isFinite(seconds)) return false
    if (Math.abs(Math.floor(now() / 1000) - seconds) > TOLERANCE_SECONDS) return false

    const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
    const expected = b64(createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest())
    return signature
      .split(' ')
      .map((part) => part.trim())
      .some((part) => part.startsWith('v1,') && safeEqual(part.slice(3), expected))
  }

  // Esquema viejo (Polar HMAC): hex del cuerpo, clave = secreto UTF-8.
  const legacy = createHmac('sha256', secret).update(rawBody).digest('hex')
  return safeEqual(signature.trim().toLowerCase(), legacy)
}

/**
 * Eventos de suscripción → estado del plan. `webhook-id` es el id de entrega de
 * Standard Webhooks: un reintento trae el mismo y no se aplica dos veces; cada
 * cambio real de estado trae uno nuevo y sí se aplica.
 */
function parseSubscription(type, event, headers) {
  const subscription = event?.data ?? {}
  const uid = subscription?.metadata?.uid
  const teamId = subscription?.metadata?.teamId ?? uid
  const subscriptionId = subscription?.id
  if (typeof uid !== 'string' || !uid || !subscriptionId) {
    throw Object.assign(new Error('incomplete-event'), { status: 400 })
  }
  const status =
    type === 'subscription.canceled' || type === 'subscription.revoked'
      ? 'canceled'
      : type === 'subscription.past_due'
        ? 'past_due'
        : 'active'
  const eventId =
    headers['webhook-id'] ??
    headers['Webhook-Id'] ??
    `${type}:${subscriptionId}:${status}:${subscription?.current_period_end ?? ''}`
  return {
    kind: 'team',
    uid,
    teamId: String(teamId),
    eventId: String(eventId),
    subscriptionId: String(subscriptionId),
    status,
    currentPeriodEnd:
      typeof subscription?.current_period_end === 'string'
        ? subscription.current_period_end
        : null,
    provider: 'polar',
  }
}

export function createPolar({
  accessToken,
  productId,
  customProductId,
  teamProductId,
  products = {},
  webhookSecret,
  server = 'production',
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const byPack = Object.fromEntries(
    Object.entries(products)
      .filter(([, id]) => typeof id === 'string' && id)
      .map(([pack, id]) => [Number(pack), id])
  )
  if (
    !accessToken ||
    (!productId && !customProductId && !teamProductId && Object.keys(byPack).length === 0)
  ) {
    throw new Error(
      'polar: faltan POLAR_ACCESS_TOKEN y POLAR_CUSTOM_PRODUCT_ID (o POLAR_PRODUCT_5/20, POLAR_TEAM_PRODUCT_ID)'
    )
  }
  if (!webhookSecret) throw new Error('polar: falta POLAR_WEBHOOK_SECRET')
  const apiBase = BASE_URLS[server]
  if (!apiBase) throw new Error(`polar: POLAR_SERVER inválido (${server})`)

  return {
    name: 'polar',

    /** Sesión de checkout hospedada para el pack pedido. */
    async createSession({ uid, packUsd, email, successUrl }) {
      const pack = Number(packUsd)
      const cents = Math.round(pack * 100)
      if (!Number.isInteger(cents) || cents <= 0) throw new Error('polar: pack inválido')
      // No se crea checkout por debajo del piso publicado: el fee del MoR se
      // come el margen y entrena el hábito de recargar de a poco.
      if (cents < MIN_TOP_UP_USD * 100) throw new Error(`polar: el pack mínimo es $${MIN_TOP_UP_USD}`)

      // Un producto de precio libre acepta cualquier monto: es el modo normal.
      const custom = Boolean(customProductId)
      const product = custom ? customProductId : byPack[pack]
      if (!product && !productId) throw new Error(`polar: no hay producto para el pack ${pack}`)

      const response = await fetchImpl(`${apiBase}/checkouts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          // Precio libre: el monto va en `amount` (el precio del producto es
          // `custom`). Con un producto por pack, el precio sale del catálogo.
          products: [product ?? productId],
          ...(custom ? { amount: cents } : {}),
          ...(custom || product
            ? {}
            : { prices: { [productId]: [{ amount_type: 'fixed', price_amount: cents }] } }),
          // Sin descuentos: el saldo acreditado tiene que ser exactamente el pack.
          allow_discount_codes: false,
          metadata: { uid },
          external_customer_id: uid,
          ...(email ? { customer_email: email } : {}),
          ...(successUrl ? { success_url: successUrl } : {}),
        }),
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`polar checkout ${response.status}: ${detail.slice(0, 200)}`)
      }
      const payload = await response.json()
      const url = payload?.url
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
        throw new Error('polar: la sesión no trajo una URL https')
      }
      return { url, id: String(payload?.id ?? '') }
    },

    /**
     * Suscripción del plan Equipo: producto recurrente de $12/mes. El `teamId`
     * viaja en el metadata para que el webhook sepa qué equipo activar, y el
     * `external_customer_id` es el uid del dueño (un cliente Polar por cuenta).
     */
    async createTeamSession({ uid, email, teamId, successUrl }) {
      if (!teamProductId) throw new Error('polar: falta POLAR_TEAM_PRODUCT_ID')
      if (typeof uid !== 'string' || !uid) throw new Error('polar: falta uid')
      if (typeof teamId !== 'string' || !teamId) throw new Error('polar: falta teamId')

      const response = await fetchImpl(`${apiBase}/checkouts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          products: [teamProductId],
          allow_discount_codes: false,
          metadata: { uid, teamId, kind: 'team' },
          external_customer_id: uid,
          ...(email ? { customer_email: email } : {}),
          ...(successUrl ? { success_url: successUrl } : {}),
        }),
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`polar team checkout ${response.status}: ${detail.slice(0, 200)}`)
      }
      const payload = await response.json()
      const url = payload?.url
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
        throw new Error('polar: la sesión no trajo una URL https')
      }
      return { url, id: String(payload?.id ?? ''), teamId }
    },

    /** Crea el cliente en Polar si todavía no existe; devuelve su id. */
    async ensureCustomer({ uid, email }) {
      const existing = await fetchImpl(`${apiBase}/customers/external/${encodeURIComponent(uid)}`, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      })
      if (existing.ok) {
        const customer = await existing.json()
        return String(customer.id)
      }
      if (existing.status !== 404) {
        throw new Error(`polar customer ${existing.status}`)
      }
      const created = await fetchImpl(`${apiBase}/customers/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ external_id: uid, ...(email ? { email } : {}) }),
      })
      if (!created.ok) {
        const detail = await created.text().catch(() => '')
        throw new Error(`polar customer create ${created.status}: ${detail.slice(0, 160)}`)
      }
      const customer = await created.json()
      return String(customer.id)
    },

    /** Portal del cliente (Polar): comprobantes y medios de pago. */
    async createPortalSession({ uid, returnUrl }) {
      const response = await fetchImpl(`${apiBase}/customer-sessions/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          external_customer_id: uid,
          ...(returnUrl ? { return_url: returnUrl } : {}),
        }),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`polar portal ${response.status}: ${detail.slice(0, 160)}`)
      }
      const payload = await response.json()
      const url = payload?.customer_portal_url
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
        throw new Error('polar: el portal no trajo una URL https')
      }
      return { url, id: String(payload?.id ?? '') }
    },

    /**
     * Webhook: `order.paid` con el uid en `data.metadata.uid`. Se acredita el
     * neto (sin impuestos ni descuentos) para que el saldo sea el valor del pack.
     */
    async parseWebhook(rawBody, headers = {}) {
      if (!verifySignature({ rawBody, headers, secret: webhookSecret, now })) {
        throw Object.assign(new Error('invalid-signature'), { status: 401 })
      }
      let event
      try {
        event = JSON.parse(rawBody)
      } catch {
        throw Object.assign(new Error('invalid-json'), { status: 400 })
      }

      const type = String(event?.type ?? '')
      if (type.startsWith('subscription.')) {
        return parseSubscription(type, event, headers)
      }
      if (type !== 'order.paid') {
        return { ignored: true, eventName: type }
      }
      const order = event?.data ?? {}
      // El primer cobro de una suscripción de equipo también llega como
      // `order.paid`: acreditar ese monto al saldo sería regalar el plan.
      if (order?.metadata?.kind === 'team') {
        return { ignored: true, eventName: type, reason: 'team-order' }
      }
      const uid = order?.metadata?.uid
      const eventId = order?.id
      const net = Number(order?.net_amount)
      if (order?.paid === false) return { ignored: true, eventName: type }
      if (typeof uid !== 'string' || !uid || !eventId || !(net > 0)) {
        throw Object.assign(new Error('incomplete-event'), { status: 400 })
      }
      return {
        uid,
        eventId: String(eventId),
        amountUsd: net / 100,
        provider: 'polar',
      }
    },
  }
}
