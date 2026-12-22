// Acreditar saldo y aplicar la suscripción: las dos piezas del proxy que
// cambian el estado comercial de una cuenta. Todo lo demás resta (débito por
// operación) o lee.
import {
  CREDIT_EXPIRY_MONTHS,
  MIN_TOP_UP_USD,
  docPath,
  roundUsd,
} from './core.mjs'
import {
  SUBSCRIPTION_PRICE_USD,
  nextSubscription,
  subscriptionClaim,
  subscriptionState,
} from './subscription.mjs'
import { applyMetricsUpdateTx } from './metrics.mjs'

/** El saldo vence a los 24 meses (D3), contados desde la acreditación. */
export function expiryFrom(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + CREDIT_EXPIRY_MONTHS, now.getUTCDate())
  )
}

/**
 * Acredita una recarga confirmada por el MoR. Es idempotente por evento del
 * proveedor: el webhook puede reintentar sin duplicar el saldo.
 */
export async function creditTopUp(
  store,
  { uid, amountUsd, eventId, provider = 'unknown', now = new Date() }
) {
  if (typeof uid !== 'string' || !uid) throw new Error('missing-uid')
  if (typeof eventId !== 'string' || !eventId) throw new Error('missing-event-id')
  const amount = roundUsd(amountUsd)
  if (!(amount >= MIN_TOP_UP_USD)) throw new Error('amount-below-minimum')

  const paymentPath = docPath.payment(provider, eventId)
  const expiresAt = expiryFrom(now).toISOString()

  return store.runTransaction(async (tx) => {
    if (await tx.get(paymentPath)) {
      return { ok: true, idempotent: true, eventId }
    }
    const credits = (await tx.get(docPath.credits(uid))) ?? {}
    const balanceUsd = roundUsd((credits.balanceUsd ?? 0) + amount)
    await applyMetricsUpdateTx(tx, {
      uid,
      state: 'paid',
      paid: true,
      revenue: { topupUsd: amount },
      event: {
        name: 'topup_paid',
        provider,
        amountUsd: amount,
      },
      now,
    })
    tx.set(
      docPath.credits(uid),
      {
        balanceUsd,
        totalToppedUpUsd: roundUsd((credits.totalToppedUpUsd ?? 0) + amount),
        expiresAt,
        updatedAt: now,
      },
      { merge: true }
    )
    tx.set(docPath.ledger(uid, tx.newId()), {
      kind: 'topup',
      amountUsd: amount,
      provider,
      eventId,
      expiresAt,
      at: now.toISOString(),
    })
    tx.set(paymentPath, {
      uid,
      amountUsd: amount,
      provider,
      eventId,
      creditedAt: now.toISOString(),
    })
    return { ok: true, idempotent: false, eventId, balanceUsd, expiresAt }
  })
}

const EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Aplica un evento de suscripción del MoR (D15): escribe
 * `profiles/{uid}.subscription` y la marca de idempotencia en una transacción.
 *
 * Dos entregas del mismo evento no duplican el período por dos razones: la
 * marca corta el segundo intento, y el período llega *absoluto* del proveedor
 * (`current_period_end`), nunca calculado sumando un mes de nuestro lado.
 *
 * `setClaim` se llama siempre, también en el camino idempotente: un reintento
 * del proveedor repara un claim que falló la vez anterior (es el camino rápido
 * del proxy, sin una lectura por operación). Si falla, el error sube y el
 * webhook responde 5xx para que el MoR reintente, que es la única forma de que
 * el claim no quede mintiendo.
 */
export async function applySubscriptionEvent(
  store,
  event,
  { now = new Date(), setClaim = null } = {}
) {
  const uid = event?.uid
  if (typeof uid !== 'string' || !uid) throw new Error('missing-uid')
  const provider = typeof event.provider === 'string' && event.provider ? event.provider : 'unknown'
  const eventId = event.eventId
  if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) throw new Error('invalid-event-id')

  const profilePath = docPath.profile(uid)
  const markerPath = docPath.subscriptionEvent(provider, eventId)

  const result = await store.runTransaction(async (tx) => {
    if (await tx.get(markerPath)) {
      const profile = await tx.get(profilePath)
      return { ok: true, idempotent: true, subscription: profile?.subscription ?? null }
    }
    const profile = (await tx.get(profilePath)) ?? {}
    const previousStatus = profile.subscription?.status ?? null
    const next = nextSubscription(profile.subscription ?? null, event, now)
    if (!next.stale) {
      const nextStatus = next.subscription.status
      let metricEvent = null
      let subscriptionUsd = 0
      if (nextStatus === 'active' && previousStatus !== 'active') {
        metricEvent = {
          name: 'subscription_started',
          provider,
          priceUsd: SUBSCRIPTION_PRICE_USD,
        }
        subscriptionUsd = SUBSCRIPTION_PRICE_USD
      } else if (nextStatus === 'cancelled' && previousStatus !== 'cancelled') {
        metricEvent = {
          name: 'subscription_cancelled',
          provider,
          cancelAtPeriodEnd: next.subscription.cancelAtPeriodEnd,
        }
      } else if (nextStatus === 'grace' && previousStatus !== 'grace') {
        metricEvent = {
          name: 'subscription_payment_failed',
          provider,
        }
      }
      const isPaid = nextStatus === 'active' || nextStatus === 'grace' || nextStatus === 'cancelled'
      await applyMetricsUpdateTx(tx, {
        uid,
        state: isPaid ? 'subscribed' : 'free',
        paid: isPaid,
        revenue: subscriptionUsd > 0 ? { subscriptionUsd } : null,
        event: metricEvent,
        now,
      })
    }
    tx.set(profilePath, { subscription: next.subscription, updatedAt: now }, { merge: true })
    tx.set(markerPath, {
      uid,
      provider,
      eventId,
      status: next.subscription.status,
      currentPeriodEnd: next.subscription.currentPeriodEnd,
      at: now.toISOString(),
    })
    return {
      ok: true,
      idempotent: false,
      stale: Boolean(next.stale),
      subscription: next.subscription,
    }
  })

  if (typeof setClaim === 'function') {
    await setClaim(uid, subscriptionClaim(result.subscription, now))
  }
  return {
    ...result,
    priceUsd: SUBSCRIPTION_PRICE_USD,
    state: subscriptionState(result.subscription, now),
  }
}
