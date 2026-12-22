// Plan Equipo $12/mes hasta 5 personas (D14): modelo de seats, tope,
// atribución de gasto en el proxy, suscripción del MoR y margen. Sin emulador
// ni red: store en memoria, `fetch` inyectado y un servidor HTTP efímero.
import { createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FREE_HUMAN_OPS,
  PRICES,
  describeAccount,
  executeNoteOperation,
  roundUsd,
} from '../server/src/core.mjs'
import {
  activateTeamSubscription,
  creditTopUp,
  linkTeamPayer,
} from '../server/src/billing.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'
import { createProxyHandler } from '../server/src/http.mjs'
import { createPolar, verifySignature } from '../server/src/providers/polar.mjs'
import {
  SEAT_ERRORS,
  TEAM_MAX_SEATS,
  TEAM_PRICE_USD,
  addSeat,
  canAddSeat,
  removeSeat,
  seatState,
  validTeam,
} from '../server/src/teams.mjs'
import { en } from '../src/i18n/en'
import {
  TeamError,
  addSeat as clientAddSeat,
  canAddSeat as clientCanAddSeat,
  removeSeat as clientRemoveSeat,
  seatState as clientSeatState,
  type Team,
} from '../src/lib/team'

const now = new Date('2026-12-21T10:00:00.000Z')
const DAY = '2026-12-21'

const teamDoc = (overrides: Record<string, unknown> = {}) => ({
  ownerId: 'owner',
  name: 'Studio',
  memberIds: ['owner'],
  seatCount: 1,
  plan: 'team',
  priceUsd: 12,
  maxSeats: 5,
  createdAt: now,
  updatedAt: now,
  ...overrides,
})

const fiveSeats = ['owner', 'ana', 'beto', 'caro', 'dani']

const block = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  jid: 1,
  hash: '0123456789ab',
  bytes: 12,
  data: 'AAECAwQFBgcICQoL',
  clientId: 42,
  ...overrides,
})

function noteDoc(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 'owner',
    folderId: null,
    aclSource: 'own',
    memberIds: ['owner', 'member'],
    roles: { owner: 'owner', member: 'editor' },
    access: 'restricted',
    title: 'Nota',
    ...overrides,
  }
}

