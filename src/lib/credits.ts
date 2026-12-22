import { t } from '../i18n/index.ts'
import { addDoc, collection, serverTimestamp, type Firestore } from 'firebase/firestore'
import { db } from '../firebase'
import { CREDIT_EXPIRY_MONTHS, LOW_BALANCE_USD, MIN_TOP_UP_USD, type Credits } from './usage'

/**
 * Saldo prepago: packs que vencen a los 24 meses. No hay recarga automática:
 * el usuario compra cuando quiere y, si el saldo baja de `LOW_BALANCE_USD`, la
 * app le avisa. El saldo (`balanceUsd`) y el libro (`credits/{uid}/ledger`) los
 * escribe solo el servidor: un usuario no puede acreditarse plata; lo único que
 * puede hacer es pedir una recarga, que queda como solicitud pendiente para que
 * el proveedor de pagos la cobre y acredite. Ver docs/prepaid-usage-model.md §2.
 * El piso es $5: con el fee del MoR un pack de $1 deja 45 % neto.
 */
export const CREDIT_PACKS = [5, 20] as const

/** Unused credit is refundable inside this window; the pricing page states it. */
export const REFUND_WINDOW_DAYS = 14

/** Precio de las operaciones de agente por volumen. */
export const AGENT_OPS_PRICE_PER_100K = 0.5
/** Precio del GB/mes extra sobre los 100 MB gratis. */
export const EXTRA_STORAGE_PRICE_PER_GB_MONTH = 0.6

/** Fecha de vencimiento del saldo cargado hoy. */
export function creditExpiryDate(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + CREDIT_EXPIRY_MONTHS, 1))
}

export type TopUpStatus = 'pending' | 'paid' | 'cancelled'

export interface TopUpRequest {
  id: string
  amountUsd: number
  status: TopUpStatus
}

/** Pide una recarga; el proveedor la cobra y acredita el saldo después. */
export async function requestTopUp(
  uid: string,
  amountUsd: number,
  firestore: Firestore | null = db
): Promise<string> {
  if (!firestore) throw new Error(t('error.firestoreUnavailable'))
  if (!Number.isFinite(amountUsd) || amountUsd < MIN_TOP_UP_USD) {
    throw new Error(t('error.topUpMinimum', { amount: MIN_TOP_UP_USD }))
  }
  const ref = await addDoc(collection(firestore, 'credits', uid, 'topups'), {
    amountUsd,
    status: 'pending',
    requestedAt: serverTimestamp(),
  })
  return ref.id
}

/** ¿El saldo no alcanza para el costo estimado del mes? */
export function needsTopUp(credits: Credits | null, estimatedCostUsd: number): boolean {
  if (!credits) return false
  return credits.balanceUsd < Math.max(0, estimatedCostUsd)
}

/** ¿El saldo está por debajo del monto que dispara el aviso? */
export function isLowBalance(credits: Credits | null): boolean {
  return credits !== null && credits.balanceUsd < LOW_BALANCE_USD
}
