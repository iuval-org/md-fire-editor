// Router del proxy sobre un servidor HTTP real y un puerto efímero: auth,
// idempotencia, rechazos 402, CORS y checkout. Sin emulador ni red externa.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProxyHandler } from '../server/src/http.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'
import { FREE_HUMAN_OPS } from '../server/src/core.mjs'
import { clientIp, createProxyRateLimiters, createRateLimiter } from '../server/src/rateLimit.mjs'

const now = new Date('2026-11-23T10:00:00.000Z')
const DAY = '2026-11-23'

const block = {
  v: 1,
  jid: 7,
  hash: '0123456789ab',
  bytes: 12,
  data: 'AAECAwQFBgcICQoL',
  clientId: 42,
}

function noteDoc(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 'owner',
    folderId: null,
    aclSource: 'own',
    memberIds: ['owner'],
    roles: { owner: 'owner' },
    access: 'restricted',
    title: 'Nota',
    ...overrides,
  }
}

let server: http.Server
let base = ''
let store: ReturnType<typeof createMemoryStore>
let checkout: { createSession: ReturnType<typeof vi.fn>; parseWebhook: ReturnType<typeof vi.fn> }

async function start(seed: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  store = createMemoryStore({ 'notes/n1': noteDoc(), ...seed })
  checkout = {
    createSession: vi.fn(async ({ uid, packUsd }: { uid: string; packUsd: number }) => ({
      url: `https://checkout.test/${packUsd}?uid=${uid}`,
      id: 'cs_1',
    })),
    createSubscriptionSession: vi.fn(async ({ uid }: { uid: string }) => ({
      url: `https://checkout.test/sub?uid=${uid}`,
      id: 'cs_sub',
    })),
    subscriptionEnabled: true,
    parseWebhook: vi.fn(async (raw: string) => JSON.parse(raw)),
  }
  const handler = createProxyHandler({
    store,
    verifyIdToken: async (token: string) => {
      if (token === 'good') return { uid: 'owner', email: 'o@x', emailVerified: true }
      if (token === 'unverified') return { uid: 'owner', email: 'o@x', emailVerified: false }
      if (token === 'other') return { uid: 'other', email: 'other@x', emailVerified: true }
      // Token con el claim del plan (D15): el proxy no lee nada extra.
      if (token === 'sub') {
        return {
          uid: 'owner',
          email: 'o@x',
          emailVerified: true,
          claims: { subscription: true, subscriptionUntil: Math.floor(now.getTime() / 1000) + 30 * 86_400 },
        }
      }
      if (token === 'agent-claim') {
        return {
          uid: 'owner',
          email: 'o@x',
          emailVerified: true,
          claims: {
            agent: true,
            firebase: { sign_in_provider: 'google.com' },
            subscription: true,
            subscriptionUntil: Math.floor(now.getTime() / 1000) + 30 * 86_400,
          },
        }
      }
      return null
    },
    verifyAppCheckToken: async (token: string) => (token === 'valid-appcheck' ? { appId: 'web' } : null),
    checkout,
    now: () => now,
    allowedOrigins: ['https://app.test'],
    logger: { error: () => undefined },
    ...options,
  })
  server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  base = `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  if (!server?.listening) return
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  expect(address).not.toBeNull()
})

// `post` y `del` hablan como la app web (marca + token de App Check verificado);
// `unmarked` es un cliente a mano o el escritorio, que no mandan la marca.
const WEB = { 'X-FireMD-Client': 'web', 'X-Firebase-AppCheck': 'valid-appcheck' }

const post = (path: string, body: unknown, token = 'good', headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...WEB,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  })

const del = (path: string, token = 'good') =>
  fetch(`${base}${path}`, {
    method: 'DELETE',
    headers: { ...WEB, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  })

const unmarked = (
  method: 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  token = 'good',
  headers: Record<string, string> = {}
) =>
  fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

describe('proxy HTTP', () => {
  beforeEach(async () => {
    await start()
  })

  it('responde el health check', async () => {
    const response = await fetch(`${base}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  it('rechaza sin token y con token inválido', async () => {
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_aaaaaaaaaaaa', block }, '')).status).toBe(401)
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_aaaaaaaaaaaa', block }, 'bad')).status).toBe(401)
  })

  it('aplica un bloque y devuelve el recibo', async () => {
    const response = await post('/v1/notes/n1/blocks', { opId: 'op_aaaaaaaaaaaa', block })
    const receipt = await response.json()

    expect(response.status).toBe(200)
    expect(receipt).toMatchObject({
      ok: true,
      id: 'op_aaaaaaaaaaaa',
      idempotent: false,
      chargeUsd: 0,
      state: 'free',
    })
    expect(receipt.allowance).toMatchObject({ day: DAY, humanOps: 1, opsUsed: 1, quota: FREE_HUMAN_OPS })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(true)
  })

  it('responde 402 con el estado cuando no hay saldo ni cuota', async () => {
    // Bucket viejo: `opsUsed` es el nombre anterior de `humanOps` y se sigue
    // leyendo, así que un día escrito antes del split también frena.
    await start({ [`allowance/owner/days/${DAY}`]: { day: DAY, opsUsed: FREE_HUMAN_OPS } })
    const response = await post('/v1/notes/n1/blocks', { opId: 'op_bbbbbbbbbbbb', block })
    const body = await response.json()

    expect(response.status).toBe(402)
    expect(body).toMatchObject({ ok: false, error: 'no-funds', state: 'free-exhausted' })
    expect(body.allowance).toMatchObject({ day: DAY, humanOps: FREE_HUMAN_OPS })
  })

  it('un payload inválido no escribe ni cobra', async () => {
    const response = await post('/v1/notes/n1/blocks', {
      opId: 'op_cccccccccccc',
      block: { ...block, hash: 'nope' },
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid-hash' })
    expect(store.docs.has('notes/n1/updates/op_cccccccccccc')).toBe(false)
  })

  it('guarda el body por la misma puerta', async () => {
    const response = await post('/v1/notes/n1/body', {
      opId: 'op_bodyaaaaaaaa',
      body: { markdown: '# hola', title: 'Nueva', version: 3 },
    })
    const receipt = await response.json()

    expect(response.status).toBe(200)
    expect(receipt.allowance.humanOps).toBe(3)
    expect(store.docs.get('notes/n1/body/main')).toMatchObject({ markdown: '# hola' })
    expect(store.docs.get('notes/n1')).toMatchObject({ title: 'Nueva' })
  })

  it('el body con expectedVersion viejo responde 409 sin escribir', async () => {
    // El escritorio manda la versión que leyó: si el remoto ya cambió, no pisa.
    await start({ 'notes/n1': noteDoc({ version: 4 }) })
    const response = await unmarked('POST', '/v1/notes/n1/body', {
      opId: 'op_bodyconflict',
      body: { markdown: 'editado', version: 5, expectedVersion: 2 },
    })
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toMatchObject({ ok: false, error: 'version-conflict', version: 4 })
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
  })

  it('acepta el prefijo /api de la rewrite de Hosting', async () => {
    const response = await post('/api/v1/notes/n1/blocks', { opId: 'op_dddddddddddd', block })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, id: 'op_dddddddddddd' })
  })

  it('expone el estado de la cuenta', async () => {
    const response = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer good' } })
    const account = await response.json()

    expect(response.status).toBe(200)
    expect(account).toMatchObject({ day: DAY, humanOps: 0, opsUsed: 0, quota: FREE_HUMAN_OPS, state: 'free', admin: false })
  })

  it('acepta cualquier monto dentro del rango, no solo los presets', async () => {
    const ok = await post('/v1/billing/checkout', { amountUsd: 20 })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ url: 'https://checkout.test/20?uid=owner', amountUsd: 20 })

    // Monto libre y decimal: los presets son de la UI.
    const custom = await post('/v1/billing/checkout', { amountUsd: 7.5 })
    expect(custom.status).toBe(200)
    expect(await custom.json()).toMatchObject({ amountUsd: 7.5 })
    expect(checkout.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'owner', packUsd: 7.5 })
    )

    // Fuera de rango no hay checkout: el piso es $5, no $1.
    expect((await post('/v1/billing/checkout', { amountUsd: 1 })).status).toBe(400)
    expect((await post('/v1/billing/checkout', { amountUsd: 4.99 })).status).toBe(400)
    expect((await post('/v1/billing/checkout', { amountUsd: 5 })).status).toBe(200)
    expect((await post('/v1/billing/checkout', { amountUsd: 100.01 })).status).toBe(400)
  })

  it('acredita el saldo desde el webhook del MoR', async () => {
    const response = await post(
      '/v1/billing/webhook',
      { uid: 'owner', amountUsd: 5, eventId: 'evt_1', provider: 'lemonsqueezy' },
      ''
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ ok: true, idempotent: false, balanceUsd: 5 })
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 5 })
  })

  it('agrega CORS solo para el origen permitido', async () => {
    const allowed = await fetch(`${base}/healthz`, { headers: { Origin: 'https://app.test' } })
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.test')

    const blocked = await fetch(`${base}/healthz`, { headers: { Origin: 'https://evil.test' } })
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('404 en rutas desconocidas', async () => {
    const response = await post('/v1/nope', {}, 'good')
    expect(response.status).toBe(404)
  })

  it('un id de nota con %2F no baja a un subdocumento', async () => {
    const response = await post(
      `/v1/notes/${encodeURIComponent('n1/collab/manifest')}/blocks`,
      { opId: 'op-00000001', block }
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid-note' })
  })

  it('solo vuelve del checkout a un origen de la app', async () => {
    await post('/v1/billing/checkout', { amountUsd: 5, successUrl: 'https://evil.test/x' })
    expect(checkout.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ successUrl: undefined })
    )
    await post('/v1/billing/checkout', { amountUsd: 5, successUrl: 'https://firemd.app/?topup=ok' })
    expect(checkout.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ successUrl: 'https://firemd.app/?topup=ok' })
    )
    await post('/v1/billing/checkout', { amountUsd: 5, successUrl: 'https://app.test/ok' })
    expect(checkout.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ successUrl: 'https://app.test/ok' })
    )
  })

  it('un 500 no devuelve el detalle del error de arriba', async () => {
    checkout.createSession.mockRejectedValueOnce(new Error('polar checkout 422: secret detail'))
    const response = await post('/v1/billing/checkout', { amountUsd: 5 })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal-error' })
  })
})

