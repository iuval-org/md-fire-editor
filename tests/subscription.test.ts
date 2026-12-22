// Suscripción individual $5/mes (D15): entitlement, webhook idempotente y proxy.
// Sin emulador ni red: el store es el de memoria y el MoR se reemplaza por el
// evento ya normalizado, que es lo que el adaptador de Polar produce.
import { describe, expect, it, vi } from 'vitest'
import {
  SUBSCRIBED_OPS_PER_MINUTE,
  SUBSCRIPTION_PRICE_USD,
  createSubscriptionLimiter,
  describeSubscription,
  nextSubscription,
  subscriptionActiveAt,
  subscriptionClaim,
  subscriptionState,
  subscribedFromClaim,
} from '../server/src/subscription.mjs'
import { applySubscriptionEvent } from '../server/src/billing.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'
import {
  FREE_HUMAN_OPS,
  accountState,
  describeAccount,
  executeNoteOperation,
} from '../server/src/core.mjs'
import {
  SUBSCRIPTION_PRICE_USD as CLIENT_PRICE,
  formatPeriodEnd,
  subscriptionActiveAt as clientActiveAt,
  subscriptionState as clientState,
  type Subscription,
} from '../src/lib/subscription'

const now = new Date('2026-11-23T10:00:00.000Z')
const DAY = '2026-11-23'
const PERIOD_END = '2026-12-23T10:00:00.000Z'
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000)

const block = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  jid: 1,
  hash: '0123456789ab',
  bytes: 12,
  data: 'AAECAwQFBgcICQoL',
  clientId: 42,
  ...overrides,
})

const noteDoc = (overrides: Record<string, unknown> = {}) => ({
  ownerId: 'owner',
  folderId: null,
  aclSource: 'own',
  memberIds: ['owner'],
  roles: { owner: 'owner' },
  access: 'restricted',
  title: 'Nota',
  ...overrides,
})

const storeWith = (extra: Record<string, unknown> = {}) =>
  createMemoryStore({ 'notes/n1': noteDoc(), ...extra })

const op = (store: ReturnType<typeof storeWith>, input: Record<string, unknown> = {}) =>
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

/** El claim que el webhook deja en el token: fin del período en segundos epoch. */
const claimFor = (iso = PERIOD_END) => ({ subscription: true, subscriptionUntil: seconds(iso) })

const subscriptionEvent = (overrides: Record<string, unknown> = {}) => ({
  uid: 'owner',
  eventId: 'evt_1',
  status: 'active',
  currentPeriodEnd: PERIOD_END,
  provider: 'polar',
  subscriptionId: 'sub_1',
  eventAt: '2026-11-23T09:00:00.000Z',
  ...overrides,
})

