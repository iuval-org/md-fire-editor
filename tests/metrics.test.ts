// Analítica server-side del modelo dual (ticket #11):
// eventos sin PII/contenido, contadores diarios y consulta única de KPIs.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createMemoryStore } from '../server/src/memory.mjs'
import { RestStore } from '../agent/firestore-rest.mjs'
import { deleteNoteOperation, executeNoteOperation, docPath } from '../server/src/core.mjs'
import { applySubscriptionEvent, creditTopUp } from '../server/src/billing.mjs'
import { createProxyHandler } from '../server/src/http.mjs'
import {
  getMetricsSummary,
  recordClientMetricEvent,
  sanitizeMetricEvent,
} from '../server/src/metrics.mjs'
import { EVENTS, planStateForAnalytics } from '../src/lib/analytics'

vi.mock('../src/firebase', () => ({
  db: null,
  auth: { currentUser: { getIdToken: async () => 'user-tok' } },
  getAppCheckToken: async () => 'valid-appcheck',
}))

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
      emailVerified: true,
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
      emailVerified: true,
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

    const events = [...store.docs].filter(([path]) => path.startsWith('metricsEvents/'))
    expect(events).toHaveLength(2)
    for (const [, data] of events) {
      expect(data).not.toHaveProperty('email')
      expect(data).not.toHaveProperty('title')
      expect(data).not.toHaveProperty('markdown')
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

    // 1 cuenta activa en la ventana (u_free); las 3 de billing no registraron actividad de app.
    await executeNoteOperation(store, {
      senderUid: 'u_free',
      noteId: 'n_free',
      kind: 'block',
      opId: 'op_free_0001',
      payload: block(),
      now: dayAgo,
      emailVerified: true,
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
      mau: 1,
      paidAccounts: 3,
      conversionRate: 0,
      revenue: {
        topupUsd: 10,
        subscriptionUsd: 10,
        totalUsd: 20,
      },
      churn: {
        subscribers: 2,
        started: 2,
        cancelled: 1,
        paymentFailed: 1,
      },
    })
    expect(okRes.json.arpu).toBeCloseTo(6.666667, 5)
    // 1 baja sobre 2 suscriptores: la cuenta que solo recargó no entra en la base.
    expect(okRes.json.churn.monthlyChurnRate).toBe(0.5)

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

const at = (iso: string) => new Date(iso)

describe('ingreso de la suscripción por período pago', () => {
  const sub = (
    store: ReturnType<typeof createMemoryStore>,
    eventId: string,
    when: string,
    status: string,
    currentPeriodEnd: string
  ) =>
    applySubscriptionEvent(
      store,
      { uid: 'u', provider: 'polar', subscriptionId: 's', eventId, status, currentPeriodEnd, eventAt: when },
      { now: at(when) }
    )
  const JAN = '2027-01-01T12:00:00.000Z'
  const FEB = '2027-02-01T12:00:00.000Z'
  const MAR = '2027-03-01T12:00:00.000Z'

  it('cada renovación mensual suma una vez, y es una sola alta', async () => {
    const store = createMemoryStore()
    await sub(store, 'e1', '2026-12-01T12:00:00.000Z', 'active', JAN)
    await sub(store, 'e2', JAN, 'active', FEB)
    await sub(store, 'e3', FEB, 'active', MAR)
    // Un reintento y un `updated` del mismo período no son otro cobro.
    await sub(store, 'e3', FEB, 'active', MAR)
    await sub(store, 'e4', '2027-02-02T12:00:00.000Z', 'active', MAR)

    const summary = await getMetricsSummary(store, { days: 90, now: at('2027-02-02T12:00:00.000Z') })
    expect(summary.revenue.subscriptionUsd).toBe(15)
    expect(summary.arpu).toBe(15)
    expect(summary.churn.started).toBe(1)
  })

  it('un pago fallido suma recién cuando se cobra, y no es un alta nueva', async () => {
    const store = createMemoryStore()
    await sub(store, 'e1', '2026-12-01T12:00:00.000Z', 'active', JAN)
    // La renovación falla: el proveedor ya corrió el período, pero no cobró.
    await sub(store, 'e2', JAN, 'grace', FEB)
    const during = await getMetricsSummary(store, { days: 90, now: at(JAN) })
    expect(during.revenue.subscriptionUsd).toBe(5)

    await sub(store, 'e3', '2027-01-03T12:00:00.000Z', 'active', FEB)
    const after = await getMetricsSummary(store, { days: 90, now: at('2027-01-03T12:00:00.000Z') })
    expect(after.revenue.subscriptionUsd).toBe(10)
    expect(after.churn).toMatchObject({ started: 1, paymentFailed: 1 })
  })

  it('un plan anterior a `billedThrough` no vuelve a contar el período en curso', async () => {
    const store = createMemoryStore({
      'profiles/u': {
        subscription: { status: 'active', currentPeriodEnd: JAN, eventAt: '2026-12-01T12:00:00.000Z' },
      },
    })
    await sub(store, 'e1', '2026-12-05T12:00:00.000Z', 'active', JAN)
    expect((await getMetricsSummary(store, { days: 90, now: at(JAN) })).revenue.subscriptionUsd).toBe(0)
    await sub(store, 'e2', JAN, 'active', FEB)
    expect((await getMetricsSummary(store, { days: 90, now: at(JAN) })).revenue.subscriptionUsd).toBe(5)
  })
})

/** Registra qué documentos toca cada transacción del store. */
function tracedStore(seed: Record<string, unknown>) {
  const store = createMemoryStore(seed)
  const transactions: { reads: string[]; writes: string[] }[] = []
  const run = store.runTransaction
  store.runTransaction = (fn: (tx: any) => Promise<any>) =>
    run((tx: any) => {
      const log = { reads: [] as string[], writes: [] as string[] }
      transactions.push(log)
      return fn({
        ...tx,
        get: (path: string) => (log.reads.push(path), tx.get(path)),
        set: (path: string, ...rest: unknown[]) => (log.writes.push(path), tx.set(path, ...rest)),
        increment: (path: string, ...rest: unknown[]) => (
          log.writes.push(path), tx.increment(path, ...rest)
        ),
      })
    })
  return { store, transactions }
}

describe('costo de medir', () => {
  const write = (store: any, opId: string, extra: Record<string, unknown> = {}) =>
    executeNoteOperation(store, {
      senderUid: 'u1',
      noteId: 'n1',
      kind: 'block',
      opId,
      payload: block(),
      now: NOW,
      emailVerified: true,
      ...extra,
    })

  it('la escritura del usuario no toca métricas; solo la primera del día anota la cuenta', async () => {
    const { store, transactions } = tracedStore({ 'notes/n1': noteDoc('u1') })
    await write(store, 'op_cost00001')
    expect(transactions).toHaveLength(2)
    expect([...transactions[0].reads, ...transactions[0].writes].join()).not.toContain('metrics')
    // El documento global se incrementa sin leerlo: nadie compite por él.
    expect(transactions[1].reads).toEqual(['metricsAccounts/u1'])

    transactions.length = 0
    for (let i = 2; i <= 20; i += 1) await write(store, `op_cost000${String(i).padStart(2, '0')}`)
    expect(transactions).toHaveLength(19)
    expect(JSON.stringify(transactions)).not.toContain('metrics')
    expect((await getMetricsSummary(store, { now: NOW })).mau).toBe(1)
  })

  it('la escritura de agente de un suscriptor no lo anota como cuenta gratuita', async () => {
    const store = createMemoryStore({ 'notes/n1': noteDoc('u1') })
    const claims = { subscriptionUntil: NOW.getTime() / 1000 + 86_400 }
    const agent = await write(store, 'op_agent0001', { actor: 'agent', source: 'cli', claims })
    // El plan no cubre al agente, pero la cuenta sigue siendo paga.
    expect(agent).toMatchObject({ subscribed: false, state: 'free' })
    await write(store, 'op_human0001', { claims })
    const summary = await getMetricsSummary(store, { now: NOW })
    expect(summary).toMatchObject({ mau: 1, paidAccounts: 1 })
    expect(summary.daily[0].accountsByState).toMatchObject({ subscribed: 1, free: 0 })
  })

  it('un borrado de agente como primera operación del día cuenta la cuenta activa', async () => {
    const store = createMemoryStore({ 'notes/n1': noteDoc('u1'), 'notes/n2': noteDoc('u1') })
    await deleteNoteOperation(store, { senderUid: 'u1', noteId: 'n2', actor: 'agent', now: NOW })
    await write(store, 'op_after0001')
    expect((await getMetricsSummary(store, { now: NOW })).mau).toBe(1)
  })

  it('reintentar contra el muro cuenta una cuenta frenada, no cada intento', async () => {
    const store = createMemoryStore({ 'notes/n1': noteDoc('u1') })
    for (let i = 0; i < 5; i += 1) {
      expect((await write(store, `op_wall0000${i}`, { quota: 0 })).status).toBe(402)
    }
    expect((await getMetricsSummary(store, { now: NOW })).quotaWalls.human).toBe(1)
  })

  it('el resumen no lee un documento por cuenta y deduplica entre días', async () => {
    const seed: Record<string, unknown> = {}
    for (let i = 0; i < 300; i += 1) {
      seed[`metricsAccounts/u${i}`] = {
        lastActiveDay: DAY,
        ...(i < 30 ? { lastPaidDay: DAY, lastActivePaidDay: DAY } : {}),
      }
    }
    // Fuera de la ventana de 30 días.
    seed['metricsAccounts/old'] = {
      lastActiveDay: '2026-11-21',
      lastPaidDay: '2026-11-21',
      lastActivePaidDay: '2026-11-21',
    }
    const store = createMemoryStore({ ...seed, 'notes/n1': noteDoc('u1') })
    await write(store, 'op_dedupe001', { now: at('2026-12-20T12:00:00.000Z') })
    await write(store, 'op_dedupe002')

    const readDoc = vi.spyOn(store, 'readDoc')
    const countSince = vi.spyOn(store, 'countSince')
    const summary = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(summary).toMatchObject({ mau: 300, paidAccounts: 30, conversionRate: 0.1 })
    expect(readDoc).toHaveBeenCalledTimes(30)
    expect(countSince).toHaveBeenCalledTimes(4)
  })

  it('quien recarga y sigue dentro de la cuota gratuita no deja de ser cuenta paga', async () => {
    const store = createMemoryStore({ 'notes/n1': noteDoc('u1') })
    await creditTopUp(store, { uid: 'u1', amountUsd: 10, eventId: 'o1', provider: 'polar', now: NOW })
    await write(store, 'op_paid00001')
    const summary = await getMetricsSummary(store, { now: NOW })
    expect(summary).toMatchObject({ mau: 1, paidAccounts: 1, arpu: 10 })
    expect(summary.daily[0]).toMatchObject({ activeAccounts: 1, paidAccounts: 1 })
  })
})

describe('eventos por HTTP', () => {
  let server: http.Server | null = null
  afterEach(async () => {
    vi.unstubAllEnvs()
    if (server) await new Promise((done) => server!.close(done))
    server = null
  })

  /** Proxy real en un puerto efímero; `fallback` atiende lo que no es `/v1`. */
  async function serve(store: any, options: any = {}, fallback?: http.RequestListener) {
    const handler = createProxyHandler({
      store,
      now: () => NOW,
      verifyIdToken: async (token: string) => ({
        uid: 'u1',
        email: null,
        emailVerified: true,
        claims: options.claims,
        token,
      }),
      verifyAppCheckToken: async (token: string) => (token === 'valid-appcheck' ? { appId: 'web' } : null),
      logger: { error: () => undefined },
      ...options,
    })
    server = http.createServer((req, res) =>
      fallback && !/^\/v1\/(notes|metrics)/.test(req.url ?? '') ? fallback(req, res) : void handler(req, res)
    )
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-tok', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  // Las dos cuotas están agotadas: el muro que se cuenta es el del pool que se cobró.
  it.each([
    ['cli', false, { human: 0, agent: 1 }],
    ['mcp', false, { human: 0, agent: 1 }],
    // El push de escritorio no manda la marca web: va al pool de agente (D16).
    ['desktop', false, { human: 0, agent: 1 }],
    [null, false, { human: 0, agent: 1 }],
    ['web', true, { human: 1, agent: 0 }],
    [null, true, { human: 1, agent: 0 }],
  ])('un 402 con origen %s y marca web %s cuenta el muro de quien corresponde', async (source, web, expected) => {
    const store = createMemoryStore({
      'notes/n1': noteDoc('u1'),
      [`allowance/u1/days/${DAY}`]: { agentOps: 700 },
    })
    const base = await serve(store, { quota: 0 })
    const response = await post(
      `${base}/v1/notes/n1/blocks`,
      { opId: 'op_route0001', block: block() },
      {
        ...(source ? { 'X-Firemd-Source': source } : {}),
        ...(web ? { 'X-FireMD-Client': 'web', 'X-Firebase-AppCheck': 'valid-appcheck' } : {}),
      }
    )
    expect(response.status).toBe(402)
    const { quotaWalls } = await getMetricsSummary(store, { now: NOW })
    expect(quotaWalls).toMatchObject(expected)
    expect(quotaWalls.bySource[source ?? 'web']).toBe(1)
  })

  it.each([
    ['append', ['append', 'n1', '--text', 'chau']],
    ['rm', ['rm', 'n1']],
  ])('la CLI real, frenada por el proxy en `%s`, cuenta un muro de agente', async (_name, args) => {
    const updatedAt = NOW.toISOString()
    const store = createMemoryStore({
      'notes/n1': { ...noteDoc('u1'), version: 1, updatedAt },
      'notes/n1/body/main': { markdown: 'hola' },
      [`allowance/u1/days/${DAY}`]: { agentOps: 700 },
    })
    // Firestore de mentira para las lecturas; la escritura va al proxy real.
    const base = await serve(store, {}, (req, res) => {
      const fields = req.url?.includes('/notes/n1/body/main')
        ? { markdown: { stringValue: 'hola' } }
        : req.url?.includes('/notes/n1')
          ? { title: { stringValue: 'T' }, version: { integerValue: '1' } }
          : null
      res.writeHead(fields ? 200 : 404, { 'Content-Type': 'application/json' })
      res.end(fields ? JSON.stringify({ name: 'x/n1', updateTime: updatedAt, fields }) : '{}')
    })
    const payload = Buffer.from(JSON.stringify({ user_id: 'u1' })).toString('base64url')
    const child = spawn(process.execPath, [resolve('agent/cli.mjs'), ...args], {
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        FIREMD_API_KEY: 'fake-key',
        FIREMD_ID_TOKEN: `h.${payload}.s`,
        // El Firestore de la CLI cuelga de `/v1/projects/**`; el proxy, de `/v1/notes/**`.
        FIRESTORE_EMULATOR_HOST: base.replace('http://', ''),
        FIREMD_PROXY_URL: base,
        XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'firemd-wall-')),
      },
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const code = await new Promise((done) => child.on('close', done))

    // English is the enforced default for the CLI (see `agent/i18n.mjs`).
    expect(stderr).toContain('Free agent quota exhausted')
    // 5 = `E_QUOTA` (muro de pago), distinto de 3 = `E_NOT_FOUND`.
    expect(code).toBe(5)
    expect(store.docs.has('notes/n1')).toBe(true)
    const { quotaWalls } = await getMetricsSummary(store, { now: NOW })
    expect(quotaWalls).toMatchObject({ human: 0, agent: 1, bySource: { cli: 1 } })
  })

  it('sin proxy, el aviso del tope diario de la CLI llega al agregado', async () => {
    const store = createMemoryStore()
    vi.stubEnv('FIREMD_PROXY_URL', await serve(store))
    const db = new RestStore({ projectId: 'demo', token: 'user-tok' })
    await db.reportQuotaWall({ source: 'cli', opsUsed: 700 })
    await db.reportQuotaWall({ source: 'cli', opsUsed: 701 })
    const { quotaWalls } = await getMetricsSummary(store, { now: NOW })
    expect(quotaWalls).toMatchObject({ human: 0, agent: 1, bySource: { cli: 1 } })
  })

  it('el cliente web llega al agregado del servidor, y el claim corrige un `free` prematuro', async () => {
    const store = createMemoryStore()
    const options = { claims: {} as Record<string, unknown> }
    const base = await serve(store, {
      verifyIdToken: async () => ({ uid: 'u1', email: null, claims: options.claims }),
    })
    vi.stubEnv('VITE_PROXY_URL', base)
    vi.resetModules()
    const { reportPlanState } = await import('../src/lib/planMetrics')
    const rendered = async () => (await getMetricsSummary(store, { now: NOW })).planStatesRendered

    reportPlanState('u1', 'free')
    reportPlanState('u1', 'free')
    await vi.waitFor(async () => expect(await rendered()).toEqual({ free: 1, subscribed: 0, exhausted: 0 }))
    reportPlanState('u1', 'exhausted')
    await vi.waitFor(async () => expect((await rendered()).exhausted).toBe(1))

    options.claims = { subscriptionUntil: NOW.getTime() / 1000 + 86_400 }
    reportPlanState('u2', 'free')
    await vi.waitFor(async () => expect(await rendered()).toEqual({ free: 1, subscribed: 1, exhausted: 1 }))
  })

  it('corta el bucle de un cliente por minuto y acota lo que una cuenta puede escribir', async () => {
    const store = createMemoryStore()
    const url = `${await serve(store)}/v1/metrics/event`
    const statuses: number[] = []
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await post(url, { name: 'quota_wall_hit', props: { kind: 'human' } })).status)
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(10)
    expect(statuses.slice(10)).toEqual([429, 429])

    // Aun sin límite por minuto (otra instancia), son 2 muros + 3 estados por día.
    for (let i = 0; i < 50; i += 1) {
      for (const payload of [{ kind: 'human' }, { kind: 'agent' }]) {
        await recordClientMetricEvent(store, { uid: 'u1', name: 'quota_wall_hit', payload, now: NOW })
      }
      for (const state of ['free', 'subscribed', 'exhausted']) {
        await recordClientMetricEvent(store, {
          uid: 'u1', name: 'plan_state_rendered', payload: { state }, now: NOW,
        })
      }
    }
    expect([...store.docs.keys()].filter((path) => path.startsWith('metricsEvents/'))).toHaveLength(5)
  })
})

