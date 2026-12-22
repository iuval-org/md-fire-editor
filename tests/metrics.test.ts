// Analítica server-side del modelo dual (ticket #11):
// eventos sin PII/contenido, contadores diarios y consulta única de KPIs.
import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { createMemoryStore } from '../server/src/memory.mjs'
import { executeNoteOperation, docPath } from '../server/src/core.mjs'
import { applySubscriptionEvent, creditTopUp } from '../server/src/billing.mjs'
import { createProxyHandler } from '../server/src/http.mjs'
import {
  getMetricsSummary,
  recordClientMetricEvent,
  sanitizeMetricEvent,
} from '../server/src/metrics.mjs'
import { EVENTS, planStateForAnalytics } from '../src/lib/analytics'

const DAY = '2026-12-21'
const NOW = new Date('2026-12-21T12:00:00.000Z')
const PERIOD_END = '2027-01-21T12:00:00.000Z'

const block = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  jid: 1,
  hash: '0123456789ab',
  bytes: 12,
  data: 'AAECAwQFBgcICQoL',
  clientId: 42,
  ...overrides,
})

const noteDoc = (ownerId = 'u_free') => ({
  ownerId,
  folderId: null,
  aclSource: 'own',
  memberIds: [ownerId],
  roles: { [ownerId]: 'owner' },
  access: 'restricted',
  title: 'Secreto muy privado',
})