/** Un día con la cuota humana agotada: la operación se cobra. */
function chargedStore(extra: Record<string, unknown> = {}) {
  return createMemoryStore({
    'notes/n1': noteDoc(),
    [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    'credits/owner': { balanceUsd: 1, totalToppedUpUsd: 1 },
    ...extra,
  })
}

const op = (store: ReturnType<typeof chargedStore>, input: Record<string, unknown> = {}) =>
  executeNoteOperation(store, {
    senderUid: 'owner',
    noteId: 'n1',
    kind: 'block',
    opId: 'op_aaaaaaaaaaaa',
    payload: block(),
    emailVerified: true,
    now,
    ...input,
  })

const ledgerEntries = (store: ReturnType<typeof chargedStore>) =>
  [...store.docs.entries()]
    .filter(([path]) => path.startsWith('credits/owner/ledger/'))
    .map(([, data]) => data as Record<string, unknown>)

describe('modelo de seats', () => {
  it('cuenta los seats ocupados y libres, y valida los invariantes', () => {
    expect(seatState(null)).toEqual({ seats: 0, maxSeats: 5, remaining: 5, full: false })
    expect(seatState(teamDoc())).toEqual({ seats: 1, maxSeats: 5, remaining: 4, full: false })
    expect(seatState(teamDoc({ memberIds: fiveSeats, seatCount: 5 }))).toMatchObject({
      seats: 5,
      remaining: 0,
      full: true,
    })

    expect(validTeam(teamDoc())).toBeNull()
    expect(validTeam(teamDoc({ seatCount: 2 }))).toBe('invalid-seat-count')
    expect(validTeam(teamDoc({ memberIds: [...fiveSeats, 'extra'], seatCount: 6 }))).toBe(
      SEAT_ERRORS.seatLimit
    )
    expect(validTeam(teamDoc({ memberIds: ['ana'], seatCount: 1 }))).toBe('owner-not-member')
    expect(validTeam(teamDoc({ memberIds: ['owner', 'owner'], seatCount: 2 }))).toBe(
      'duplicate-member'
    )
    expect(validTeam(teamDoc({ priceUsd: 5 }))).toBe('invalid-price')
  })

  it('acepta hasta 5 y rechaza al sexto con un código claro', () => {
    let team = teamDoc()
    for (const uid of ['ana', 'beto', 'caro', 'dani']) {
      const added = addSeat(team, uid)
      expect(added.ok).toBe(true)
      team = added.team
    }
    expect(team.memberIds).toEqual(fiveSeats)
    expect(team.seatCount).toBe(TEAM_MAX_SEATS)

    const sixth = addSeat(team, 'extra')
    expect(sixth).toMatchObject({ ok: false, error: SEAT_ERRORS.seatLimit, seats: 5 })
    expect(canAddSeat(team, 'extra')).toMatchObject({ ok: false, error: SEAT_ERRORS.seatLimit })
    // El rechazo no muta el equipo: no hay forma de cobrar un seat de más.
    expect(team.memberIds).toHaveLength(5)
  })

  it('no deja invitar dos veces ni revocar al dueño', () => {
    expect(canAddSeat(teamDoc(), 'owner')).toMatchObject({
      ok: false,
      error: SEAT_ERRORS.alreadyMember,
    })
    expect(removeSeat(teamDoc(), 'owner')).toMatchObject({
      ok: false,
      error: SEAT_ERRORS.ownerSeat,
    })
    expect(removeSeat(teamDoc(), 'ana')).toMatchObject({
      ok: false,
      error: SEAT_ERRORS.notMember,
    })
    const withAna = addSeat(teamDoc(), 'ana').team
    const revoked = removeSeat(withAna, 'ana')
    expect(revoked.ok).toBe(true)
    expect(revoked.team.memberIds).toEqual(['owner'])
    expect(revoked.team.seatCount).toBe(1)
  })

  it('el cliente y el proxy aplican el mismo tope (no hay dos verdades)', () => {
    const full = teamDoc({ memberIds: fiveSeats, seatCount: 5 })
    const server = addSeat(full, 'extra')
    expect(server).toMatchObject({ ok: false, error: SEAT_ERRORS.seatLimit })
    expect(clientCanAddSeat(full as Team, 'extra')).toMatchObject({
      ok: false,
      error: SEAT_ERRORS.seatLimit,
    })
    expect(() => clientAddSeat(full as Team, 'extra')).toThrow(TeamError)

    const one = teamDoc()
    expect(addSeat(one, 'ana').team.memberIds).toEqual(clientAddSeat(one as Team, 'ana').memberIds)
    expect(seatState(one)).toEqual(clientSeatState(one as Team))
    expect(removeSeat(one, 'owner')).toMatchObject({ ok: false, error: SEAT_ERRORS.ownerSeat })
    expect(() => clientRemoveSeat(one as Team, 'owner')).toThrow(TeamError)
  })
})

describe('atribución de gasto al equipo', () => {
  it('el libro del pagador dueño del equipo lleva teamId', async () => {
    const store = chargedStore({ 'credits/owner': { balanceUsd: 1, teamId: 'owner' } })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(PRICES.write)
    expect(result.teamId).toBe('owner')
    expect(ledgerEntries(store)).toHaveLength(1)
    expect(ledgerEntries(store)[0]).toMatchObject({
      kind: 'usage',
      amountUsd: -PRICES.write,
      teamId: 'owner',
    })
    expect(store.docs.get('credits/owner')).toMatchObject({
      balanceUsd: roundUsd(1 - PRICES.write),
      teamId: 'owner',
    })
  })

  it('un invitado que escribe en la nota del dueño gasta del equipo', async () => {
    const store = chargedStore({ 'credits/owner': { balanceUsd: 1, teamId: 'owner' } })
    const result = await op(store, { senderUid: 'member', opId: 'op_bbbbbbbbbbbb' })

    expect(result.ok).toBe(true)
    expect(result.teamId).toBe('owner')
    // El saldo es uno solo: el del dueño (D7), y el equipo es su unidad de
    // facturación (D14).
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: roundUsd(1 - PRICES.write) })
    expect(store.docs.has('credits/member')).toBe(false)
  })

  it('sin equipo, el libro no inventa un teamId', async () => {
    const store = chargedStore()
    const result = await op(store)
    expect(result.ok).toBe(true)
    expect(result.teamId).toBeUndefined()
    expect(ledgerEntries(store)[0].teamId).toBeUndefined()
    expect(await describeAccount(store, 'owner', { now })).toMatchObject({ teamId: null })
  })

  it('describeAccount informa el equipo del pagador', async () => {
    const store = chargedStore({ 'credits/owner': { balanceUsd: 1, teamId: 'owner' } })
    expect(await describeAccount(store, 'owner', { now })).toMatchObject({ teamId: 'owner' })
  })

})