describe('proxy sin checkout configurado', () => {
  it('devuelve 503 y no inventa una sesión', async () => {
    await start({}, { checkout: null })
    expect((await post('/v1/billing/checkout', { packUsd: 5 })).status).toBe(503)
  })
})

describe('compactación por HTTP', () => {
  it('acepta el manifest y borra los bloques pedidos', async () => {
    await start({
      'notes/n1/updates/b1': { v: 1, jid: 1, hash: '0123456789ab', bytes: 3, data: 'AQID', clientId: 1 },
      'notes/n1/updates/b2': { v: 1, jid: 2, hash: '0123456789ac', bytes: 3, data: 'AQID', clientId: 1 },
    })
    const response = await post('/v1/notes/n1/compact', {
      opId: 'op_compactaaaaa',
      compact: {
        blockIds: ['b1', 'b2'],
        manifest: { epoch: 1, snapshot: 'AAAA', stateVector: 'BBBB', jid: 2, bytes: 3, clientId: 1 },
      },
    })
    const receipt = await response.json()

    expect(response.status).toBe(200)
    expect(receipt.allowance).toMatchObject({ humanOps: 3, opsUsed: 3, writes: 1, deletes: 2 })
    expect(store.docs.has('notes/n1/updates/b1')).toBe(false)
    expect(store.docs.get('notes/n1/collab/manifest')).toMatchObject({ snapshot: 'AAAA' })
  })
})