describe('entitlement de la suscripción', () => {
  it('el plan es de $5 al mes y el techo antiabuso deja aire al humano', () => {
    expect(SUBSCRIPTION_PRICE_USD).toBe(5)
    expect(CLIENT_PRICE).toBe(SUBSCRIPTION_PRICE_USD)
    // 350 ms por bloque son ~171 bloques/min: 600 no frena a nadie escribiendo.
    expect(SUBSCRIBED_OPS_PER_MINUTE).toBe(600)
  })

  it('da acceso en activa, en gracia y en cancelada hasta el fin del período', () => {
    for (const status of ['active', 'grace', 'cancelled']) {
      expect(subscriptionActiveAt({ status, currentPeriodEnd: PERIOD_END }, now)).toBe(true)
      expect(subscriptionState({ status, currentPeriodEnd: PERIOD_END }, now)).toBe(status)
    }
  })

  it('no da acceso vencida ni caducada por fecha', () => {
    expect(subscriptionActiveAt({ status: 'expired', currentPeriodEnd: PERIOD_END }, now)).toBe(false)
    // El webhook de cancelación definitiva no puede dejar acceso abierto.
    expect(
      subscriptionActiveAt({ status: 'active', currentPeriodEnd: '2026-11-01T00:00:00.000Z' }, now)
    ).toBe(false)
    expect(
      subscriptionState({ status: 'active', currentPeriodEnd: '2026-11-01T00:00:00.000Z' }, now)
    ).toBe('expired')
    expect(subscriptionState(null, now)).toBe('none')
    expect(subscriptionActiveAt(null, now)).toBe(false)
    // Una fecha basura se trata como vencida, nunca como acceso eterno.
    expect(subscriptionActiveAt({ status: 'active', currentPeriodEnd: 'nope' }, now)).toBe(false)
  })

  it('el claim es absoluto: un token sin refrescar caduca solo', () => {
    expect(subscriptionClaim({ status: 'active', currentPeriodEnd: PERIOD_END }, now)).toEqual({
      subscription: true,
      subscriptionUntil: seconds(PERIOD_END),
    })
    expect(
      subscriptionClaim({ status: 'cancelled', currentPeriodEnd: '2026-11-01T00:00:00.000Z' }, now)
    ).toEqual({ subscription: false, subscriptionUntil: 0 })
    expect(subscribedFromClaim(claimFor(), now)).toBe(true)
    expect(subscribedFromClaim(claimFor('2026-11-22T00:00:00.000Z'), now)).toBe(false)
    expect(subscribedFromClaim({}, now)).toBe(false)
    expect(subscribedFromClaim(null, now)).toBe(false)
  })

  it('el techo antiabuso no rechaza: deja de cubrir al pasar el límite', () => {
    let clock = now.getTime()
    const limiter = createSubscriptionLimiter({ limit: 2, now: () => clock })
    expect(limiter.allow('owner')).toBe(true)
    expect(limiter.allow('owner')).toBe(true)
    expect(limiter.allow('owner')).toBe(false)
    // Otra cuenta tiene su propia ventana.
    expect(limiter.allow('editor')).toBe(true)
    clock += 60_000
    expect(limiter.allow('owner')).toBe(true)
  })

  it('describe lo que la UI necesita, incluido el fin del período', () => {
    expect(describeSubscription(null, now)).toBeNull()
    expect(describeSubscription({ status: 'grace', currentPeriodEnd: PERIOD_END, provider: 'polar' }, now))
      .toEqual({
        status: 'grace',
        active: true,
        currentPeriodEnd: PERIOD_END,
        provider: 'polar',
        cancelAtPeriodEnd: false,
        priceUsd: SUBSCRIPTION_PRICE_USD,
      })
    expect(
      describeSubscription({ status: 'cancelled', currentPeriodEnd: PERIOD_END }, now)
    ).toMatchObject({ status: 'cancelled', active: true })
    expect(
      describeSubscription({ status: 'active', currentPeriodEnd: '2026-11-01T00:00:00.000Z' }, now)
    ).toMatchObject({ status: 'expired', active: false })
  })

  it('el cliente lee los mismos estados y nombra la fecha del período', () => {
    const active: Subscription = { status: 'active', currentPeriodEnd: PERIOD_END }
    expect(clientActiveAt(active, now)).toBe(true)
    expect(clientState(active, now)).toBe('active')
    expect(clientActiveAt({ status: 'expired', currentPeriodEnd: PERIOD_END }, now)).toBe(false)
    expect(formatPeriodEnd(active)).toBe(
      new Date(PERIOD_END).toLocaleDateString('en-US', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    )
    expect(formatPeriodEnd(null)).toBe('')
  })
})

describe('webhook de suscripción (idempotente)', () => {
  it('escribe el entitlement y el claim, y no duplica el período', async () => {
    const store = createMemoryStore()
    const setClaim = vi.fn()

    const first = await applySubscriptionEvent(store, subscriptionEvent(), { now, setClaim })
    expect(first).toMatchObject({
      ok: true,
      idempotent: false,
      state: 'active',
      priceUsd: SUBSCRIPTION_PRICE_USD,
    })
    expect(setClaim).toHaveBeenCalledWith('owner', {
      subscription: true,
      subscriptionUntil: seconds(PERIOD_END),
    })
    expect(store.docs.get('profiles/owner')).toMatchObject({
      subscription: { status: 'active', currentPeriodEnd: PERIOD_END, provider: 'polar' },
    })
    expect(store.docs.has('subscriptionEvents/polar_evt_1')).toBe(true)

    const again = vi.fn()
    const second = await applySubscriptionEvent(store, subscriptionEvent(), { now, setClaim: again })
    expect(second.idempotent).toBe(true)
    expect(store.docs.get('profiles/owner').subscription.currentPeriodEnd).toBe(PERIOD_END)
    // El reintento repara el claim: es el camino rápido del proxy.
    expect(again).toHaveBeenCalledWith('owner', {
      subscription: true,
      subscriptionUntil: seconds(PERIOD_END),
    })
  })

  it('un evento viejo que llega tarde no pisa el estado nuevo', async () => {
    const store = createMemoryStore()
    await applySubscriptionEvent(store, subscriptionEvent(), { now })
    const late = await applySubscriptionEvent(
      store,
      subscriptionEvent({
        eventId: 'evt_0',
        status: 'cancelled',
        eventAt: '2026-11-22T09:00:00.000Z',
      }),
      { now }
    )

    expect(late).toMatchObject({ ok: true, idempotent: false, stale: true })
    expect(store.docs.get('profiles/owner').subscription.status).toBe('active')
  })

  it('la renovación extiende el período y nunca lo acorta', async () => {
    const store = createMemoryStore()
    await applySubscriptionEvent(store, subscriptionEvent(), { now })

    const renewed = await applySubscriptionEvent(
      store,
      subscriptionEvent({
        eventId: 'evt_2',
        currentPeriodEnd: '2027-01-23T10:00:00.000Z',
        eventAt: '2026-12-23T10:00:00.000Z',
      }),
      { now }
    )
    expect(renewed.subscription.currentPeriodEnd).toBe('2027-01-23T10:00:00.000Z')

    // Un `updated` con la fecha anterior no le quita días a nadie.
    const older = await applySubscriptionEvent(
      store,
      subscriptionEvent({
        eventId: 'evt_3',
        currentPeriodEnd: '2026-12-23T10:00:00.000Z',
        eventAt: '2026-12-24T10:00:00.000Z',
      }),
      { now }
    )
    expect(older.subscription.currentPeriodEnd).toBe('2027-01-23T10:00:00.000Z')
  })

  it('cancelar deja acceso hasta el fin del período; revocar lo corta', async () => {
    const store = createMemoryStore()
    await applySubscriptionEvent(store, subscriptionEvent(), { now })

    const cancelled = await applySubscriptionEvent(
      store,
      subscriptionEvent({
        eventId: 'evt_cancel',
        status: 'cancelled',
        cancelAtPeriodEnd: true,
        eventAt: '2026-11-24T09:00:00.000Z',
      }),
      { now: new Date('2026-11-24T09:00:00.000Z') }
    )
    expect(cancelled.state).toBe('cancelled')
    expect(
      subscriptionActiveAt(cancelled.subscription, new Date('2026-12-01T00:00:00.000Z'))
    ).toBe(true)
    // Al vencer cae a la cuota gratis, no a "sin acceso".
    expect(
      subscriptionActiveAt(cancelled.subscription, new Date('2026-12-24T00:00:00.000Z'))
    ).toBe(false)

    const revoked = await applySubscriptionEvent(
      store,
      subscriptionEvent({
        eventId: 'evt_revoked',
        status: 'expired',
        eventAt: '2026-12-02T09:00:00.000Z',
      }),
      { now: new Date('2026-12-02T09:00:00.000Z') }
    )
    expect(revoked.state).toBe('expired')
    expect(subscriptionActiveAt(revoked.subscription, new Date('2026-12-02T10:00:00.000Z'))).toBe(
      false
    )
  })

  it('un evento sin uid no se guarda y un id inválido se rechaza', async () => {
    const store = createMemoryStore()
    await expect(applySubscriptionEvent(store, subscriptionEvent({ eventId: 'a/b' }), { now }))
      .rejects.toThrow('invalid-event-id')
    await expect(applySubscriptionEvent(store, subscriptionEvent({ status: 'weird' }), { now }))
      .rejects.toThrow('invalid-subscription-status')
    await expect(applySubscriptionEvent(store, subscriptionEvent({ uid: '' }), { now }))
      .rejects.toThrow('missing-uid')
    expect(store.docs.size).toBe(0)
  })

  it('normaliza el período absoluto del proveedor', () => {
    expect(
      nextSubscription(null, subscriptionEvent(), now).subscription.currentPeriodEnd
    ).toBe(PERIOD_END)
  })
})

describe('proxy con plan activo', () => {
  it('1 h de tipeo no toca el muro ni el saldo', async () => {
    const store = storeWith({ 'credits/owner': { balanceUsd: 0 } })
    // El muro real está en 6.000: la cuota chica del test lo hace visible.
    for (let index = 0; index < 5; index += 1) {
      const result = await op(store, { opId: `op_block${index}`, claims: claimFor(), quota: 2 })
      expect(result.ok).toBe(true)
      expect(result.chargeUsd).toBe(0)
      expect(result.subscribed).toBe(true)
      expect(result.state).toBe('subscribed')
      // No descuenta cuota: el día que vence arranca con la cuota entera.
      expect(result.allowance.humanOps).toBe(0)
    }
    expect(store.docs.get(`allowance/owner/days/${DAY}`).writes).toBe(5)
    expect(store.docs.get('credits/owner').balanceUsd).toBe(0)
    expect(store.docs.has('credits/owner/ledger/')).toBe(false)
  })

  it('sin plan, la misma secuencia se frena en el tope', async () => {
    const store = storeWith()
    await op(store, { opId: 'op_block0', quota: 2 })
    await op(store, { opId: 'op_block1', quota: 2 })
    const blocked = await op(store, { opId: 'op_block2', quota: 2 })

    expect(blocked.ok).toBe(false)
    expect(blocked).toMatchObject({ status: 402, error: 'no-funds', state: 'free-exhausted' })
  })

  it('un claim vencido vuelve a cobrar la cuota', async () => {
    const store = storeWith({ [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 2 } })
    const result = await op(store, {
      opId: 'op_block0',
      claims: claimFor('2026-11-01T00:00:00.000Z'),
      quota: 2,
    })
    expect(result.ok).toBe(false)
    expect(result.subscribed).toBeUndefined()
    expect(result.state).toBe('free-exhausted')
  })

  it('el invitado gasta la suscripción del dueño (D7)', async () => {
    const store = storeWith({
      'notes/n1': noteDoc({ memberIds: ['owner', 'editor'], roles: { owner: 'owner', editor: 'editor' } }),
      'profiles/owner': {
        subscription: { status: 'active', currentPeriodEnd: PERIOD_END, provider: 'polar' },
      },
    })
    const result = await op(store, { senderUid: 'editor', opId: 'op_guest0001', quota: 0 })

    expect(result.ok).toBe(true)
    expect(result.subscribed).toBe(true)
    expect(result.allowance.humanOps).toBe(0)
  })

  it('el claim del invitado no cubre la nota de un dueño sin plan', async () => {
    const store = storeWith({
      'notes/n1': noteDoc({ memberIds: ['owner', 'editor'], roles: { owner: 'owner', editor: 'editor' } }),
    })
    const result = await op(store, {
      senderUid: 'editor',
      opId: 'op_guest0002',
      claims: claimFor(),
      quota: 0,
    })

    expect(result.ok).toBe(false)
    expect(result.error).toBe('no-funds')
  })

  it('el techo antiabuso degrada a la cuota, no rechaza', async () => {
    let clock = now.getTime()
    const limiter = createSubscriptionLimiter({ limit: 2, now: () => clock })
    const store = storeWith()
    const claims = claimFor()

    expect((await op(store, { opId: 'op_block0', claims, quota: 0, subscriptionLimiter: limiter })).ok).toBe(true)
    expect((await op(store, { opId: 'op_block1', claims, quota: 0, subscriptionLimiter: limiter })).ok).toBe(true)
    const overCap = await op(store, { opId: 'op_block2', claims, quota: 0, subscriptionLimiter: limiter })
    expect(overCap.ok).toBe(false)
    expect(overCap.error).toBe('no-funds')

    // Al minuto siguiente vuelve a estar cubierto.
    clock += 60_000
    const later = await op(store, { opId: 'op_block3', claims, quota: 0, subscriptionLimiter: limiter })
    expect(later.ok).toBe(true)
    expect(later.subscribed).toBe(true)
  })

  it('el reintento de un mismo opId no gasta cupo del techo', async () => {
    let clock = now.getTime()
    const limiter = createSubscriptionLimiter({ limit: 1, now: () => clock })
    const store = storeWith()
    const claims = claimFor()

    expect((await op(store, { claims, quota: 0, subscriptionLimiter: limiter })).ok).toBe(true)
    const retry = await op(store, { claims, quota: 0, subscriptionLimiter: limiter })
    expect(retry.idempotent).toBe(true)
    expect(retry.ok).toBe(true)
  })

  it('la cuenta informa el plan y su estado', async () => {
    const store = storeWith({
      'profiles/owner': {
        subscription: { status: 'active', currentPeriodEnd: PERIOD_END, provider: 'polar' },
      },
    })
    const account = await describeAccount(store, 'owner', { now })

    expect(account).toMatchObject({
      subscribed: true,
      state: 'subscribed',
      subscription: { status: 'active', active: true, currentPeriodEnd: PERIOD_END, priceUsd: 5 },
    })
    expect(accountState({ subscribed: true, humanOps: FREE_HUMAN_OPS + 1 })).toBe('subscribed')
  })

  it('el plan no saltea el muro de storage, que es antabuso', async () => {
    const store = storeWith({
      [`allowance/owner`]: { storageBytes: 100 * 1024 * 1024 },
    })
    const result = await op(store, {
      kind: 'body',
      opId: 'op_bodyplan01',
      payload: { markdown: '# x', version: 1 },
      claims: claimFor(),
    })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('storage-over')
  })
})
