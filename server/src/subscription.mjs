// Suscripción individual ($5/mes) — D15 de `docs/prepaid-usage-model.md`.
//
// El prepago puro es natural para agentes y antinatural para humanos: obliga a
// recargar a mano y a mirar un taxímetro mientras se escribe. La suscripción
// cubre **uso humano** (escritura sin tope diario, presencia y colaboración);
// los agentes y el sync realtime de escritorio siguen en prepago por operación
// real (D16, modelo dual).
//
// Lógica pura, sin SDK ni HTTP: la usan el webhook (escribir el entitlement), el
// proxy (decidir si una operación humana se cobra) y los tests. El estado vive
// en `profiles/{uid}.subscription` y viaja además en un Custom Claim para que el
// proxy no gaste una lectura por operación.
//
// Estados (D15): `active`, `grace` (pago fallido, sigue con acceso),
// `cancelled` (sigue hasta `currentPeriodEnd`) y `expired` (se terminó). Nunca
// hay "sin acceso": al vencer se degrada a la cuota gratuita (D9/D10).
/** Precio de referencia del mercado (Obsidian Sync): $4–5/mes por usuario. */
export const SUBSCRIPTION_PRICE_USD = 5
/** Un solo plan, mensual y cancelable. */
export const SUBSCRIPTION_PERIOD = 'month'

/**
 * Techo antiabuso de las operaciones cubiertas. Un humano a 350 ms escribe
 * ~171 bloques/min; 600 deja aire para bodies, compactación y colaboración y
 * corta un script en bucle. Al cruzarlo la operación **no se rechaza**: deja de
 * estar cubierta y se cobra como siempre (cuota y después saldo).
 */
export const SUBSCRIBED_OPS_PER_MINUTE = 600

/** Estados con acceso. `expired` es el único que no lo tiene (y no se usa como muro). */
export const ACCESS_STATUSES = ['active', 'grace', 'cancelled']

const EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/

export function parseInstant(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value !== 'string' || !value) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : new Date(parsed)
}

/** ¿La suscripción da acceso en `now`? `expired` nunca, aunque la fecha sea futura. */
export function subscriptionActiveAt(subscription, now = new Date()) {
  if (!subscription || typeof subscription !== 'object') return false
  if (!ACCESS_STATUSES.includes(subscription.status)) return false
  const end = parseInstant(subscription.currentPeriodEnd)
  return end !== null && now.getTime() < end.getTime()
}

/**
 * Estado efectivo para la UI: el declarado mientras el período siga abierto,
 * `expired` cuando la fecha ya pasó (un webhook que no llegó no puede dejar la
 * cuenta "activa" para siempre).
 */
export function subscriptionState(subscription, now = new Date()) {
  if (!subscription || typeof subscription !== 'object') return 'none'
  if (subscription.status === 'expired') return 'expired'
  const end = parseInstant(subscription.currentPeriodEnd)
  if (!end || now.getTime() >= end.getTime()) return 'expired'
  return ACCESS_STATUSES.includes(subscription.status) ? subscription.status : 'expired'
}

export function subscriptionEnd(subscription) {
  return parseInstant(subscription?.currentPeriodEnd)
}

/**
 * Normaliza un evento del MoR. El período llega **absoluto** (`current_period_end`),
 * nunca lo calculamos sumando un mes: dos entregas del mismo evento escriben el
 * mismo valor y el período no se duplica.
 */
export function nextSubscription(previous, event, now = new Date()) {
  const uid = event?.uid
  if (typeof uid !== 'string' || !uid) throw new Error('missing-uid')
  if (typeof event?.eventId !== 'string' || !EVENT_ID.test(event.eventId)) {
    throw new Error('invalid-event-id')
  }
  const status = event.status
  if (![...ACCESS_STATUSES, 'expired'].includes(status)) throw new Error('invalid-subscription-status')

  const eventAt = parseInstant(event.eventAt) ?? now
  const previousAt = parseInstant(previous?.eventAt ?? previous?.updatedAt)
  // Un evento viejo que llega tarde no puede destruir el estado nuevo.
  if (previous && previousAt && eventAt.getTime() < previousAt.getTime()) {
    return { subscription: previous, applied: false, stale: true }
  }

  const incomingEnd = parseInstant(event.currentPeriodEnd)
  const previousEnd = parseInstant(previous?.currentPeriodEnd)
  // Nunca se acorta el acceso ya pagado: un `subscription.updated` con la fecha
  // vieja (o un reintento fuera de orden) no puede quitarle días a nadie.
  const ends = [incomingEnd, previousEnd].filter(Boolean)
  const currentPeriodEnd = ends.length
    ? new Date(Math.max(...ends.map((date) => date.getTime())))
    : eventAt

  const subscription = {
    status,
    currentPeriodEnd: currentPeriodEnd.toISOString(),
    provider: typeof event.provider === 'string' && event.provider ? event.provider : 'unknown',
    subscriptionId: typeof event.subscriptionId === 'string' ? event.subscriptionId : null,
    cancelAtPeriodEnd: Boolean(event.cancelAtPeriodEnd),
    eventAt: eventAt.toISOString(),
    updatedAt: now.toISOString(),
  }
  return { subscription, applied: true, stale: false }
}