describe('portal de tarjetas', () => {
  it('devuelve la URL del portal para guardar la tarjeta', async () => {
    const ensureCustomer = vi.fn(async () => 'cus_1')
    const createPortalSession = vi.fn(async () => ({ url: 'https://polar.sh/portal/abc', id: 'cs_1' }))
    await start({}, { checkout: { ...checkout, ensureCustomer, createPortalSession } })

    const response = await post('/v1/billing/portal', { returnUrl: 'https://app.test/ok' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ url: 'https://polar.sh/portal/abc' })
    expect(ensureCustomer).toHaveBeenCalledWith(expect.objectContaining({ uid: 'owner' }))
    expect(createPortalSession).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'owner', returnUrl: 'https://app.test/ok' })
    )
  })
})

describe('borrado de una nota por HTTP', () => {
  it('borra la nota y devuelve los bytes al stock', async () => {
    await start({}, {})
    const saved = await post('/v1/notes/n1/body', {
      opId: 'op_bodyaaaaaaaa',
      body: { markdown: '# hola', version: 1 },
    })
    expect(saved.status).toBe(200)
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: 6 })

    const response = await del('/v1/notes/n1')
    const receipt = await response.json()

    expect(response.status).toBe(200)
    expect(receipt).toMatchObject({
      ok: true,
      id: 'n1',
      kind: 'delete',
      idempotent: false,
      deleted: true,
      freedBytes: 6,
    })
    expect(store.docs.has('notes/n1')).toBe(false)
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: 0 })
  })

  it('el reintento de un borrado no es un error', async () => {
    await start({}, {})
    expect((await del('/v1/notes/n1')).status).toBe(200)
    const again = await del('/v1/notes/n1')

    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ ok: true, idempotent: true, deleted: false })
  })

  it('no borra la nota de otra persona', async () => {
    await start({ 'notes/n1': noteDoc({ ownerId: 'otro', roles: { otro: 'owner' }, memberIds: ['otro'] }) })
    const response = await del('/v1/notes/n1')

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'forbidden' })
    expect(store.docs.has('notes/n1')).toBe(true)
  })

  it('con onlyExpired borra lo vencido y rechaza lo que no', async () => {
    const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000)
    await start({
      'notes/recent': noteDoc({ deletedAt: daysAgo(5) }),
      'notes/expired': noteDoc({ deletedAt: daysAgo(31) }),
    })

    // n1 no está en la papelera: es la nota que se restauró antes de la purga.
    for (const id of ['n1', 'recent']) {
      const refused = await del(`/v1/notes/${id}?onlyExpired=1`)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ error: 'not-expired' })
      expect(store.docs.has(`notes/${id}`)).toBe(true)
    }
    expect((await del('/v1/notes/expired?onlyExpired=1')).status).toBe(200)
    expect(store.docs.has('notes/expired')).toBe(false)

    // "Borrar para siempre" no espera los 30 días.
    expect((await del('/v1/notes/recent')).status).toBe(200)
    expect(store.docs.has('notes/recent')).toBe(false)
  })

  it('pide token y el método DELETE', async () => {
    await start({}, {})
    expect((await del('/v1/notes/n1', '')).status).toBe(401)
    expect((await del('/v1/notes/n1', 'bad')).status).toBe(401)
    // GET sobre la ruta de borrado: el método importa, el id no.
    const wrong = await fetch(`${base}/v1/notes/n1`, { headers: { Authorization: 'Bearer good' } })
    expect(wrong.status).toBe(405)
  })

  it('anuncia DELETE en el preflight de CORS', async () => {
    await start({}, {})
    const response = await fetch(`${base}/v1/notes/n1`, { method: 'OPTIONS' })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-methods')).toContain('DELETE')
  })

  it('un id con %2F no baja a un subdocumento', async () => {
    await start({}, {})
    const response = await del(`/v1/notes/${encodeURIComponent('n1/collab/manifest')}`)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid-note' })
    expect(store.docs.has('notes/n1')).toBe(true)
  })
})

