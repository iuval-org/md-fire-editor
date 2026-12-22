// Analítica server-side del modelo dual (suscripción humana + prepago agentes).
//
// Principios:
//   - Sin PII ni contenido: una allowlist explícita por evento impide guardar
//     títulos, cuerpos de notas o emails aunque un llamador los pase.
//   - Agregado server-side: contadores en `metricsDaily/{day}`. Es un documento
//     global, así que nunca se lee dentro de una transacción: solo recibe
//     incrementos ciegos y dos cuentas no compiten por él.
//   - Un documento por cuenta (`metricsAccounts/{uid}`) con el último día activo
//     y el último día pago: deduplica dentro del día y deja que MAU y cuentas
//     pagas salgan de un `count()`, sin leer un documento por cuenta y por día.
//   - Una sola consulta (`getMetricsSummary` / `GET /v1/admin/metrics`) devuelve
//     MAU, cuentas pagas, conversión free→pago, ARPU, churn mensual y muros.
import { dayKey, docPath, roundUsd } from './core.mjs'

export const METRIC_EVENTS = [
  'quota_wall_hit',
  'subscription_started',
  'subscription_cancelled',
  'subscription_payment_failed',
  'topup_paid',
  'plan_state_rendered',
]

/** Solo estos eventos pueden reportarse desde el cliente/CLI/MCP. */
export const CLIENT_METRIC_EVENTS = ['quota_wall_hit', 'plan_state_rendered']

export const METRIC_SOURCES = ['web', 'cli', 'mcp', 'desktop']
export const QUOTA_WALL_KINDS = ['human', 'agent']
export const PLAN_RENDER_STATES = ['free', 'subscribed', 'exhausted']

export const ACCOUNT_STATES = [
  'free',
  'subscribed',
  'paid',
  'low',
  'free-exhausted',
  'pay-exhausted',
  'storage-over',
  'admin',
]

/** Estados que cuentan como cuenta paga para conversión y ARPU. */
const PAID_STATES = new Set(['subscribed', 'paid', 'low'])

/** Orígenes que son un agente: su muro es `agent` aunque el 402 lo dé el proxy. */
const AGENT_SOURCES = new Set(['cli', 'mcp'])

/** Quién cayó en el muro, según el origen de la operación. */
export function kindForSource(source) {
  return AGENT_SOURCES.has(normalizeSource(source)) ? 'agent' : 'human'
}

/** Normaliza `source` contra la allowlist; cualquier valor desconocido cae a `web`. */
export function normalizeSource(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return METRIC_SOURCES.includes(clean) ? clean : 'web'
}

function normalizeKind(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return QUOTA_WALL_KINDS.includes(clean) ? clean : 'human'
}

function normalizePlanState(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (clean === 'suscrito' || clean === 'subscribed') return 'subscribed'
  if (
    clean === 'agotado' ||
    clean === 'exhausted' ||
    clean === 'free-exhausted' ||
    clean === 'pay-exhausted' ||
    clean === 'storage-over'
  ) {
    return 'exhausted'
  }
  return 'free'
}

function normalizeAccountState(value) {
  return ACCOUNT_STATES.includes(value) ? value : 'free'
}

function nonNegativeInt(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return 0
  return Math.floor(num)
}

function roundRate(value) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 10_000) / 10_000
}

/** Estructura inicial de `metricsDaily/{day}`. */
export function emptyDailyMetrics(day, now = new Date()) {
  return {
    day,
    subscriptionRevenueUsd: 0,
    topupRevenueUsd: 0,
    totalRevenueUsd: 0,
    activeAccounts: 0,
    paidAccounts: 0,
    accountsByState: Object.fromEntries(ACCOUNT_STATES.map((state) => [state, 0])),
    events: {
      quota_wall_hit: { human: 0, agent: 0 },
      quota_wall_by_source: Object.fromEntries(METRIC_SOURCES.map((source) => [source, 0])),
      subscription_started: 0,
      subscription_cancelled: 0,
      subscription_payment_failed: 0,
      topup_paid: 0,
      plan_state_rendered: Object.fromEntries(PLAN_RENDER_STATES.map((state) => [state, 0])),
    },
    updatedAt: now.toISOString(),
  }
}