function mockRequest({ method = 'GET', url = '/', headers = {}, body = '' }) {
  const req = Readable.from(body ? [Buffer.from(body)] : []) as Readable & {
    method: string
    url: string
    headers: Record<string, string>
  }
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function mockResponse() {
  let status = 0
  let raw = ''
  const headers: Record<string, unknown> = {}
  return {
    get status() {
      return status
    },
    get json() {
      return raw ? JSON.parse(raw) : null
    },
    setHeader(name: string, value: unknown) {
      headers[name] = value
    },
    writeHead(code: number, nextHeaders: Record<string, unknown> = {}) {
      status = code
      Object.assign(headers, nextHeaders)
    },
    end(chunk = '') {
      raw += String(chunk)
    },
  }
}

describe('sanitización y privacidad (sin PII ni contenido)', () => {
  it('elimina emails, títulos y cuerpos de notas de cualquier evento', () => {
    const cleanWall = sanitizeMetricEvent('quota_wall_hit', {
      kind: 'agent',
      opsUsed: 705,
      source: 'mcp',
      email: 'alice@example.com',
      title: 'Mi nota secreta',
      markdown: 'Contenido privado',
      body: 'Más contenido',
    })
    expect(cleanWall).toEqual({ kind: 'agent', opsUsed: 705, source: 'mcp' })
    expect(cleanWall).not.toHaveProperty('email')
    expect(cleanWall).not.toHaveProperty('title')
    expect(cleanWall).not.toHaveProperty('markdown')
    expect(cleanWall).not.toHaveProperty('body')

    const cleanTopup = sanitizeMetricEvent('topup_paid', {
      provider: 'polar',
      amountUsd: 20,
      email: 'bob@example.com',
    })
    expect(cleanTopup).toEqual({ provider: 'polar', amountUsd: 20 })

    const cleanPlan = sanitizeMetricEvent('plan_state_rendered', {
      state: 'suscrito',
      source: 'desktop',
      title: 'Ignorado',
    })
    expect(cleanPlan).toEqual({ planState: 'subscribed', source: 'desktop' })
  })

  it('normaliza eventos nuevos en src/lib/analytics', () => {
    expect(EVENTS).toContain('quota_wall_hit')
    expect(EVENTS).toContain('plan_state_rendered')
    expect(planStateForAnalytics({ subscribed: true })).toBe('subscribed')
    expect(planStateForAnalytics({ subscribed: false, quotaState: 'free-exhausted' })).toBe('exhausted')
    expect(planStateForAnalytics({ subscribed: false, quotaState: 'pay-exhausted' })).toBe('exhausted')
    expect(planStateForAnalytics({ subscribed: false, quotaState: 'storage-over' })).toBe('exhausted')
    expect(planStateForAnalytics({ subscribed: false, quotaState: null })).toBe('free')
  })
})

describe('contadores diarios server-side', () => {
  it('registra el muro humano incluso cuando la operación devuelve 402 y se revierte la nota', async () => {
    const store = createMemoryStore({
      'notes/n1': noteDoc('u1'),
    })

    // Agota la cuota chica de 1 op y cae en el muro.
    const ok = await executeNoteOperation(store, {
      senderUid: 'u1',
      noteId: 'n1',
      kind: 'block',
      opId: 'op_first0001',
      payload: block(),
      quota: 1,
      now: NOW,
      source: 'desktop',
    })
    expect(ok.ok).toBe(true)

    const blocked = await executeNoteOperation(store, {
      senderUid: 'u1',
      noteId: 'n1',
      kind: 'block',
      opId: 'op_second002',
      payload: block({ jid: 2 }),
      quota: 1,
      now: NOW,
      source: 'desktop',
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.status).toBe(402)
    // El bloque rechazado NO se escribió.
    expect(store.docs.has('notes/n1/updates/op_second002')).toBe(false)

    // El contador diario sí registró 1 sola cuenta activa (transicionada a free-exhausted)
    // y el muro humano desde desktop.
    const daily = await store.readDoc(docPath.metricsDaily(DAY))
    expect(daily.activeAccounts).toBe(1)
    expect(daily.accountsByState['free-exhausted']).toBe(1)
    expect(daily.accountsByState.free).toBe(0)
    expect(daily.events.quota_wall_hit).toEqual({ human: 1, agent: 0 })
    expect(daily.events.quota_wall_by_source.desktop).toBe(1)
  })

  it('distingue muro humano de muro de agente y rechaza eventos de facturación desde el cliente', async () => {
    const store = createMemoryStore()

    const agentWall = await recordClientMetricEvent(store, {
      uid: 'u_agent',
      name: 'quota_wall_hit',
      payload: { kind: 'agent', opsUsed: 700, source: 'cli', email: 'no-guardar@x.com' },
      now: NOW,
    })
    expect(agentWall.ok).toBe(true)

    const humanWall = await recordClientMetricEvent(store, {
      uid: 'u_human',
      name: 'quota_wall_hit',
      payload: { kind: 'human', opsUsed: 6000, source: 'web' },
      now: NOW,
    })
    expect(humanWall.ok).toBe(true)

    const forged = await recordClientMetricEvent(store, {
      uid: 'u_human',
      name: 'topup_paid',
      payload: { amountUsd: 100 },
      now: NOW,
    })
    expect(forged).toEqual({ ok: false, status: 400, error: 'invalid-metric-event' })

    const events = await store.listCollection('metricsEvents')
    expect(events).toHaveLength(2)
    for (const entry of events) {
      expect(entry.data).not.toHaveProperty('email')
      expect(entry.data).not.toHaveProperty('title')
      expect(entry.data).not.toHaveProperty('markdown')
    }

    const summary = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(summary.quotaWalls.human).toBe(1)
    expect(summary.quotaWalls.agent).toBe(1)
    expect(summary.quotaWalls.bySource.cli).toBe(1)
    expect(summary.quotaWalls.bySource.web).toBe(1)
  })

  it('un `name` dentro de props del cliente no reescribe el evento validado', async () => {
    const store = createMemoryStore()
    const result = await recordClientMetricEvent(store, {
      uid: 'u_attacker',
      name: 'quota_wall_hit',
      payload: { name: 'subscription_started', provider: 'forged', priceUsd: 5, kind: 'human', source: 'web' },
      now: NOW,
    })
    expect(result.ok).toBe(true)
    const daily = await store.readDoc(docPath.metricsDaily(DAY))
    expect(daily.events.subscription_started).toBe(0)
    expect(daily.events.quota_wall_hit.human).toBe(1)
  })

  it('no duplica ingresos ni eventos en webhooks idempotentes', async () => {
    const store = createMemoryStore()

    await creditTopUp(store, {
      uid: 'u1',
      amountUsd: 10,
      eventId: 'ord_1',
      provider: 'polar',
      now: NOW,
    })
    await creditTopUp(store, {
      uid: 'u1',
      amountUsd: 10,
      eventId: 'ord_1',
      provider: 'polar',
      now: NOW,
    })

    await applySubscriptionEvent(
      store,
      {
        uid: 'u1',
        eventId: 'sub_evt_1',
        status: 'active',
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: NOW.toISOString(),
      },
      { now: NOW }
    )
    await applySubscriptionEvent(
      store,
      {
        uid: 'u1',
        eventId: 'sub_evt_1',
        status: 'active',
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: NOW.toISOString(),
      },
      { now: NOW }
    )

    const daily = await store.readDoc(docPath.metricsDaily(DAY))
    expect(daily.topupRevenueUsd).toBe(10)
    expect(daily.subscriptionRevenueUsd).toBe(5)
    expect(daily.totalRevenueUsd).toBe(15)
    expect(daily.events.topup_paid).toBe(1)
    expect(daily.events.subscription_started).toBe(1)
  })
})

describe('consulta única de KPIs (MAU, conversión, ARPU, churn)', () => {
  it('calcula todos los KPIs de los últimos 30 días en una sola llamada HTTP admin', async () => {
    const dayAgo = new Date('2026-12-10T12:00:00.000Z')
    const store = createMemoryStore({
      'admins/admin1': { createdAt: NOW },
      'notes/n_free': noteDoc('u_free'),
      'notes/n_sub': noteDoc('u_sub'),
      'notes/n_cancel': noteDoc('u_cancel'),
    })

    // 4 cuentas activas en la ventana: u_free (gratis), u_topup ($10), u_sub ($5), u_cancel ($5 y cancela)
    await executeNoteOperation(store, {
      senderUid: 'u_free',
      noteId: 'n_free',
      kind: 'block',
      opId: 'op_free_0001',
      payload: block(),
      now: dayAgo,
    })
    await creditTopUp(store, {
      uid: 'u_topup',
      amountUsd: 10,
      eventId: 'ord_t1',
      provider: 'polar',
      now: dayAgo,
    })
    await applySubscriptionEvent(
      store,
      {
        uid: 'u_sub',
        eventId: 'evt_sub_start',
        status: 'active',
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: dayAgo.toISOString(),
      },
      { now: dayAgo }
    )
    await applySubscriptionEvent(
      store,
      {
        uid: 'u_cancel',
        eventId: 'evt_c_start',
        status: 'active',
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: dayAgo.toISOString(),
      },
      { now: dayAgo }
    )
    await applySubscriptionEvent(
      store,
      {
        uid: 'u_cancel',
        eventId: 'evt_c_fail',
        status: 'grace',
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: '2026-12-15T12:00:00.000Z',
      },
      { now: new Date('2026-12-15T12:00:00.000Z') }
    )
    await applySubscriptionEvent(
      store,
      {
        uid: 'u_cancel',
        eventId: 'evt_c_end',
        status: 'cancelled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: NOW.toISOString(),
      },
      { now: NOW }
    )

    const handler = createProxyHandler({
      store,
      now: () => NOW,
      verifyIdToken: async (token) => {
        if (token === 'admin-tok') return { uid: 'admin1', email: 'a@x.com' }
        if (token === 'user-tok') return { uid: 'u_free', email: 'u@x.com' }
        return null
      },
    })

    // Un usuario común no puede consultar los KPIs globales.
    const forbiddenRes = mockResponse()
    await handler(
      mockRequest({
        method: 'GET',
        url: '/v1/admin/metrics?days=30',
        headers: { authorization: 'Bearer user-tok' },
      }),
      forbiddenRes
    )
    expect(forbiddenRes.status).toBe(403)

    // El admin obtiene todos los KPIs en una sola consulta.
    const okRes = mockResponse()
    await handler(
      mockRequest({
        method: 'GET',
        url: '/v1/admin/metrics?days=30',
        headers: { authorization: 'Bearer admin-tok' },
      }),
      okRes
    )
    expect(okRes.status).toBe(200)
    expect(okRes.json).toMatchObject({
      windowDays: 30,
      mau: 4,
      paidAccounts: 3,
      conversionRate: 0.75,
      revenue: {
        topupUsd: 10,
        subscriptionUsd: 10,
        totalUsd: 20,
      },
      churn: {
        started: 2,
        cancelled: 1,
        paymentFailed: 1,
      },
    })
    expect(okRes.json.arpu).toBeCloseTo(6.666667, 5)
    expect(okRes.json.churn.monthlyChurnRate).toBeCloseTo(0.3333, 4)

    // También verifica POST /v1/metrics/event para reportar estado renderizado.
    const eventRes = mockResponse()
    await handler(
      mockRequest({
        method: 'POST',
        url: '/v1/metrics/event',
        headers: { authorization: 'Bearer user-tok', 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'plan_state_rendered',
          props: { state: 'free', source: 'web', email: 'leak@x.com' },
        }),
      }),
      eventRes
    )
    expect(eventRes.status).toBe(200)
    const after = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(after.planStatesRendered.free).toBe(1)
  })
})
