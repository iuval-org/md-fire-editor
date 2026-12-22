// Acreditar saldo y aplicar la suscripción: las piezas del proxy que cambian el
// estado comercial de una cuenta — suman plata, activan el plan Equipo (D14) y
// aplican la suscripción individual (D15). Todo lo demás resta (débito por
// operación) o lee.
import {
  CREDIT_EXPIRY_MONTHS,
  LOW_BALANCE_USD,
  MIN_TOP_UP_USD,
  creditsExpired,
  dayKey,
  docPath,
  roundUsd,
  spendableUsd,
} from './core.mjs'
import { TEAM_MAX_SEATS, TEAM_PLAN, TEAM_PRICE_USD, validTeam } from './teams.mjs'
import {
  SUBSCRIPTION_PRICE_USD,
  billablePeriod,
  nextSubscription,
  subscriptionActiveAt,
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
    // Un saldo vencido no se revive cargando: lo que se acredita es el pack
    // nuevo, con su propia vigencia de 24 meses desde ahora (D3).
    const previousBalance = creditsExpired(credits, now)
      ? 0
      : Math.max(0, Number(credits.balanceUsd ?? 0))
    const balanceUsd = roundUsd(previousBalance + amount)
    await applyMetricsUpdateTx(tx, {
      uid,
      state: 'paid',
      paid: true,
      activity: false,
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

/**
 * Marca al dueño como pagador de su equipo. Se llama al abrir el checkout y al
 * activarse la suscripción: `credits/{uid}.teamId` es lo que lee el proxy en
 * cada operación para atribuir el gasto sin una lectura extra (D14).
 */
export async function linkTeamPayer(store, { teamId, uid, now = new Date() }) {
  if (typeof teamId !== 'string' || !teamId) throw new Error('missing-team-id')
  if (typeof uid !== 'string' || !uid) throw new Error('missing-uid')
  if (teamId !== uid) return { ok: false, status: 403, error: 'not-team-owner' }

  return store.runTransaction(async (tx) => {
    const team = await tx.get(docPath.team(teamId))
    if (!team) return { ok: false, status: 404, error: 'team-not-found' }
    if (team.ownerId !== uid) return { ok: false, status: 403, error: 'not-team-owner' }
    const invalid = validTeam(team)
    if (invalid) return { ok: false, status: 400, error: invalid }

    tx.set(docPath.credits(uid), { teamId, updatedAt: now }, { merge: true })
    return { ok: true, teamId, team }
  })
}

/**
 * Activa, actualiza o cancela el plan Equipo desde el webhook firmado. Es
 * idempotente por evento del proveedor: un reintento no vuelve a escribir.
 *
 * Un equipo borrado o con otro dueño no se reintenta: el evento se ignora, no
 * se responde 404 (Polar reintentaría para siempre un documento que ya no va a
 * existir).
 */
export async function activateTeamSubscription(
  store,
  {
    teamId,
    uid,
    eventId,
    provider = 'unknown',
    status = 'active',
    subscriptionId = null,
    currentPeriodEnd = null,
    now = new Date(),
  }
) {
  if (typeof teamId !== 'string' || !teamId) throw new Error('missing-team-id')
  if (typeof uid !== 'string' || !uid) throw new Error('missing-uid')
  if (typeof eventId !== 'string' || !eventId) throw new Error('missing-event-id')
  if (teamId !== uid) return { ok: true, ignored: true, reason: 'not-team-owner' }

  const paymentPath = docPath.payment(provider, eventId)
  return store.runTransaction(async (tx) => {
    if (await tx.get(paymentPath)) {
      return { ok: true, idempotent: true, eventId, teamId }
    }
    const team = await tx.get(docPath.team(teamId))
    if (!team) return { ok: true, ignored: true, reason: 'team-not-found' }
    if (team.ownerId !== uid) return { ok: true, ignored: true, reason: 'not-team-owner' }

    const subscription = {
      provider,
      id: subscriptionId,
      status,
      currentPeriodEnd,
      updatedAt: now.toISOString(),
    }
    tx.set(
      docPath.team(teamId),
      {
        plan: TEAM_PLAN,
        priceUsd: TEAM_PRICE_USD,
        maxSeats: TEAM_MAX_SEATS,
        subscription,
        updatedAt: now,
      },
      { merge: true }
    )
    // El pagador del equipo es el dueño: el proxy atribuye el gasto leyendo el
    // saldo, que ya tiene `teamId` (linkTeamPayer). Se re-escribe acá para que
    // una suscripción creada desde el dashboard de Polar también atribuya.
    tx.set(docPath.credits(uid), { teamId, updatedAt: now }, { merge: true })
    tx.set(paymentPath, {
      kind: 'team-subscription',
      teamId,
      uid,
      provider,
      eventId,
      status,
      subscriptionId,
      at: now.toISOString(),
    })
    return { ok: true, idempotent: false, eventId, teamId, status }
  })
}

/**
 * Último día en que la cuenta integra la base del churn (suscripciones que
 * todavía se pueden dar de baja). Vigente: hasta el fin del período. Al darse de
 * baja o vencer: hoy, aunque conserve el acceso ya pagado. `null` = no cambia:
 * una baja ya contada no vuelve a entrar en la base de los meses siguientes.
 */
function subscriberThroughDay(previousStatus, subscription, now) {
  const today = dayKey(now)
  const live = (status) => status === 'active' || status === 'grace'
  if (live(subscription.status)) {
    const endDay = dayKey(new Date(subscription.currentPeriodEnd))
    return endDay > today ? endDay : today
  }
  const cancelledNow = subscription.status === 'cancelled' && previousStatus !== 'cancelled'
  return cancelledNow || live(previousStatus) ? today : null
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
    const previous = profile.subscription ?? null
    const previousStatus = previous?.status ?? null
    const next = nextSubscription(previous, event, now)
    if (!next.stale) {
      const nextStatus = next.subscription.status
      // El ingreso va por período pago, no por transición: cada renovación
      // corre `currentPeriodEnd` y suma una vez; un `updated` del mismo período,
      // o el cobro recuperado de un período ya contado, no suma.
      const period = billablePeriod(previous, next.subscription)
      next.subscription.billedThrough = period.billedThrough
      const subscriptionUsd = period.billable ? SUBSCRIPTION_PRICE_USD : 0
      let metricEvent = null
      // Alta = no había plan, o el anterior ya había terminado. Recuperarse de un
      // pago fallido o deshacer una baja sigue siendo la misma suscripción.
      if (
        nextStatus === 'active' &&
        (previousStatus === null ||
          previousStatus === 'expired' ||
          (previousStatus === 'cancelled' && !subscriptionActiveAt(previous, now)))
      ) {
        metricEvent = {
          name: 'subscription_started',
          provider,
          priceUsd: SUBSCRIPTION_PRICE_USD,
        }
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
      } else if (nextStatus === 'expired' && (previousStatus === 'active' || previousStatus === 'grace')) {
        // Vencer sin haber pasado por `cancelled` también es una baja: la base del
        // churn cuenta a esta cuenta como suscriptora, así que la baja tiene que sumar.
        metricEvent = {
          name: 'subscription_cancelled',
          provider,
          cancelAtPeriodEnd: false,
        }
      }
      const isPaid = nextStatus === 'active' || nextStatus === 'grace' || nextStatus === 'cancelled'
      // Sin plan manda el prepago: quien tiene saldo sigue siendo cuenta paga.
      const balanceUsd = isPaid ? 0 : spendableUsd(await tx.get(docPath.credits(uid)), now)
      const lapsedState = balanceUsd <= 0 ? 'free' : balanceUsd < LOW_BALANCE_USD ? 'low' : 'paid'
      await applyMetricsUpdateTx(tx, {
        uid,
        state: isPaid ? 'subscribed' : lapsedState,
        paid: isPaid || balanceUsd > 0,
        subscriberThrough: subscriberThroughDay(previousStatus, next.subscription, now),
        activity: false,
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
