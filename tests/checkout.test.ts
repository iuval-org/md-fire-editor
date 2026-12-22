// E6: sesión de checkout del MoR y webhook firmado. Sin red: `fetch` y el
// cuerpo del evento se inyectan. El proveedor es Polar (Lemon Squeezy cerró
// las altas nuevas), firma Standard Webhooks + el esquema viejo de Polar.
import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createPolar, verifySignature } from '../server/src/providers/polar.mjs'
import { creditTopUp, expiryFrom } from '../server/src/billing.mjs'
import { describeAccount } from '../server/src/core.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'

const SECRET = 'whsec_' + Buffer.from('clave-de-prueba-32-bytes-larga!!').toString('base64')
const LEGACY_SECRET = 'polar_legacy_secret'
const config = {
  accessToken: 'polar_oat_test',
  productId: '1b0f8a2c-0000-4000-8000-000000000001',
  webhookSecret: SECRET,
}

const now = () => Date.parse('2026-11-24T12:00:00.000Z')
const stamp = '1795521600' // 2026-11-24T12:00:00Z

function signStandard(raw: string, id = 'msg_1', timestamp = stamp, secret = SECRET) {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64')
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` }
}

function signLegacy(raw: string, secret = LEGACY_SECRET) {
  return { 'webhook-signature': createHmac('sha256', secret).update(raw).digest('hex') }
}

const orderEvent = JSON.stringify({
  type: 'order.paid',
  timestamp: '2026-11-24T12:00:00Z',
  api_version: '2026-10',
  data: {
    id: 'order_1',
    paid: true,
    status: 'paid',
    net_amount: 500,
    total_amount: 610,
    customer_id: 'cus_1',
    metadata: { uid: 'owner' },
  },
})

describe('firma del webhook', () => {
  it('acepta Standard Webhooks y rechaza firma, timestamp o id cambiados', () => {
    const headers = signStandard(orderEvent)
    expect(verifySignature({ rawBody: orderEvent, headers, secret: SECRET, now })).toBe(true)

    expect(
      verifySignature({
        rawBody: orderEvent + ' ',
        headers,
        secret: SECRET,
        now,
      })
    ).toBe(false)

    // Fuera de la ventana de 5 minutos.
    expect(
      verifySignature({
        rawBody: orderEvent,
        headers: signStandard(orderEvent, 'msg_1', String(Number(stamp) - 600)),
        secret: SECRET,
        now,
      })
    ).toBe(false)

    expect(
      verifySignature({
        rawBody: orderEvent,
        headers: { ...headers, 'webhook-id': 'msg_2' },
        secret: SECRET,
        now,
      })
    ).toBe(false)

    expect(verifySignature({ rawBody: orderEvent, headers, secret: '', now })).toBe(false)
  })

  it('acepta el secreto viejo de Polar (hex sobre el cuerpo)', () => {
    const headers = signLegacy(orderEvent)
    expect(verifySignature({ rawBody: orderEvent, headers, secret: LEGACY_SECRET, now })).toBe(true)
    expect(
      verifySignature({ rawBody: orderEvent + 'x', headers, secret: LEGACY_SECRET, now })
    ).toBe(false)
  })
})

describe('sesión de checkout', () => {
  it('manda el pack como precio ad-hoc del producto', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'cs_1', url: 'https://polar.sh/checkout/cs_1', status: 'open' }),
    }))
    const polar = createPolar({ ...config, fetchImpl })
    const session = await polar.createSession({
      uid: 'owner',
      packUsd: 5,
      email: 'o@x.test',
      successUrl: 'https://app.test/ok',
    })

    expect(session).toEqual({ url: 'https://polar.sh/checkout/cs_1', id: 'cs_1' })
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.polar.sh/v1/checkouts/')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer polar_oat_test' })
    const body = JSON.parse(String(init.body))
    expect(body.products).toEqual([config.productId])
    expect(body.prices[config.productId]).toEqual([{ amount_type: 'fixed', price_amount: 500 }])
    expect(body.metadata).toEqual({ uid: 'owner' })
    expect(body.external_customer_id).toBe('owner')
    expect(body.allow_discount_codes).toBe(false)
    expect(body.success_url).toBe('https://app.test/ok')
  })

  it('con un producto de precio libre manda el monto en `amount`', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ url: 'https://x.test/c' }) }))
    const polar = createPolar({ ...config, productId: undefined, customProductId: 'prod-custom', fetchImpl })

    await polar.createSession({ uid: 'owner', packUsd: 7.5 })
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body))
    expect(body.products).toEqual(['prod-custom'])
    expect(body.amount).toBe(750)
    expect(body.prices).toBeUndefined()
    expect(body.metadata).toEqual({ uid: 'owner' })
  })

  it('usa un producto por pack cuando están configurados', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ url: 'https://x.test/c' }) }))
    const polar = createPolar({
      ...config,
      productId: undefined,
      products: { 5: 'prod-5', 20: 'prod-20' },
      fetchImpl,
    })

    await polar.createSession({ uid: 'owner', packUsd: 5 })
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body))
    expect(body.products).toEqual(['prod-5'])
    // El precio sale del catálogo: no se manda precio ad-hoc.
    expect(body.prices).toBeUndefined()

    await expect(polar.createSession({ uid: 'owner', packUsd: 7 })).rejects.toThrow('pack 7')
  })

  it('no abre checkout por debajo del piso publicado', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ url: 'https://x.test/c' }) }))
    const polar = createPolar({ ...config, fetchImpl })

    // El pack de $1 se retiró: con el fee del MoR deja 45 % neto.
    await expect(polar.createSession({ uid: 'owner', packUsd: 1 })).rejects.toThrow('pack mínimo')
    await expect(polar.createSession({ uid: 'owner', packUsd: 4.99 })).rejects.toThrow('pack mínimo')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('usa el sandbox cuando se pide', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ url: 'https://x.test/c' }) }))
    await createPolar({ ...config, server: 'sandbox', fetchImpl }).createSession({ uid: 'o', packUsd: 20 })
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe('https://sandbox-api.polar.sh/v1/checkouts/')
  })

  it('falla si el MoR no devuelve una URL https', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'cs_1' }) }))
    await expect(
      createPolar({ ...config, fetchImpl }).createSession({ uid: 'owner', packUsd: 5 })
    ).rejects.toThrow('URL https')
  })

  it('propaga el error del MoR con el status', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 422, text: async () => 'bad' }))
    await expect(
      createPolar({ ...config, fetchImpl }).createSession({ uid: 'owner', packUsd: 5 })
    ).rejects.toThrow('422')
  })
})

describe('webhook', () => {
  it('traduce la orden a uid + monto neto', async () => {
    const polar = createPolar({ ...config, now })
    const event = await polar.parseWebhook(orderEvent, signStandard(orderEvent))
    expect(event).toEqual({
      kind: 'order',
      uid: 'owner',
      eventId: 'order_1',
      amountUsd: 5,
      provider: 'polar',
    })
  })

  it('rechaza una firma inválida', async () => {
    const polar = createPolar({ ...config, now })
    await expect(
      polar.parseWebhook(orderEvent, { 'webhook-signature': 'v1,deadbeef' })
    ).rejects.toMatchObject({ status: 401 })
  })

  it('ignora eventos que no acreditan saldo', async () => {
    const polar = createPolar({ ...config, now })
    const event = JSON.stringify({ type: 'order.refunded', data: { id: 'order_2' } })
    const parsed = await polar.parseWebhook(event, signStandard(event))
    expect(parsed).toMatchObject({ ignored: true, eventName: 'order.refunded' })
  })

  it('ignora una orden impaga', async () => {
    const polar = createPolar({ ...config, now })
    const event = JSON.stringify({
      type: 'order.paid',
      data: { id: 'order_3', paid: false, net_amount: 500, metadata: { uid: 'owner' } },
    })
    const parsed = await polar.parseWebhook(event, signStandard(event))
    expect(parsed).toMatchObject({ ignored: true })
  })

  it('rechaza un evento sin uid o sin monto', async () => {
    const polar = createPolar({ ...config, now })
    const event = JSON.stringify({
      type: 'order.paid',
      data: { id: 'order_4', paid: true, net_amount: 0, metadata: {} },
    })
    await expect(polar.parseWebhook(event, signStandard(event))).rejects.toMatchObject({ status: 400 })
  })
})

describe('suscripción mensual (D15)', () => {
  const subConfig = { ...config, subscriptionProductId: 'prod_sub_monthly' }

  const subEvent = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'subscription.created',
      timestamp: '2026-11-24T12:00:00Z',
      data: {
        id: 'sub_1',
        status: 'active',
        current_period_end: '2026-12-24T12:00:00Z',
        cancel_at_period_end: false,
        metadata: { uid: 'owner', kind: 'subscription' },
        customer: { external_id: 'owner' },
        ...overrides,
      },
    })

  it('el checkout usa el producto recurrente y marca el evento como suscripción', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'cs_sub', url: 'https://polar.sh/checkout/cs_sub' }),
    }))
    const polar = createPolar({ ...subConfig, fetchImpl })
    expect(polar.subscriptionEnabled).toBe(true)

    const session = await polar.createSubscriptionSession({
      uid: 'owner',
      email: 'o@x.test',
      successUrl: 'https://app.test/?sub=ok',
    })
    expect(session.url).toBe('https://polar.sh/checkout/cs_sub')
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    expect(body.products).toEqual(['prod_sub_monthly'])
    expect(body.metadata).toEqual({ uid: 'owner', kind: 'subscription' })
    expect(body.external_customer_id).toBe('owner')
    expect(body.success_url).toBe('https://app.test/?sub=ok')
    // Sin monto ad-hoc: el precio lo pone el catálogo recurrente.
    expect(body.prices).toBeUndefined()
    expect(body.amount).toBeUndefined()
  })

  it('sin producto recurrente el checkout de la suscripción no se inventa', async () => {
    const polar = createPolar({ ...config, now })
    expect(polar.subscriptionEnabled).toBe(false)
    await expect(polar.createSubscriptionSession({ uid: 'owner' })).rejects.toMatchObject({
      status: 503,
    })
  })

  it('traduce los eventos de suscripción al entitlement, con el período absoluto', async () => {
    const polar = createPolar({ ...subConfig, now })
    const raw = subEvent({ id: 'sub_1', status: 'active' })
    const event = await polar.parseWebhook(raw, signStandard(raw))

    expect(event).toMatchObject({
      kind: 'subscription',
      uid: 'owner',
      status: 'active',
      currentPeriodEnd: '2026-12-24T12:00:00Z',
      subscriptionId: 'sub_1',
      provider: 'polar',
      cancelAtPeriodEnd: false,
      eventAt: '2026-11-24T12:00:00Z',
    })
    expect(event.eventId).toBeTruthy()
  })

  it('cada estado del proveedor cae en uno de los cuatro de D15', async () => {
    const polar = createPolar({ ...subConfig, now })
    const statusFor = async (type: string, data: Record<string, unknown> = {}) => {
      const raw = JSON.stringify({
        type,
        timestamp: '2026-11-24T12:00:00Z',
        data: { id: 'sub_1', ...data, metadata: { uid: 'owner' } },
      })
      const parsed = (await polar.parseWebhook(raw, signStandard(raw))) as { status?: string }
      return parsed?.status
    }

    expect(await statusFor('subscription.active', { current_period_end: '2026-12-24T12:00:00Z' })).toBe('active')
    // Cancelar a fin de período: el proveedor todavía dice `active`, pero el
    // plan ya está cancelado y el acceso dura hasta la fecha.
    expect(
      await statusFor('subscription.canceled', {
        status: 'active',
        current_period_end: '2026-12-24T12:00:00Z',
      })
    ).toBe('cancelled')
    expect(await statusFor('subscription.past_due', { status: 'past_due' })).toBe('grace')
    expect(await statusFor('subscription.revoked', { status: 'canceled' })).toBe('expired')
  })

  it('el uid cae al cliente externo y sin uid el evento se ignora', async () => {
    const polar = createPolar({ ...subConfig, now })
    const fromCustomer = JSON.stringify({
      type: 'subscription.active',
      timestamp: '2026-11-24T12:00:00Z',
      data: { id: 'sub_2', status: 'active', customer: { external_id: 'owner' } },
    })
    const event = (await polar.parseWebhook(fromCustomer, signStandard(fromCustomer))) as {
      uid?: string
    }
    expect(event.uid).toBe('owner')

    const orphan = JSON.stringify({
      type: 'subscription.active',
      timestamp: '2026-11-24T12:00:00Z',
      data: { id: 'sub_3', status: 'active' },
    })
    expect(await polar.parseWebhook(orphan, signStandard(orphan))).toMatchObject({
      ignored: true,
      reason: 'no-uid',
    })
  })

  it('sin id de evento, la huella del cuerpo sirve de marca estable', async () => {
    const polar = createPolar({ ...subConfig, now })
    const raw = subEvent({ id: 'sub_1' })
    const first = (await polar.parseWebhook(raw, signStandard(raw))) as { eventId: string }
    const second = (await polar.parseWebhook(raw, signStandard(raw, 'msg_2'))) as { eventId: string }

    expect(first.eventId).toMatch(/^[A-Za-z0-9_-]{1,128}$/)
    expect(first.eventId).toBe(second.eventId)
  })

  it('el cobro de la suscripción no acredita saldo prepago', async () => {
    const polar = createPolar({ ...subConfig, now })
    const raw = JSON.stringify({
      type: 'order.paid',
      timestamp: '2026-11-24T12:00:00Z',
      data: {
        id: 'order_sub_1',
        paid: true,
        status: 'paid',
        net_amount: 500,
        subscription_id: 'sub_1',
        metadata: { uid: 'owner', kind: 'subscription' },
      },
    })
    expect(await polar.parseWebhook(raw, signStandard(raw))).toMatchObject({
      ignored: true,
      eventName: 'order.paid',
      reason: 'subscription-order',
    })
  })
})

// Ticket #16 (P1): el saldo vence a los 24 meses (D3) y una recarga no puede
// revivir el saldo viejo: lo que se acredita es el pack nuevo con su vigencia.
describe('vigencia del saldo (D3)', () => {
  const at = new Date(now())

  it('acredita el pack con vencimiento a 24 meses desde ahora', async () => {
    const store = createMemoryStore()
    const result = await creditTopUp(store, {
      uid: 'owner',
      amountUsd: 20,
      eventId: 'order_vig_1',
      provider: 'polar',
      now: at,
    })

    expect(result).toMatchObject({ ok: true, balanceUsd: 20 })
    expect(store.docs.get('credits/owner')).toMatchObject({
      balanceUsd: 20,
      expiresAt: expiryFrom(at).toISOString(),
    })
    expect(expiryFrom(at).toISOString()).toBe('2028-11-24T00:00:00.000Z')
  })

  it('una recarga después del vencimiento no revive el saldo viejo', async () => {
    const store = createMemoryStore({
      'credits/owner': {
        balanceUsd: 7,
        totalToppedUpUsd: 7,
        expiresAt: '2026-01-01T00:00:00.000Z',
      },
    })
    const result = await creditTopUp(store, {
      uid: 'owner',
      amountUsd: 5,
      eventId: 'order_vig_2',
      provider: 'polar',
      now: at,
    })

    // Solo el pack nuevo: los $7 vencidos no se gastan ni se suman.
    expect(result.balanceUsd).toBe(5)
    expect(store.docs.get('credits/owner')).toMatchObject({
      balanceUsd: 5,
      totalToppedUpUsd: 12,
      expiresAt: expiryFrom(at).toISOString(),
    })
    // Y el saldo acreditado ya se puede usar.
    expect(await describeAccount(store, 'owner', { now: at })).toMatchObject({
      balanceUsd: 5,
      expired: false,
    })
  })

  it('un saldo vencido se reporta como 0 en /v1/account', async () => {
    const store = createMemoryStore({
      'credits/owner': { balanceUsd: 7, totalToppedUpUsd: 7, expiresAt: '2026-01-01T00:00:00.000Z' },
    })

    expect(await describeAccount(store, 'owner', { now: at })).toMatchObject({
      balanceUsd: 0,
      expired: true,
      expiresAt: '2026-01-01T00:00:00.000Z',
    })
  })
})