function cloneDaily(doc, day, now) {
  const base = emptyDailyMetrics(day, now)
  if (!doc || typeof doc !== 'object') return base
  return {
    day,
    subscriptionRevenueUsd: roundUsd(doc.subscriptionRevenueUsd ?? 0),
    topupRevenueUsd: roundUsd(doc.topupRevenueUsd ?? 0),
    totalRevenueUsd: roundUsd(doc.totalRevenueUsd ?? 0),
    activeAccounts: nonNegativeInt(doc.activeAccounts),
    paidAccounts: nonNegativeInt(doc.paidAccounts),
    accountsByState: Object.fromEntries(
      ACCOUNT_STATES.map((state) => [state, nonNegativeInt(doc.accountsByState?.[state])])
    ),
    events: {
      quota_wall_hit: {
        human: nonNegativeInt(doc.events?.quota_wall_hit?.human),
        agent: nonNegativeInt(doc.events?.quota_wall_hit?.agent),
      },
      quota_wall_by_source: {
        ...base.events.quota_wall_by_source,
        ...(doc.events?.quota_wall_by_source && typeof doc.events.quota_wall_by_source === 'object'
          ? doc.events.quota_wall_by_source
          : {}),
      },
      subscription_started: nonNegativeInt(doc.events?.subscription_started),
      subscription_cancelled: nonNegativeInt(doc.events?.subscription_cancelled),
      subscription_payment_failed: nonNegativeInt(doc.events?.subscription_payment_failed),
      topup_paid: nonNegativeInt(doc.events?.topup_paid),
      plan_state_rendered: {
        ...base.events.plan_state_rendered,
        ...(doc.events?.plan_state_rendered && typeof doc.events.plan_state_rendered === 'object'
          ? doc.events.plan_state_rendered
          : {}),
      },
    },
    updatedAt: now.toISOString(),
  }
}

/**
 * Sanea los campos de un evento con allowlist estricta por nombre.
 * Ningún campo de contenido (título, cuerpo, markdown) ni PII (email) puede
 * sobrevivir a esta función.
 */
export function sanitizeMetricEvent(name, raw = {}) {
  if (!METRIC_EVENTS.includes(name)) return null
  switch (name) {
    case 'quota_wall_hit': {
      const reason =
        raw.reason === 'storage-over' || raw.reason === 'no-funds' ? raw.reason : undefined
      return {
        kind: normalizeKind(raw.kind),
        opsUsed: nonNegativeInt(raw.opsUsed),
        source: normalizeSource(raw.source),
        ...(reason ? { reason } : {}),
      }
    }
    case 'subscription_started':
      return {
        provider: typeof raw.provider === 'string' && raw.provider ? raw.provider.slice(0, 32) : 'unknown',
        priceUsd: roundUsd(raw.priceUsd ?? 0),
      }
    case 'subscription_cancelled':
      return {
        provider: typeof raw.provider === 'string' && raw.provider ? raw.provider.slice(0, 32) : 'unknown',
        cancelAtPeriodEnd: Boolean(raw.cancelAtPeriodEnd),
      }
    case 'subscription_payment_failed':
      return {
        provider: typeof raw.provider === 'string' && raw.provider ? raw.provider.slice(0, 32) : 'unknown',
      }
    case 'topup_paid':
      return {
        provider: typeof raw.provider === 'string' && raw.provider ? raw.provider.slice(0, 32) : 'unknown',
        amountUsd: roundUsd(raw.amountUsd ?? 0),
      }
    case 'plan_state_rendered':
      return {
        planState: normalizePlanState(raw.planState ?? raw.state),
        source: normalizeSource(raw.source),
      }
    default:
      return null
  }
}

/** Todos los contadores del día en cero: la forma completa del incremento. */
function emptyDeltas() {
  const { day: _day, updatedAt: _updatedAt, ...counters } = emptyDailyMetrics('')
  return counters
}