describe('suscripción individual por HTTP (D15)', () => {
  const periodEnd = '2026-12-23T10:00:00.000Z'

  it('abre el checkout recurrente, con la vuelta restringida al origen de la app', async () => {
    await start({}, {})
    const response = await post('/v1/billing/subscribe', { successUrl: 'https://app.test/?sub=ok' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ url: expect.stringContaining('/sub') })
    expect(checkout.createSubscriptionSession).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'owner', email: 'o@x', successUrl: 'https://app.test/?sub=ok' })
    )

    await post('/v1/billing/subscribe', { successUrl: 'https://evil.test/steal' })
    expect(checkout.createSubscriptionSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ successUrl: undefined })
    )
  })

  it('sin producto recurrente responde 503 en vez de inventar un plan', async () => {
    await start({}, { checkout: { ...checkout, subscriptionEnabled: false } })
    expect((await post('/v1/billing/subscribe', {})).status).toBe(503)
  })

  it('sin producto de equipo responde 503 antes de marcar al pagador', async () => {
    const createTeamSession = vi.fn()
    await start({}, { checkout: { ...checkout, createTeamSession, teamEnabled: false } })
    const response = await post('/v1/team/checkout', { teamId: 'owner' })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'team-not-configured' })
    expect(createTeamSession).not.toHaveBeenCalled()
    expect(await store.readDoc('credits/owner')).toBeNull()
  })

  it('el webhook escribe el entitlement y el claim, y un duplicado no duplica el período', async () => {
    const setClaim = vi.fn()
    await start({}, { setClaim })
    const event = {
      kind: 'subscription',
      uid: 'owner',
      eventId: 'evt_sub_1',
      status: 'active',
      currentPeriodEnd: periodEnd,
      provider: 'polar',
      subscriptionId: 'sub_1',
      eventAt: '2026-11-23T09:00:00.000Z',
    }

    const first = await post('/v1/billing/webhook', event, '')
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ ok: true, idempotent: false, state: 'active' })
    expect(store.docs.get('profiles/owner').subscription).toMatchObject({
      status: 'active',
      currentPeriodEnd: periodEnd,
    })
    expect(setClaim).toHaveBeenCalledWith('owner', {
      subscription: true,
      subscriptionUntil: Math.floor(Date.parse(periodEnd) / 1000),
    })

    const again = await post('/v1/billing/webhook', event, '')
    expect(await again.json()).toMatchObject({ ok: true, idempotent: true })
    expect(store.docs.get('profiles/owner').subscription.currentPeriodEnd).toBe(periodEnd)
  })

  it('con plan, el proxy no cobra ni consume cuota', async () => {
    await start({ 'credits/owner': { balanceUsd: 0 } }, { quota: 0 })
    const response = await post('/v1/notes/n1/blocks', { opId: 'op_subblock001', block }, 'sub')
    const receipt = await response.json()

    expect(response.status).toBe(200)
    expect(receipt).toMatchObject({
      ok: true,
      chargeUsd: 0,
      subscribed: true,
      state: 'subscribed',
    })
    expect(receipt.allowance.humanOps).toBe(0)
    expect(store.docs.get('credits/owner').balanceUsd).toBe(0)

    // El mismo pedido sin el claim muere en el muro, con la cuota en cero.
    const blocked = await post('/v1/notes/n1/blocks', { opId: 'op_subblock002', block })
    expect(blocked.status).toBe(402)
    expect(await blocked.json()).toMatchObject({ error: 'no-funds' })
  })

  it('la cuenta expone el plan y hasta cuándo', async () => {
    await start({
      'profiles/owner': {
        subscription: { status: 'grace', currentPeriodEnd: periodEnd, provider: 'polar' },
      },
    })
    const response = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer good' } })
    expect(await response.json()).toMatchObject({
      subscribed: true,
      mode: 'live',
      state: 'subscribed',
      subscription: { status: 'grace', active: true, currentPeriodEnd: periodEnd, priceUsd: 5 },
    })
  })

  it('enruta escrituras de agente por actor/header y responde 409 y 402', async () => {
    await start({ 'notes/n1': noteDoc({ version: 2 }) })

    const conflict = await post(
      '/v1/notes/n1/body',
      {
        opId: 'op_http_cas_001',
        actor: 'agent',
        body: { markdown: 'x', version: 2, expectedVersion: 1 },
      },
      'good',
      { 'X-FireMD-Actor': 'agent' }
    )
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: 'precondition-failed', currentVersion: 2 })

    const ok = await post(
      '/v1/notes/n1/body',
      {
        opId: 'op_http_cas_002',
        actor: 'agent',
        body: { markdown: '# desde agente', version: 3, expectedVersion: 2 },
      },
      'good',
      { 'X-FireMD-Actor': 'agent' }
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({
      ok: true,
      allowance: { humanOps: 0, agentOps: 1 },
    })

    // Agotar la cuota de agente corta con 402 aunque el usuario tenga plan humano.
    await start({
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
      'credits/owner': { balanceUsd: 0 },
    })
    const blocked = await post(
      '/v1/notes/n1/body',
      {
        opId: 'op_http_402_001',
        actor: 'agent',
        body: { markdown: 'bloqueado' },
      },
      'sub',
      { 'X-FireMD-Actor': 'agent' }
    )
    expect(blocked.status).toBe(402)
    expect(await blocked.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
  })

  it('DELETE con X-FireMD-Actor: agent respeta agentQuota y devuelve 402 al tope (B1)', async () => {
    await start({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
      'credits/owner': { balanceUsd: 0 },
    })

    const blocked = await fetch(`${base}/v1/notes/n1`, {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer good',
        'X-FireMD-Actor': 'agent',
      },
    })
    expect(blocked.status).toBe(402)
    expect(await blocked.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
    expect(store.docs.has('notes/n1')).toBe(true)

    // Bajo el tope sí borra e incrementa agentOps sin tocar humanOps.
    await start({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 0 },
    })
    const ok = await fetch(`${base}/v1/notes/n1`, {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer good',
        'X-FireMD-Actor': 'agent',
      },
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({
      ok: true,
      deleted: true,
      allowance: { humanOps: 0, agentOps: 1, deletes: 1 },
    })
    expect(store.docs.has('notes/n1')).toBe(false)
  })

  it('token no-anónimo con claim agent: true y sin header recibe 402 al tope (B2)', async () => {
    await start({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
      'credits/owner': { balanceUsd: 0 },
    })

    const writeBlocked = await post(
      '/v1/notes/n1/body',
      { opId: 'op_http_claim_01', body: { markdown: 'sin header' } },
      'agent-claim'
    )
    expect(writeBlocked.status).toBe(402)
    expect(await writeBlocked.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })

    const deleteBlocked = await fetch(`${base}/v1/notes/n1`, {
      method: 'DELETE',
      // Ni siquiera la marca web le gana al claim verificado.
      headers: { ...WEB, Authorization: 'Bearer agent-claim' },
    })
    expect(deleteBlocked.status).toBe(402)
    expect(await deleteBlocked.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
    expect(store.docs.has('notes/n1')).toBe(true)
  })

  it('sin marca web cuenta como agente aunque el token sea de una persona con plan', async () => {
    await start({ 'credits/owner': { balanceUsd: 0 } })
    const write = await unmarked('POST', '/v1/notes/n1/blocks', { opId: 'op_unmarked_01', block }, 'sub')
    expect(write.status).toBe(200)
    expect(await write.json()).toMatchObject({
      subscribed: false,
      state: 'free',
      allowance: { humanOps: 0, agentOps: 1 },
    })

    // Un valor desconocido no es la marca, y declararse agente le gana a la marca.
    const other = await unmarked(
      'POST', '/v1/notes/n1/blocks', { opId: 'op_unmarked_02', block }, 'sub', { 'X-FireMD-Client': 'cli' }
    )
    expect(await other.json()).toMatchObject({ allowance: { humanOps: 0, agentOps: 2 } })
    const both = await post('/v1/notes/n1/blocks', { opId: 'op_unmarked_03', actor: 'agent', block }, 'sub')
    expect(await both.json()).toMatchObject({ allowance: { humanOps: 0, agentOps: 3 } })

    const removed = await unmarked('DELETE', '/v1/notes/n1', undefined, 'sub')
    expect(await removed.json()).toMatchObject({ deleted: true, allowance: { humanOps: 0, agentOps: 4 } })
  })

  it('sin marca web el tope es el de agente (700), no el humano ni el plan', async () => {
    await start({
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
      'credits/owner': { balanceUsd: 0 },
    })
    const write = await unmarked('POST', '/v1/notes/n1/blocks', { opId: 'op_unmarked_04', block }, 'sub')
    expect(write.status).toBe(402)
    expect(await write.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
    expect((await unmarked('DELETE', '/v1/notes/n1', undefined, 'sub')).status).toBe(402)
    expect(store.docs.has('notes/n1')).toBe(true)

    // La app web de la misma cuenta sigue escribiendo: los pools no se tocan.
    const web = await post('/v1/notes/n1/blocks', { opId: 'op_unmarked_05', block }, 'sub')
    expect(await web.json()).toMatchObject({ ok: true, subscribed: true })
  })

  it('X-FireMD-Client: web sin App Check válido cae al pool de agente y devuelve 402 al tope', async () => {
    await start({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
      'credits/owner': { balanceUsd: 0 },
    })

    // Sin token de App Check: falsificar el header no abre el pool humano ni el plan D15.
    const noAppCheck = await unmarked(
      'POST',
      '/v1/notes/n1/body',
      { opId: 'op_spoof_web_001', body: { markdown: 'spoof' } },
      'sub',
      { 'Content-Type': 'application/json', 'X-FireMD-Client': 'web' }
    )
    expect(noAppCheck.status).toBe(402)
    expect(await noAppCheck.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })

    // Token de App Check inválido: mismo rechazo.
    const badAppCheck = await unmarked(
      'POST',
      '/v1/notes/n1/body',
      { opId: 'op_spoof_web_002', body: { markdown: 'spoof' } },
      'sub',
      { 'Content-Type': 'application/json', 'X-FireMD-Client': 'web', 'X-Firebase-AppCheck': 'forged' }
    )
    expect(badAppCheck.status).toBe(402)
    expect(await badAppCheck.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })

    // DELETE falsificado sin App Check tampoco evade la cuota ni borra la nota.
    const delSpoof = await unmarked(
      'DELETE',
      '/v1/notes/n1',
      undefined,
      'sub',
      { 'X-FireMD-Client': 'web' }
    )
    expect(delSpoof.status).toBe(402)
    expect(await delSpoof.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
    expect(store.docs.has('notes/n1')).toBe(true)

    // El mismo usuario desde la web real (con App Check válido) sigue pasando.
    const realWeb = await post('/v1/notes/n1/body', { opId: 'op_real_web_001', body: { markdown: 'ok' } }, 'sub')
    expect(realWeb.status).toBe(200)
    expect(await realWeb.json()).toMatchObject({ ok: true, subscribed: true })
  })

  it('sin verificador de App Check configurado falla cerrado hacia agente', async () => {
    await start(
      {
        [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: 700 },
        'credits/owner': { balanceUsd: 0 },
      },
      { verifyAppCheckToken: null }
    )
    const response = await post('/v1/notes/n1/blocks', { opId: 'op_no_verifier1', block }, 'sub')
    expect(response.status).toBe(402)
    expect(await response.json()).toMatchObject({ error: 'no-funds', state: 'free-exhausted' })
  })

  it('el preflight de CORS admite la marca web y App Check', async () => {
    await start()
    const response = await fetch(`${base}/v1/notes/n1`, { method: 'OPTIONS' })
    const allowed = response.headers.get('access-control-allow-headers') ?? ''
    expect(allowed).toContain('X-FireMD-Client')
    expect(allowed).toContain('X-Firebase-AppCheck')
  })

  it('expone mode: free para cuentas gratis y mode: live para pagas y admin (D1)', async () => {
    await start()
    const freeRes = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer good' } })
    expect(await freeRes.json()).toMatchObject({ mode: 'free', state: 'free' })
    await new Promise<void>((resolve) => server.close(() => resolve()))

    await start({ 'credits/owner': { balanceUsd: 5, totalToppedUpUsd: 5 } })
    const paidRes = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer good' } })
    expect(await paidRes.json()).toMatchObject({ mode: 'live' })
    await new Promise<void>((resolve) => server.close(() => resolve()))

    await start({ 'admins/owner': { enabled: true } })
    const adminRes = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer good' } })
    expect(await adminRes.json()).toMatchObject({ mode: 'live', state: 'admin', admin: true })
  })
})

