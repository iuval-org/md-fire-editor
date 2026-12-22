import { doc, onSnapshot } from 'firebase/firestore'
import { db } from '../firebase'
import { localeTag } from '../i18n/index.ts'

/**
 * Suscripción individual ($5/mes) — D15 de `docs/prepaid-usage-model.md`.
 *
 * Cubre **uso humano**: escritura sin tope diario, presencia/tiempo real,
 * colaboración y sync de escritorio, sin recargar saldo. Los agentes siguen en
 * prepago por operación real. El entitlement lo escribe el webhook del MoR en
 * `profiles/{uid}.subscription`; el cliente solo lo lee (las rules prohíben
 * escribir ese campo).
 *
 * Estados: `active`, `grace` (pago fallido, todavía con acceso), `cancelled`
 * (sigue hasta `currentPeriodEnd`) y `expired`. Nunca hay "sin acceso": al
 * vencer se degrada a la cuota gratuita y no se borra nada (D9/D10).
 */
export const SUBSCRIPTION_PRICE_USD = 5
/** Un solo plan, mensual y cancelable. */
export const SUBSCRIPTION_PERIOD = 'month'

export type SubscriptionStatus = 'active' | 'grace' | 'cancelled' | 'expired'
export type SubscriptionState = SubscriptionStatus | 'none'

export interface Subscription {
  status: SubscriptionStatus
  /** ISO. El período lo manda el proveedor: nunca se calcula sumando un mes. */
  currentPeriodEnd: string | null
  provider?: string
  cancelAtPeriodEnd?: boolean
  updatedAt?: string
}

const STATUSES: readonly string[] = ['active', 'grace', 'cancelled', 'expired']
const ACCESS_STATUSES: readonly string[] = ['active', 'grace', 'cancelled']

function toSubscription(data: unknown): Subscription | null {
  if (!data || typeof data !== 'object') return null
  const value = data as Record<string, unknown>
  if (typeof value.status !== 'string' || !STATUSES.includes(value.status)) return null
  return {
    status: value.status as SubscriptionStatus,
    currentPeriodEnd:
      typeof value.currentPeriodEnd === 'string' ? value.currentPeriodEnd : null,
    provider: typeof value.provider === 'string' ? value.provider : undefined,
    cancelAtPeriodEnd: Boolean(value.cancelAtPeriodEnd),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : undefined,
  }
}

export function subscriptionEnd(subscription: Subscription | null): Date | null {
  const raw = subscription?.currentPeriodEnd
  if (typeof raw !== 'string' || !raw) return null
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? null : new Date(parsed)
}

/** ¿Hay acceso hoy? `expired` no da acceso ni con una fecha futura. */
export function subscriptionActiveAt(
  subscription: Subscription | null,
  now = new Date()
): boolean {
  if (!subscription || !ACCESS_STATUSES.includes(subscription.status)) return false
  const end = subscriptionEnd(subscription)
  return end !== null && now.getTime() < end.getTime()
}

/**
 * Estado efectivo: el declarado mientras el período siga abierto y `expired`
 * cuando la fecha ya pasó. Un webhook perdido no puede dejar la cuenta "activa"
 * para siempre, y un token sin refrescar tampoco.
 */
export function subscriptionState(
  subscription: Subscription | null,
  now = new Date()
): SubscriptionState {
  if (!subscription) return 'none'
  if (subscription.status === 'expired') return 'expired'
  const end = subscriptionEnd(subscription)
  if (!end || now.getTime() >= end.getTime()) return 'expired'
  return ACCESS_STATUSES.includes(subscription.status) ? subscription.status : 'expired'
}

/** "23 Dec 2026": la fecha que el corte siempre nombra (D10). */
export function formatPeriodEnd(subscription: Subscription | null): string {
  const end = subscriptionEnd(subscription)
  if (!end) return ''
  return end.toLocaleDateString(localeTag(), { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * Vigila el entitlement. Es un solo documento, y el panel de uso lo abre a
 * demanda: no suma un listener al arranque de la app.
 */
export function subscribeSubscription(
  uid: string,
  onChange: (subscription: Subscription | null) => void
): () => void {
  if (!db) return () => undefined
  return onSnapshot(
    doc(db, 'profiles', uid),
    (snap) => onChange(toSubscription(snap.data()?.subscription)),
    () => onChange(null)
  )
}