describe('actividad vs webhooks y normalización mensual', () => {
  it('no cuenta pagos ni webhooks sin actividad como MAU y activa la conversión al usar la app', async () => {
    const store = createMemoryStore({
      'admins/admin1': { createdAt: NOW },
      'notes/n_payer': noteDoc('payer_1'),
      'notes/n_admin': noteDoc('admin1'),
    })

    // Solo webhook de recarga: cuenta paga, MAU 0, conversión 0.
    await creditTopUp(store, {
      uid: 'payer_1',
      amountUsd: 10,
      eventId: 'ord_only_webhook',
      provider: 'polar',
      now: NOW,
    })
    // Operación de admin no cuenta como actividad.
    await executeNoteOperation(store, {
      senderUid: 'admin1',
      noteId: 'n_admin',
      kind: 'block',
      opId: 'op_admin_0001',
      payload: block(),
      now: NOW,
    })

    const before = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(before.mau).toBe(0)
    expect(before.paidAccounts).toBe(1)
    expect(before.conversionRate).toBe(0)

    // Cuando el pagador abre la app y edita una nota, pasa a MAU 1 y conversión 1.
    await executeNoteOperation(store, {
      senderUid: 'payer_1',
      noteId: 'n_payer',
      kind: 'block',
      opId: 'op_payer_0001',
      payload: block(),
      now: NOW,
      emailVerified: true,
    })

    const after = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(after.mau).toBe(1)
    expect(after.paidAccounts).toBe(1)
    expect(after.conversionRate).toBe(1)
  })

  it('normaliza monthlyChurnRate a 30 días cuando la ventana es distinta', async () => {
    const store = createMemoryStore()
    await applySubscriptionEvent(
      store,
      {
        uid: 'u1',
        eventId: 'evt_s1',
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
        uid: 'u2',
        eventId: 'evt_s2',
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
        uid: 'u2',
        eventId: 'evt_c2',
        status: 'cancelled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        eventAt: NOW.toISOString(),
      },
      { now: NOW }
    )

    const m30 = await getMetricsSummary(store, { days: 30, now: NOW })
    const m90 = await getMetricsSummary(store, { days: 90, now: NOW })
    expect(m30.churn.monthlyChurnRate).toBeCloseTo(0.5, 4)
    expect(m90.churn.monthlyChurnRate).toBeCloseTo(0.5 / 3, 4)
  })
})