describe('antabuso HTTP (#20)', () => {
  it('rechaza con 403 a una cuenta sin email verificado que intenta usar cuota gratis', async () => {
    await start()
    const response = await post('/v1/notes/n1/blocks', { opId: 'op_unverified1', block }, 'unverified')
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'email-not-verified',
      state: 'email-unverified',
    })
    expect(store.docs.has('notes/n1/updates/op_unverified1')).toBe(false)

    const account = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer unverified' } })
    expect(await account.json()).toMatchObject({
      emailVerified: false,
      quota: 0,
      remaining: 0,
      state: 'email-unverified',
    })
  })

  it('devuelve 429 ante una ráfaga en /v1/billing/checkout', async () => {
    await start()
    for (let i = 0; i < 10; i++) {
      const ok = await post('/v1/billing/checkout', { amountUsd: 5 })
      expect(ok.status).toBe(200)
    }
    const limited = await post('/v1/billing/checkout', { amountUsd: 5 })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await limited.json()).toMatchObject({ error: 'rate-limited' })

    // Otro UID desde otra IP no queda bloqueado por la ráfaga del primero.
    const other = await post('/v1/billing/checkout', { amountUsd: 5 }, 'other', {
      'x-forwarded-for': '203.0.113.20',
    })
    expect(other.status).toBe(200)
  })

  it('limita también ráfagas en /v1/billing/portal', async () => {
    const ensureCustomer = vi.fn(async () => 'cus_1')
    const createPortalSession = vi.fn(async () => ({ url: 'https://polar.sh/portal/abc', id: 'cs_1' }))
    await start({}, { checkout: { ...checkout, ensureCustomer, createPortalSession } })
    for (let i = 0; i < 10; i++) {
      expect((await post('/v1/billing/portal', {})).status).toBe(200)
    }
    expect((await post('/v1/billing/portal', {})).status).toBe(429)
  })

  it('limita ráfagas en notas por UID e IP y se resetea al vencer la ventana', async () => {
    let clock = now.getTime()
    const rateLimiters = createProxyRateLimiters({
      now: () => clock,
      config: {
        notes: {
          perUid: { limit: 2, windowMs: 60_000 },
          perIp: { limit: 3, windowMs: 60_000 },
        },
      },
    })
    await start({}, { rateLimiters })
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_rl00000001', block })).status).toBe(200)
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_rl00000002', block })).status).toBe(200)
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_rl00000003', block })).status).toBe(429)

    // Avanza la ventana y vuelve a permitir.
    clock += 60_000
    expect((await post('/v1/notes/n1/blocks', { opId: 'op_rl00000004', block })).status).toBe(200)
  })

  it('clientIp usa el último salto de X-Forwarded-For para evitar spoofing', () => {
    expect(
      clientIp({ headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }, socket: { remoteAddress: '10.0.0.1' } })
    ).toBe('203.0.113.9')
    expect(clientIp({ headers: {}, socket: { remoteAddress: '127.0.0.1' } })).toBe('127.0.0.1')

    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, now: () => 0 })
    expect(limiter.check('a').allowed).toBe(true)
    expect(limiter.check('a')).toMatchObject({ allowed: false, retryAfterSec: 1 })
  })
})

