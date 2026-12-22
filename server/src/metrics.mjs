// Analítica server-side del modelo dual (suscripción humana + prepago agentes).
//
// Principios:
//   - Sin PII ni contenido: una allowlist explícita por evento impide guardar
//     títulos, cuerpos de notas o emails aunque un llamador los pase.
//   - Agregado server-side: contadores diarios en `metricsDaily/{day}` con
//     snapshot por cuenta en `metricsDaily/{day}/accounts/{uid}` para no
//     duplicar usuarios activos ni arrastrar arrays sin cota.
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
    accountsByState: {
      ...base.accountsByState,
      ...(doc.accountsByState && typeof doc.accountsByState === 'object'
        ? doc.accountsByState
        : {}),
    },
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

/**
 * Aplica un evento y/o transición de cuenta + ingreso al agregado diario
 * dentro de una transacción ya abierta. Lee siempre antes de escribir para
 * respetar el contrato de Firestore.
 */
export async function applyMetricsUpdateTx(
  tx,
  { uid = null, state = null, paid = null, event = null, revenue = null, now = new Date() }
) {
  const day = dayKey(now)
  const dailyPath = docPath.metricsDaily(day)
  const daily = cloneDaily(await tx.get(dailyPath), day, now)

  let accountWrite = null
  if (typeof uid === 'string' && uid && state !== null) {
    const nextState = normalizeAccountState(state)
    const nextPaid = typeof paid === 'boolean' ? paid : PAID_STATES.has(nextState)
    const accountPath = docPath.metricsDailyAccount(day, uid)
    const prev = await tx.get(accountPath)

    if (!prev) {
      daily.activeAccounts += 1
      daily.accountsByState[nextState] = nonNegativeInt(daily.accountsByState[nextState]) + 1
      if (nextPaid) daily.paidAccounts += 1
    } else {
      const prevState = normalizeAccountState(prev.state)
      const prevPaid = Boolean(prev.paid)
      if (prevState !== nextState) {
        daily.accountsByState[prevState] = Math.max(0, nonNegativeInt(daily.accountsByState[prevState]) - 1)
        daily.accountsByState[nextState] = nonNegativeInt(daily.accountsByState[nextState]) + 1
      }
      if (prevPaid !== nextPaid) {
        daily.paidAccounts = Math.max(0, daily.paidAccounts + (nextPaid ? 1 : -1))
      }
    }

    accountWrite = {
      path: accountPath,
      data: {
        day,
        state: nextState,
        paid: nextPaid,
        updatedAt: now.toISOString(),
      },
    }
  }

  let eventWrite = null
  if (event && typeof event === 'object') {
    const props = sanitizeMetricEvent(event.name, event)
    if (props) {
      if (event.name === 'quota_wall_hit') {
        daily.events.quota_wall_hit[props.kind] =
          nonNegativeInt(daily.events.quota_wall_hit[props.kind]) + 1
        daily.events.quota_wall_by_source[props.source] =
          nonNegativeInt(daily.events.quota_wall_by_source[props.source]) + 1
      } else if (event.name === 'plan_state_rendered') {
        daily.events.plan_state_rendered[props.planState] =
          nonNegativeInt(daily.events.plan_state_rendered[props.planState]) + 1
      } else {
        daily.events[event.name] = nonNegativeInt(daily.events[event.name]) + 1
      }

      eventWrite = {
        path: docPath.metricsEvent(tx.newId()),
        data: {
          name: event.name,
          day,
          at: now.toISOString(),
          ...(typeof uid === 'string' && uid ? { uid } : {}),
          ...props,
        },
      }
    }
  }

  if (revenue && typeof revenue === 'object') {
    const subUsd = roundUsd(revenue.subscriptionUsd ?? 0)
    const topupUsd = roundUsd(revenue.topupUsd ?? 0)
    if (subUsd > 0) daily.subscriptionRevenueUsd = roundUsd(daily.subscriptionRevenueUsd + subUsd)
    if (topupUsd > 0) daily.topupRevenueUsd = roundUsd(daily.topupRevenueUsd + topupUsd)
    daily.totalRevenueUsd = roundUsd(daily.subscriptionRevenueUsd + daily.topupRevenueUsd)
  }

  tx.set(dailyPath, daily)
  if (accountWrite) tx.set(accountWrite.path, accountWrite.data)
  if (eventWrite) tx.set(eventWrite.path, eventWrite.data)
  return daily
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
      event: {
        name: 'quota_wall_hit',
        kind,
        opsUsed,
        source,
        reason,
      },
      now,
    })
  )
}

/**
 * Registra un evento permitido desde cliente/CLI/MCP (`quota_wall_hit` o
 * `plan_state_rendered`). Rechaza cualquier evento de facturación.
 */
export async function recordClientMetricEvent(store, { uid, name, payload = {}, now = new Date() }) {
  if (!uid) return { ok: false, status: 401, error: 'unauthenticated' }
  if (!CLIENT_METRIC_EVENTS.includes(name)) {
    return { ok: false, status: 400, error: 'invalid-metric-event' }
  }
  // El nombre validado va al final: un `props.name` del cliente no puede
  // reescribirlo (p. ej. a `subscription_started`, que suma ingreso).
  const event = { ...payload, name }
  await store.runTransaction((tx) =>
    applyMetricsUpdateTx(tx, {
      uid,
      event,
      now,
    })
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
  const dailyDocs = await Promise.all(dayList.map((day) => store.readDoc(docPath.metricsDaily(day))))

  const uniqueActive = new Set()
  const uniquePaid = new Set()
  let fallbackMaxActive = 0
  let fallbackMaxPaid = 0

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

    fallbackMaxActive = Math.max(fallbackMaxActive, doc.activeAccounts)
    fallbackMaxPaid = Math.max(fallbackMaxPaid, doc.paidAccounts)

    if (typeof store.listCollection === 'function') {
      const accounts = await store.listCollection(`${docPath.metricsDaily(day)}/accounts`)
      for (const entry of accounts) {
        if (!entry?.id) continue
        uniqueActive.add(entry.id)
        if (entry.data?.paid || PAID_STATES.has(entry.data?.state)) uniquePaid.add(entry.id)
      }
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

  const mau = uniqueActive.size > 0 ? uniqueActive.size : fallbackMaxActive
  const paidAccounts = uniquePaid.size > 0 ? uniquePaid.size : fallbackMaxPaid
  const totalRevenueUsd = roundUsd(subscriptionRevenueUsd + topupRevenueUsd)
  const conversionRate = mau > 0 ? roundRate(paidAccounts / mau) : 0
  const arpu = paidAccounts > 0 ? roundUsd(totalRevenueUsd / paidAccounts) : 0
  const churnBase = Math.max(paidAccounts, started)
  const monthlyChurnRate = churnBase > 0 ? roundRate(cancelled / churnBase) : 0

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
