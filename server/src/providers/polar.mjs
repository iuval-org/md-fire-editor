// Polar como merchant of record (E6 + D15).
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
// La suscripción individual ($5/mes, D15) es un producto recurrente aparte
// (`subscriptionProductId`): su checkout crea la suscripción y el webhook de
// `subscription.*` mantiene `profiles/{uid}.subscription`. Un `order.paid` de
// ese checkout **no** acredita saldo: el plan no es prepago.
//
// Variables: POLAR_ACCESS_TOKEN (polar_oat_…), POLAR_PRODUCT_5/20 (o
// POLAR_PRODUCT_ID para el modo ad-hoc), POLAR_SUBSCRIPTION_PRODUCT,
// POLAR_WEBHOOK_SECRET y POLAR_SERVER.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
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
 * Estados del proveedor → los cuatro de D15. `trialing` cuenta como activo:
 * acceso hay, que es lo único que decide el proxy.
 */
const PROVIDER_STATUS = {
  active: 'active',
  trialing: 'active',
  past_due: 'grace',
  paused: 'grace',
  incomplete: 'grace',
  unpaid: 'grace',
  canceled: 'cancelled',
  cancelled: 'cancelled',
  revoked: 'expired',
  incomplete_expired: 'expired',
}

const EVENT_STATUS = {
  'subscription.created': 'active',
  'subscription.active': 'active',
  'subscription.updated': 'active',
  'subscription.uncanceled': 'active',
  'subscription.resumed': 'active',
  'subscription.past_due': 'grace',
  'subscription.paused': 'grace',
  'subscription.canceled': 'cancelled',
  'subscription.revoked': 'expired',
}

/**
 * Un id de evento entra en un path de Firestore solo si es un segmento plano.
 * Si el proveedor manda algo raro, la huella del cuerpo es estable entre
 * reintentos (mismo payload) y sirve igual de bien como marca de idempotencia.
 */
function eventIdOf(event, rawBody) {
  const id = event?.id
  if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) return id
  return createHash('sha256').update(rawBody).digest('hex').slice(0, 40)
}

export function createPolar({
  accessToken,
  productId,
  customProductId,
  subscriptionProductId,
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
  if (!accessToken || (!productId && !customProductId && Object.keys(byPack).length === 0)) {
    throw new Error(
      'polar: faltan POLAR_ACCESS_TOKEN y POLAR_CUSTOM_PRODUCT_ID (o POLAR_PRODUCT_5/20)'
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
     * Checkout de la suscripción mensual (D15). La suscripción la crea Polar a
     * partir del producto recurrente; el `metadata.kind` vuelve en el webhook y
     * permite distinguirla de una compra de saldo.
     */
    async createSubscriptionSession({ uid, email, successUrl }) {
      if (!subscriptionProductId) {
        throw Object.assign(new Error('polar: falta POLAR_SUBSCRIPTION_PRODUCT'), { status: 503 })
      }
      const response = await fetchImpl(`${apiBase}/checkouts/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          products: [subscriptionProductId],
          allow_discount_codes: false,
          metadata: { uid, kind: 'subscription' },
          external_customer_id: uid,
          ...(email ? { customer_email: email } : {}),
          ...(successUrl ? { success_url: successUrl } : {}),
        }),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`polar subscription checkout ${response.status}: ${detail.slice(0, 200)}`)
      }
      const payload = await response.json()
      const url = payload?.url
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
        throw new Error('polar: la sesión no trajo una URL https')
      }
      return { url, id: String(payload?.id ?? '') }
    },

    /** `false` cuando al proxy le falta el producto recurrente (la UI lo dice). */
    subscriptionEnabled: Boolean(subscriptionProductId),

    /**
     * Webhook: `order.paid` acredita saldo (neto, sin impuestos ni descuentos) y
     * `subscription.*` mantiene el entitlement (D15).
     *
     * El `order.paid` de un checkout de suscripción **no** se acredita: si el
     * plan fuera también saldo, el suscriptor tendría $5 prepagos por mes sin
     * haberlos comprado.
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

      const type = event?.type
      const eventAt =
        typeof event?.timestamp === 'string' ? event.timestamp : new Date(now()).toISOString()

      if (Object.hasOwn(EVENT_STATUS, String(type))) {
        return subscriptionEvent({ type, event, rawBody, eventAt })
      }

      if (type !== 'order.paid') {
        return { ignored: true, eventName: String(type ?? '') }
      }
      const order = event?.data ?? {}
      const uid = order?.metadata?.uid
      const net = Number(order?.net_amount)
      if (order?.paid === false) return { ignored: true, eventName: type }
      // Un cobro de suscripción no es una recarga.
      if (order?.subscription_id || order?.metadata?.kind === 'subscription') {
        return { ignored: true, eventName: type, reason: 'subscription-order' }
      }
      if (typeof uid !== 'string' || !uid || !order?.id || !(net > 0)) {
        throw Object.assign(new Error('incomplete-event'), { status: 400 })
      }
      return {
        kind: 'order',
        uid,
        eventId: String(order.id),
        amountUsd: net / 100,
        provider: 'polar',
      }
    },
  }
}

/**
 * `subscription.*` → evento normalizado. El uid vuelve por `metadata.uid`
 * (lo pone nuestro checkout) o por `customer.external_id` (lo pone el cliente
 * de Polar); sin ninguno, el evento no es de esta app y se ignora en lugar de
 * quedar reintentándose para siempre.
 */
function subscriptionEvent({ type, event, rawBody, eventAt }) {
  const data = event?.data ?? {}
  const uid = data?.metadata?.uid ?? data?.customer?.external_id
  if (typeof uid !== 'string' || !uid) {
    return { ignored: true, eventName: String(type), reason: 'no-uid' }
  }
  // El tipo manda en las transiciones que el proveedor no refleja en `status`
  // (cancelar a fin de período sigue siendo `active` hasta que vence).
  const status =
    type === 'subscription.canceled'
      ? 'cancelled'
      : type === 'subscription.revoked'
        ? 'expired'
        : (PROVIDER_STATUS[String(data?.status ?? '')] ?? EVENT_STATUS[type])
  const periodEnd = data?.current_period_end ?? data?.current_period_end_at
  return {
    kind: 'subscription',
    uid,
    eventId: eventIdOf(event, rawBody),
    status,
    currentPeriodEnd: typeof periodEnd === 'string' ? periodEnd : null,
    cancelAtPeriodEnd: Boolean(data?.cancel_at_period_end),
    subscriptionId: typeof data?.id === 'string' ? data.id : null,
    provider: 'polar',
    eventAt,
  }
}