describe('directory lookup (#64)', () => {
  it('resolves an exact email to { uid, name } without returning email', async () => {
    const { createHash } = await import('node:crypto')
    const id = createHash('sha256').update('ana@example.com').digest('hex')
    await start({
      [`userIndex/${id}`]: { uid: 'u-ana', name: 'Ana', email: 'ana@example.com' },
    })

    const found = await post('/v1/directory/lookup', { email: '  Ana@Example.COM  ' })
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual({ entry: { uid: 'u-ana', name: 'Ana' } })

    const missing = await post('/v1/directory/lookup', { email: 'nobody@example.com' })
    expect(missing.status).toBe(200)
    expect(await missing.json()).toEqual({ entry: null })

    const bad = await post('/v1/directory/lookup', { email: 'not-an-email' })
    expect(bad.status).toBe(400)
  })

  it('returns 429 on repeated lookups', async () => {
    await start()
    for (let i = 0; i < 10; i++) {
      const ok = await post('/v1/directory/lookup', { email: `user${i}@example.com` })
      expect(ok.status).toBe(200)
    }
    const limited = await post('/v1/directory/lookup', { email: 'user10@example.com' })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await limited.json()).toMatchObject({ error: 'rate-limited' })
  })
})

describe('GET /v1/sync/events (SSE, #54 / D19)', () => {
  it('returns 503 when watcher is not configured', async () => {
    await start({ 'credits/owner': { balanceUsd: 5, totalToppedUpUsd: 5 } })
    const res = await fetch(`${base}/v1/sync/events`, {
      headers: { Authorization: 'Bearer good' },
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'sync-events-not-configured' })
  })

  it('returns 402 when balance is 0 or expired', async () => {
    const watchNotes = vi.fn(() => () => undefined)
    await start(
      { 'credits/owner': { balanceUsd: 0, totalToppedUpUsd: 5 } },
      { watchNotes }
    )
    const zero = await fetch(`${base}/v1/sync/events`, {
      headers: { Authorization: 'Bearer good' },
    })
    expect(zero.status).toBe(402)
    expect(await zero.json()).toMatchObject({
      ok: false,
      error: 'no-funds',
      state: 'pay-exhausted',
      balanceUsd: 0,
    })
    expect(watchNotes).not.toHaveBeenCalled()

    await new Promise<void>((resolve) => server.close(() => resolve()))
    await start(
      {
        'credits/owner': {
          balanceUsd: 5,
          totalToppedUpUsd: 5,
          expiresAt: '2026-01-01T00:00:00.000Z',
        },
      },
      { watchNotes }
    )
    const expired = await fetch(`${base}/v1/sync/events`, {
      headers: { Authorization: 'Bearer good' },
    })
    expect(expired.status).toBe(402)
    expect(watchNotes).not.toHaveBeenCalled()
  })

  it('streams note events with retry and heartbeat, scopes to uid, and flushes metered batch on close', async () => {
    let emit: ((note: Record<string, unknown>) => void) | null = null
    let unsubscribed = false
    const watchedUids: string[] = []
    const watchNotes = vi.fn((uid: string, handlers: { onNote: (n: Record<string, unknown>) => void }) => {
      watchedUids.push(uid)
      emit = handlers.onNote
      return () => {
        unsubscribed = true
      }
    })

    await start(
      { 'credits/owner': { balanceUsd: 5, totalToppedUpUsd: 5 } },
      { watchNotes, syncHeartbeatMs: 30, syncFlushEvery: 100, syncFlushIntervalMs: 60_000, syncRetryMs: 2500 }
    )

    const controller = new AbortController()
    const res = await fetch(`${base}/v1/sync/events`, {
      headers: { Authorization: 'Bearer good' },
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(watchedUids).toEqual(['owner'])

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''

    const readChunk = async () => {
      const { value } = await reader.read()
      if (value) received += decoder.decode(value, { stream: true })
    }

    // Read retry directive
    await readChunk()
    expect(received).toContain('retry: 2500')

    // Emit two note events
    emit!({ id: 'n1', title: 'Alpha', version: 2, updatedAt: new Date('2026-11-23T10:01:00.000Z') })
    emit!({ id: 'n2', title: 'Beta', version: 5, updatedAt: '2026-11-23T10:02:00.000Z' })

    // Wait until heartbeat and both events arrive
    const deadline = Date.now() + 2000
    while (
      (!received.includes(': ping') || !received.includes('"id":"n2"')) &&
      Date.now() < deadline
    ) {
      await readChunk()
    }
    expect(received).toContain(': ping')
    expect(received).toContain('event: note')
    expect(received).toContain('"id":"n1","title":"Alpha","version":2,"updatedAt":"2026-11-23T10:01:00.000Z"')
    expect(received).toContain('"id":"n2","title":"Beta","version":5,"updatedAt":"2026-11-23T10:02:00.000Z"')

    // Disconnect and wait briefly for close flush
    controller.abort()
    await reader.cancel().catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(unsubscribed).toBe(true)
    // 2 events * PRICES.read ($0.30 / 100k = $0.000003) = $0.000006
    const credits = await store.readDoc('credits/owner')
    expect(credits?.balanceUsd).toBeCloseTo(5 - 0.000006, 6)
    const ledger = await store.listCollection('credits/owner/ledger')
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({
      kind: 'charge',
      reason: 'sync-events',
      events: 2,
      chargeUsd: 0.000006,
    })
    const usage = await store.readDoc(`usage/owner/days/${DAY}`)
    expect(usage?.syncEvents).toBe(2)

    const accountRes = await fetch(`${base}/v1/account`, {
      headers: { Authorization: 'Bearer good' },
    })
    expect(accountRes.status).toBe(200)
    expect(await accountRes.json()).toMatchObject({ syncEvents: 2 })
  })

  it('flushes in batches when syncFlushEvery is reached and closes when balance hits 0', async () => {
    let emit: ((note: Record<string, unknown>) => void) | null = null
    const watchNotes = vi.fn((_uid: string, handlers: { onNote: (n: Record<string, unknown>) => void }) => {
      emit = handlers.onNote
      return () => undefined
    })

    // Exact balance for 2 events ($0.000006)
    await start(
      { 'credits/owner': { balanceUsd: 0.000006, totalToppedUpUsd: 5 } },
      { watchNotes, syncHeartbeatMs: 60_000, syncFlushEvery: 2, syncFlushIntervalMs: 60_000 }
    )

    const res = await fetch(`${base}/v1/sync/events`, {
      headers: { Authorization: 'Bearer good' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    await reader.read() // retry line

    emit!({ id: 'n1', title: 'One', version: 1, updatedAt: null })
    // Not flushed yet (batch size 2)
    expect(await store.listCollection('credits/owner/ledger')).toHaveLength(0)

    emit!({ id: 'n2', title: 'Two', version: 2, updatedAt: null })
    // Stream should close once flush exhausts balance
    let done = false
    const deadline = Date.now() + 2000
    while (!done && Date.now() < deadline) {
      const chunk = await reader.read()
      done = chunk.done
    }
    expect(done).toBe(true)

    const credits = await store.readDoc('credits/owner')
    expect(credits?.balanceUsd).toBe(0)
    const ledger = await store.listCollection('credits/owner/ledger')
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({ events: 2, chargeUsd: 0.000006, balanceUsd: 0 })
    const usage = await store.readDoc(`usage/owner/days/${DAY}`)
    expect(usage?.syncEvents).toBe(2)
  })
})