/**
 * Aplica un evento y/o transición de cuenta + ingreso dentro de una transacción
 * ya abierta. Lee solo `metricsAccounts/{uid}` (propio de la cuenta, sin
 * contención) y lo hace antes de escribir, como exige Firestore. El agregado
 * global recibe un incremento ciego.
 *
 * `once` limita el evento a uno por cuenta y por día para esa clave: un cliente
 * que reintenta contra el muro es una cuenta frenada, no cien.
 */
export async function applyMetricsUpdateTx(
  tx,
  {
    uid = null,
    state = null,
    paid = null,
    subscriberThrough = null,
    activity = true,
    event = null,
    once = null,
    revenue = null,
    now = new Date(),
  }
) {
  const day = dayKey(now)
  const hasUid = typeof uid === 'string' && uid !== ''
  const accountPath = hasUid ? docPath.metricsAccount(uid) : null
  const prev = hasUid && (state !== null || once) ? await tx.get(accountPath) : null

  const deltas = emptyDeltas()
  const account = {}
  let changed = false

  // Una instancia con el reloj atrasado puede llegar con el día anterior: el
  // documento ya avanzó y no se retrocede.
  if (hasUid && state !== null && !(prev?.day > day)) {
    const sameDay = prev?.day === day
    const nextState = normalizeAccountState(state)
    // Pagar en el día no se deshace: quien recargó y sigue escribiendo dentro de
    // la cuota gratuita vuelve a `free`, pero hoy fue una cuenta paga.
    const wasPaid = sameDay && Boolean(prev.paid)
    const nextPaid = wasPaid || (typeof paid === 'boolean' ? paid : PAID_STATES.has(nextState))
    const wasActive = sameDay && prev.lastActiveDay === day
    const countsActivity = activity && !wasActive

    if (!sameDay || prev.state !== nextState || wasPaid !== nextPaid || countsActivity) {
      if (countsActivity) deltas.activeAccounts += 1
      if (sameDay) deltas.accountsByState[normalizeAccountState(prev.state)] -= 1
      deltas.accountsByState[nextState] += 1
      if (nextPaid && !wasPaid) deltas.paidAccounts += 1
      const nextLastActiveDay = activity ? day : (prev?.lastActiveDay ?? null)
      const nextLastPaidDay = nextPaid ? day : (prev?.lastPaidDay ?? null)
      const nextLastActivePaidDay =
        nextLastActiveDay && nextLastPaidDay
          ? nextLastActiveDay <= nextLastPaidDay
            ? nextLastActiveDay
            : nextLastPaidDay
          : null
      Object.assign(account, {
        day,
        state: nextState,
        paid: nextPaid,
        ...(activity ? { lastActiveDay: day } : {}),
        ...(nextPaid ? { lastPaidDay: day } : {}),
        ...(nextLastActivePaidDay ? { lastActivePaidDay: nextLastActivePaidDay } : {}),
      })
      changed = true
    }
  }

  if (hasUid && subscriberThrough) {
    account.subscriberThrough = subscriberThrough
    changed = true
  }

  const seen = prev?.eventsDay === day && Array.isArray(prev.eventsSeen) ? prev.eventsSeen : []
  const props = event && typeof event === 'object' ? sanitizeMetricEvent(event.name, event) : null
  const counts = props !== null && !(once && seen.includes(once))
  if (counts) {
    if (event.name === 'quota_wall_hit') {
      deltas.events.quota_wall_hit[props.kind] += 1
      deltas.events.quota_wall_by_source[props.source] += 1
    } else if (event.name === 'plan_state_rendered') {
      deltas.events.plan_state_rendered[props.planState] += 1
    } else {
      deltas.events[event.name] += 1
    }
    if (once && hasUid) Object.assign(account, { eventsDay: day, eventsSeen: [...seen, once] })
    changed = true
  }

  if (revenue && typeof revenue === 'object') {
    const subUsd = Math.max(0, roundUsd(revenue.subscriptionUsd ?? 0))
    const topupUsd = Math.max(0, roundUsd(revenue.topupUsd ?? 0))
    deltas.subscriptionRevenueUsd += subUsd
    deltas.topupRevenueUsd += topupUsd
    deltas.totalRevenueUsd += roundUsd(subUsd + topupUsd)
    if (subUsd + topupUsd > 0) changed = true
  }

  if (!changed) return false

  tx.increment(docPath.metricsDaily(day), deltas, { day, updatedAt: now.toISOString() })
  if (Object.keys(account).length > 0) {
    tx.set(accountPath, { ...account, updatedAt: now.toISOString() }, { merge: true })
  }
  if (counts) {
    tx.set(docPath.metricsEvent(tx.newId()), {
      name: event.name,
      day,
      at: now.toISOString(),
      ...(hasUid ? { uid } : {}),
      ...props,
    })
  }
  return true
}