describe('alta del pagador y suscripción', () => {
  it('linkTeamPayer marca credits.teamId y rechaza a quien no es dueño', async () => {
    const store = createMemoryStore({ 'teams/owner': teamDoc() })
    const linked = await linkTeamPayer(store, { teamId: 'owner', uid: 'owner', now })
    expect(linked.ok).toBe(true)
    expect(store.docs.get('credits/owner')).toMatchObject({ teamId: 'owner' })

    expect(await linkTeamPayer(store, { teamId: 'owner', uid: 'ana', now })).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(await linkTeamPayer(store, { teamId: 'ana', uid: 'ana', now })).toMatchObject({
      ok: false,
      status: 404,
    })
    const broken = createMemoryStore({ 'teams/owner': teamDoc({ seatCount: 4 }) })
    expect(await linkTeamPayer(broken, { teamId: 'owner', uid: 'owner', now })).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid-seat-count',
    })
  })

  it('el webhook activa el plan, es idempotente y no pisa el saldo', async () => {
    const store = createMemoryStore({
      'teams/owner': teamDoc(),
      'credits/owner': { balanceUsd: 3 },
    })
    const event = {
      teamId: 'owner',
      uid: 'owner',
      eventId: 'msg_1',
      provider: 'polar',
      status: 'active',
      subscriptionId: 'sub_1',
      currentPeriodEnd: '2027-01-21T00:00:00.000Z',
      now,
    }
    const first = await activateTeamSubscription(store, event)
    expect(first).toMatchObject({ ok: true, idempotent: false, teamId: 'owner' })
    expect(store.docs.get('teams/owner')).toMatchObject({
      plan: 'team',
      priceUsd: TEAM_PRICE_USD,
      maxSeats: TEAM_MAX_SEATS,
      subscription: {
        provider: 'polar',
        id: 'sub_1',
        status: 'active',
        currentPeriodEnd: '2027-01-21T00:00:00.000Z',
      },
    })
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 3, teamId: 'owner' })

    const retry = await activateTeamSubscription(store, event)
    expect(retry).toMatchObject({ ok: true, idempotent: true })

    const canceled = await activateTeamSubscription(store, {
      ...event,
      eventId: 'msg_2',
      status: 'canceled',
    })
    expect(canceled.ok).toBe(true)
    expect(store.docs.get('teams/owner')).toMatchObject({
      subscription: { status: 'canceled' },
    })
  })

  it('ignora un equipo borrado o de otro dueño (no reintenta para siempre)', async () => {
    const store = createMemoryStore({})
    expect(
      await activateTeamSubscription(store, {
        teamId: 'owner',
        uid: 'owner',
        eventId: 'msg_3',
        now,
      })
    ).toMatchObject({ ok: true, ignored: true, reason: 'team-not-found' })
    expect(
      await activateTeamSubscription(store, {
        teamId: 'owner',
        uid: 'ana',
        eventId: 'msg_4',
        now,
      })
    ).toMatchObject({ ok: true, ignored: true, reason: 'not-team-owner' })
  })

  it('una recarga no borra la atribución del equipo', async () => {
    const store = createMemoryStore({ 'credits/owner': { balanceUsd: 0, teamId: 'owner' } })
    await creditTopUp(store, { uid: 'owner', amountUsd: 5, eventId: 'order_1', now })
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 5, teamId: 'owner' })
  })
})