describe('suscripción y prepago en la misma cuenta', () => {
  const sub = (
    store: ReturnType<typeof createMemoryStore>,
    uid: string,
    status: string,
    when: string,
    currentPeriodEnd = PERIOD_END
  ) =>
    applySubscriptionEvent(
      store,
      { uid, provider: 'polar', eventId: `${uid}_${status}_${when.slice(0, 10)}`, status, currentPeriodEnd, eventAt: when },
      { now: at(when) }
    )
  const topUp = (store: ReturnType<typeof createMemoryStore>, uid: string, when: string) =>
    creditTopUp(store, { uid, amountUsd: 10, eventId: `ord_${uid}`, provider: 'polar', now: at(when) })

  it.each([
    [10, undefined, 'paid', true],
    [0.5, undefined, 'low', true],
    [0, undefined, 'free', false],
    [10, '2026-12-20T00:00:00.000Z', 'free', false],
  ])('al vencer el plan con saldo %s (vence %s) queda %s', async (balanceUsd, expiresAt, state, paid) => {
    const store = createMemoryStore()
    await topUp(store, 'u1', '2026-11-20T12:00:00.000Z')
    await sub(store, 'u1', 'active', '2026-11-21T12:00:00.000Z', NOW.toISOString())
    const credits = store.docs.get('credits/u1')
    store.docs.set('credits/u1', { ...credits, balanceUsd, ...(expiresAt ? { expiresAt } : {}) })
    await sub(store, 'u1', 'expired', NOW.toISOString(), NOW.toISOString())

    expect(await store.readDoc('metricsAccounts/u1')).toMatchObject({ state, paid })
    const daily = await store.readDoc(docPath.metricsDaily(DAY))
    expect(daily.accountsByState[state]).toBe(1)
    expect(daily.paidAccounts).toBe(paid ? 1 : 0)
  })

  it('el churn se mide sobre suscriptores, no sobre quienes solo recargaron', async () => {
    const store = createMemoryStore()
    await topUp(store, 'u_topup', NOW.toISOString())
    await sub(store, 'u_sub', 'active', '2026-12-10T12:00:00.000Z')
    await sub(store, 'u_sub', 'cancelled', NOW.toISOString())
    const summary = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(summary.paidAccounts).toBe(2)
    expect(summary.churn).toMatchObject({ subscribers: 1, cancelled: 1, monthlyChurnRate: 1 })
  })

  it('la base incluye planes vigentes sin eventos en la ventana y excluye bajas anteriores', async () => {
    const store = createMemoryStore()
    // Los dos pagaron hasta el 21 de enero; `u_gone` ya se había dado de baja antes.
    await sub(store, 'u_quiet', 'active', '2026-12-01T12:00:00.000Z')
    await sub(store, 'u_gone', 'active', '2026-12-01T12:00:00.000Z')
    await sub(store, 'u_gone', 'cancelled', '2026-12-02T12:00:00.000Z')
    await sub(store, 'u_gone', 'cancelled', '2026-12-20T12:00:00.000Z')
    const week = await getMetricsSummary(store, { days: 7, now: NOW })
    expect(week.churn).toMatchObject({ subscribers: 1, cancelled: 0, monthlyChurnRate: 0 })
  })

  it('vencer desde activo o en gracia cuenta como baja, igual que cancelar', async () => {
    const store = createMemoryStore()
    await sub(store, 'u_lapse', 'active', '2026-12-01T12:00:00.000Z')
    await sub(store, 'u_lapse', 'grace', '2026-12-20T12:00:00.000Z')
    await sub(store, 'u_lapse', 'expired', NOW.toISOString())
    const summary = await getMetricsSummary(store, { days: 30, now: NOW })
    expect(summary.churn).toMatchObject({ subscribers: 1, cancelled: 1, monthlyChurnRate: 1 })
  })
})