/**
 * Cuenta activa del día y cambio de estado. Va en su propia transacción,
 * después del commit de la escritura del usuario (ver `executeNoteOperation`).
 */
export async function recordAccountActivity(store, { uid, state, now = new Date() }) {
  return store.runTransaction((tx) => applyMetricsUpdateTx(tx, { uid, state, now }))
}

/**
 * Registra un muro de cuota en una transacción independiente (se usa cuando
 * la transacción principal devolvió 402 y sus escrituras se descartaron).
 */
export async function recordQuotaWallHit(
  store,
  { uid = null, kind = 'human', opsUsed = 0, source = 'web', reason, state = 'free-exhausted', now = new Date() }
) {
  return store.runTransaction((tx) =>
    applyMetricsUpdateTx(tx, {
      uid,
      state,
      event: { name: 'quota_wall_hit', kind, opsUsed, source, reason },
      once: `wall:${normalizeKind(kind)}`,
      now,
    })
  )
}

/**
 * Registra un evento permitido desde cliente/CLI/MCP (`quota_wall_hit` o
 * `plan_state_rendered`). Rechaza cualquier evento de facturación.
 *
 * Cada cuenta suma a lo sumo un evento por día y por variante (2 muros + 3
 * estados), así que un cliente en bucle no puede inflar el agregado ni llenar
 * `metricsEvents`, tampoco repartiéndose entre instancias.
 */
export async function recordClientMetricEvent(
  store,
  { uid, name, payload = {}, subscribed = false, now = new Date() }
) {
  if (!uid) return { ok: false, status: 401, error: 'unauthenticated' }
  if (!CLIENT_METRIC_EVENTS.includes(name)) {
    return { ok: false, status: 400, error: 'invalid-metric-event' }
  }
  const props = sanitizeMetricEvent(name, payload ?? {})
  // El cliente web no carga la suscripción hasta que se abre Ajustes: el claim
  // del token ya verificado sabe si hay plan y corrige un `free` prematuro.
  if (name === 'plan_state_rendered' && subscribed) props.planState = 'subscribed'
  const once = name === 'quota_wall_hit' ? `wall:${props.kind}` : `plan:${props.planState}`
  // El nombre validado va al final: un `props.name` del cliente no puede
  // reescribirlo (p. ej. a `subscription_started`, que suma ingreso).
  await store.runTransaction((tx) =>
    applyMetricsUpdateTx(tx, { uid, event: { ...props, name }, once, now })
  )
  return { ok: true, name, day: dayKey(now) }
}

/** Lista los días calendario UTC de la ventana `[now - (days - 1), now]`. */
export function windowDaysList(days = 30, now = new Date()) {
  const clamped = Math.max(1, Math.min(365, Math.floor(Number(days) || 30)))
  const list = []
  const baseUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  for (let offset = clamped - 1; offset >= 0; offset -= 1) {
    list.push(dayKey(new Date(baseUtc - offset * 86_400_000)))
  }
  return list
}

/**
 * Consulta única que devuelve los KPIs del período: MAU, cuentas pagas,
 * conversión free→pago, ARPU, churn mensual y desglose de muros de cuota.
 */