// ---------- Polar ----------

const SECRET = 'whsec_' + Buffer.from('clave-de-prueba-32-bytes-larga!!').toString('base64')
const polarConfig = {
  accessToken: 'polar_oat_test',
  teamProductId: 'prod-team',
  webhookSecret: SECRET,
}
const stamp = String(Math.floor(now.getTime() / 1000))

function sign(raw: string, id = 'msg_1') {
  // Standard Webhooks: HMAC-SHA256 sobre `${id}.${timestamp}.${body}`.
  const key = Buffer.from(SECRET.slice('whsec_'.length), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${stamp}.${raw}`).digest('base64')
  return {
    'webhook-id': id,
    'webhook-timestamp': stamp,
    'webhook-signature': `v1,${signature}`,
  }
}

describe('suscripción en Polar', () => {
  it('abre el checkout recurrente con el producto del plan', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'cs_team', url: 'https://polar.sh/checkout/cs_team' }),
    }))
    const polar = createPolar({ ...polarConfig, fetchImpl })
    const session = await polar.createTeamSession({
      uid: 'owner',
      email: 'o@x.test',
      teamId: 'owner',
      successUrl: 'https://app.test/ok',
    })

    expect(session).toEqual({
      url: 'https://polar.sh/checkout/cs_team',
      id: 'cs_team',
      teamId: 'owner',
    })
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.polar.sh/v1/checkouts/')
    const body = JSON.parse(String(init.body))
    expect(body.products).toEqual(['prod-team'])
    expect(body.metadata).toEqual({ uid: 'owner', teamId: 'owner', kind: 'team' })
    expect(body.external_customer_id).toBe('owner')
    expect(body.prices).toBeUndefined()
  })

  it('sin POLAR_TEAM_PRODUCT_ID no hay checkout de equipo', async () => {
    const polar = createPolar({
      ...polarConfig,
      teamProductId: undefined,
      productId: 'prod-topup',
    })
    await expect(polar.createTeamSession({ uid: 'owner', teamId: 'owner' })).rejects.toThrow(
      'POLAR_TEAM_PRODUCT_ID'
    )
  })

  it('traduce subscription.* al estado del plan', async () => {
    const polar = createPolar({ ...polarConfig, now: () => now.getTime() })
    const created = JSON.stringify({
      type: 'subscription.created',
      data: {
        id: 'sub_1',
        status: 'active',
        metadata: { uid: 'owner', teamId: 'owner', kind: 'team' },
        current_period_end: '2027-01-21T00:00:00.000Z',
      },
    })
    expect(await polar.parseWebhook(created, sign(created))).toEqual({
      kind: 'team',
      uid: 'owner',
      teamId: 'owner',
      eventId: 'msg_1',
      subscriptionId: 'sub_1',
      status: 'active',
      currentPeriodEnd: '2027-01-21T00:00:00.000Z',
      provider: 'polar',
    })

    const canceled = JSON.stringify({
      type: 'subscription.canceled',
      data: { id: 'sub_1', metadata: { uid: 'owner', teamId: 'owner' } },
    })
    expect(await polar.parseWebhook(canceled, sign(canceled, 'msg_2'))).toMatchObject({
      kind: 'team',
      status: 'canceled',
    })
  })

  it('no acredita al saldo el primer cobro del plan', async () => {
    const polar = createPolar({ ...polarConfig, now: () => now.getTime() })
    const order = JSON.stringify({
      type: 'order.paid',
      data: {
        id: 'order_team',
        paid: true,
        net_amount: 1200,
        metadata: { uid: 'owner', teamId: 'owner', kind: 'team' },
      },
    })
    expect(await polar.parseWebhook(order, sign(order))).toMatchObject({
      ignored: true,
      reason: 'team-order',
    })
    // La firma sigue siendo obligatoria.
    expect(verifySignature({ rawBody: order, headers: {}, secret: SECRET, now: () => now.getTime() })).toBe(
      false
    )
  })
})

// ---------- HTTP ----------

let server: http.Server | null = null

async function start(seed: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const store = createMemoryStore(seed)
  const checkout = {
    createTeamSession: vi.fn(async ({ uid, teamId }: { uid: string; teamId: string }) => ({
      url: `https://checkout.test/team?uid=${uid}&team=${teamId}`,
      id: 'cs_team',
      teamId,
    })),
    createSession: vi.fn(),
    parseWebhook: vi.fn(async (raw: string) => JSON.parse(raw)),
  }
  const handler = createProxyHandler({
    store,
    verifyIdToken: async (token: string) =>
      token === 'good' ? { uid: 'owner', email: 'o@x.test', emailVerified: true } : null,
    checkout,
    now: () => now,
    allowedOrigins: ['https://app.test'],
    logger: { error: () => undefined },
    ...options,
  })
  server = http.createServer(handler)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { base: `http://127.0.0.1:${port}`, store, checkout }
}