/**
 * ¿Este estado abre un período pago que todavía no se contó como ingreso?
 *
 * `billedThrough` es el fin del último período contado. Un plan escrito antes de
 * que existiera ese campo cuenta como pago el período que ya tenía, salvo que
 * estuviera en `grace` o vencido: ahí el cobro es justo lo que falta. Solo
 * `active` cobra; un pago fallido corre el período pero no trae plata.
 */
export function billablePeriod(previous, subscription) {
  const legacy = ['active', 'cancelled'].includes(previous?.status) ? previous.currentPeriodEnd : null
  const billed = parseInstant(previous?.billedThrough ?? legacy)
  const end = parseInstant(subscription?.currentPeriodEnd)
  const billable =
    subscription?.status === 'active' && end !== null && (!billed || end.getTime() > billed.getTime())
  return { billable, billedThrough: (billable ? end : billed)?.toISOString() ?? null }
}

/**
 * Custom Claim: el proxy lo lee del token verificado (sin lectura extra) y las
 * reglas lo tienen como `request.auth.token.subscription`. `subscriptionUntil`
 * es el fin del período en segundos epoch: un token sin refrescar caduca solo,
 * así que el claim no puede dar acceso de más.
 */
export function subscriptionClaim(subscription, now = new Date()) {
  const active = subscriptionActiveAt(subscription, now)
  const end = subscriptionEnd(subscription)
  return {
    subscription: active,
    subscriptionUntil: active && end ? Math.floor(end.getTime() / 1000) : 0,
  }
}

/** Fast path del proxy: el claim del token ya verificado. */
export function subscribedFromClaim(claims, now = new Date()) {
  const until = Number(claims?.subscriptionUntil)
  if (!Number.isFinite(until) || until <= 0) return false
  return until > Math.floor(now.getTime() / 1000)
}

/**
 * Ventana fija por minuto, en memoria del proceso. El techo es antiabuso, no
 * facturación: un Cloud Run con varias instancias lo cuenta por instancia, que
 * es suficiente para cortar un bucle y no cuesta ni una escritura.
 */
export function createSubscriptionLimiter({
  limit = SUBSCRIBED_OPS_PER_MINUTE,
  windowMs = 60_000,
  now = Date.now,
} = {}) {
  const windows = new Map()
  return {
    limit,
    windowMs,
    /** `true` = la operación queda cubierta por el plan. */
    allow(uid) {
      if (typeof uid !== 'string' || !uid) return false
      const at = now()
      const entry = windows.get(uid)
      if (!entry || at - entry.start >= windowMs) {
        windows.set(uid, { start: at, count: 1 })
        return true
      }
      if (entry.count >= limit) return false
      entry.count += 1
      return true
    },
    /** Limpia ventanas vencidas: sin esto un proceso largo acumula uids. */
    prune() {
      const at = now()
      for (const [uid, entry] of windows) {
        if (at - entry.start >= windowMs) windows.delete(uid)
      }
    },
  }
}

/** Lo que se muestra en la UI y devuelve `/v1/account`. */
export function describeSubscription(subscription, now = new Date()) {
  const state = subscriptionState(subscription, now)
  if (state === 'none') return null
  const end = subscriptionEnd(subscription)
  return {
    status: state,
    active: state !== 'expired',
    currentPeriodEnd: end ? end.toISOString() : null,
    provider: typeof subscription?.provider === 'string' ? subscription.provider : 'unknown',
    cancelAtPeriodEnd: Boolean(subscription?.cancelAtPeriodEnd),
    priceUsd: SUBSCRIPTION_PRICE_USD,
  }
}