export async function getMetricsSummary(store, { days = 30, now = new Date() } = {}) {
  const dayList = windowDaysList(days, now)
  // La ventana termina hoy, así que "activa en la ventana" es "último día activo
  // dentro de la ventana": unos `count()` y un documento por día, sin importar
  // cuántas cuentas haya.
  const [mau, paidAccounts, activePaidAccounts, subscribers, ...dailyDocs] = await Promise.all([
    store.countSince(docPath.metricsAccounts(), 'lastActiveDay', dayList[0]),
    store.countSince(docPath.metricsAccounts(), 'lastPaidDay', dayList[0]),
    store.countSince(docPath.metricsAccounts(), 'lastActivePaidDay', dayList[0]),
    store.countSince(docPath.metricsAccounts(), 'subscriberThrough', dayList[0]),
    ...dayList.map((day) => store.readDoc(docPath.metricsDaily(day))),
  ])

  let subscriptionRevenueUsd = 0
  let topupRevenueUsd = 0
  let started = 0
  let cancelled = 0
  let paymentFailed = 0
  let quotaHuman = 0
  let quotaAgent = 0
  const bySource = Object.fromEntries(METRIC_SOURCES.map((source) => [source, 0]))
  const planStatesRendered = Object.fromEntries(PLAN_RENDER_STATES.map((state) => [state, 0]))

  const daily = []
  for (let index = 0; index < dayList.length; index += 1) {
    const day = dayList[index]
    const rawDoc = dailyDocs[index]
    if (!rawDoc) continue

    const doc = cloneDaily(rawDoc, day, now)
    subscriptionRevenueUsd = roundUsd(subscriptionRevenueUsd + doc.subscriptionRevenueUsd)
    topupRevenueUsd = roundUsd(topupRevenueUsd + doc.topupRevenueUsd)
    started += doc.events.subscription_started
    cancelled += doc.events.subscription_cancelled
    paymentFailed += doc.events.subscription_payment_failed
    quotaHuman += doc.events.quota_wall_hit.human
    quotaAgent += doc.events.quota_wall_hit.agent
    for (const source of METRIC_SOURCES) {
      bySource[source] += nonNegativeInt(doc.events.quota_wall_by_source[source])
    }
    for (const state of PLAN_RENDER_STATES) {
      planStatesRendered[state] += nonNegativeInt(doc.events.plan_state_rendered[state])
    }

    daily.push({
      day,
      activeAccounts: doc.activeAccounts,
      paidAccounts: doc.paidAccounts,
      accountsByState: doc.accountsByState,
      revenueUsd: doc.totalRevenueUsd,
      subscriptionRevenueUsd: doc.subscriptionRevenueUsd,
      topupRevenueUsd: doc.topupRevenueUsd,
      quotaWalls: {
        human: doc.events.quota_wall_hit.human,
        agent: doc.events.quota_wall_hit.agent,
      },
      subscriptions: {
        started: doc.events.subscription_started,
        cancelled: doc.events.subscription_cancelled,
        paymentFailed: doc.events.subscription_payment_failed,
      },
      topups: doc.events.topup_paid,
    })
  }

  const totalRevenueUsd = roundUsd(subscriptionRevenueUsd + topupRevenueUsd)
  const conversionRate = mau > 0 ? roundRate(activePaidAccounts / mau) : 0
  const arpu = paidAccounts > 0 ? roundUsd(totalRevenueUsd / paidAccounts) : 0
  // Solo suscriptores: quien nada más recargó no puede darse de baja. Una cuenta
  // que se da de baja dos veces en la ventana no lleva la tasa por encima de 1.
  const churned = Math.min(cancelled, subscribers)
  const windowMonths = dayList.length / 30
  const monthlyChurnRate =
    subscribers > 0 ? roundRate(churned / subscribers / windowMonths) : 0

  return {
    windowDays: dayList.length,
    fromDay: dayList[0],
    toDay: dayList[dayList.length - 1],
    mau,
    paidAccounts,
    conversionRate,
    revenue: {
      totalUsd: totalRevenueUsd,
      subscriptionUsd: subscriptionRevenueUsd,
      topupUsd: topupRevenueUsd,
    },
    arpu,
    churn: {
      subscribers,
      started,
      cancelled,
      paymentFailed,
      monthlyChurnRate,
    },
    quotaWalls: {
      human: quotaHuman,
      agent: quotaAgent,
      bySource,
    },
    planStatesRendered,
    daily,
  }
}