afterEach(async () => {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

const post = (base: string, path: string, body: unknown, token = 'good') =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })

describe('checkout de equipo por HTTP', () => {
  it('abre la suscripción y marca al dueño como pagador', async () => {
    const { base, store, checkout } = await start({ 'teams/owner': teamDoc() })
    const response = await post(base, '/v1/team/checkout', { teamId: 'owner' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      url: 'https://checkout.test/team?uid=owner&team=owner',
      teamId: 'owner',
      priceUsd: 12,
      maxSeats: 5,
    })
    expect(checkout.createTeamSession).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'owner', teamId: 'owner' })
    )
    expect(store.docs.get('credits/owner')).toMatchObject({ teamId: 'owner' })
  })

  it('rechaza un equipo ajeno y uno inexistente', async () => {
    const { base } = await start({ 'teams/owner': teamDoc() })
    expect((await post(base, '/v1/team/checkout', { teamId: 'ana' })).status).toBe(403)
    expect((await post(base, '/v1/team/checkout', { teamId: 'owner' }, 'bad')).status).toBe(401)
  })

  it('sin checkout configurado responde 503', async () => {
    const { base } = await start({ 'teams/owner': teamDoc() }, { checkout: null })
    expect((await post(base, '/v1/team/checkout', { teamId: 'owner' })).status).toBe(503)
  })

  it('el webhook de suscripción activa el plan', async () => {
    const { base, store, checkout } = await start({ 'teams/owner': teamDoc() })
    checkout.parseWebhook.mockResolvedValueOnce({
      kind: 'team',
      uid: 'owner',
      teamId: 'owner',
      eventId: 'msg_1',
      subscriptionId: 'sub_1',
      status: 'active',
      currentPeriodEnd: '2027-01-21T00:00:00.000Z',
      provider: 'polar',
    })
    const response = await post(base, '/v1/billing/webhook', {}, '')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, teamId: 'owner', status: 'active' })
    expect(store.docs.get('teams/owner')).toMatchObject({
      subscription: { id: 'sub_1', status: 'active' },
    })
  })
})

describe('margen del plan', () => {
  it('el copy del plan sale de las constantes, no de un número escrito a mano', () => {
    expect(en.team.price).toContain(`$${TEAM_PRICE_USD}`)
    expect(en.team.price).toContain(String(TEAM_MAX_SEATS))
    expect(en.team.seatsFull).toContain(String(TEAM_MAX_SEATS))
  })

  it('un equipo de 5 activos cuesta ~$7,37 y paga $12: margen ≥ 38 %', () => {
    // docs/comercial-review.md §2: 6,5M escrituras/mes en el peor caso medido.
    const worstCaseCostUsd = 7.37
    const margin = (TEAM_PRICE_USD - worstCaseCostUsd) / TEAM_PRICE_USD
    expect(margin).toBeGreaterThanOrEqual(0.38)
    // El precio plano no castiga invitar: el seat extra no suma al precio.
    expect(TEAM_PRICE_USD / TEAM_MAX_SEATS).toBe(2.4)
  })
})
