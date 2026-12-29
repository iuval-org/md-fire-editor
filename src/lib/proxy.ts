import { auth, getAppCheckToken } from '../firebase'
import { t } from '../i18n/index.ts'
import type { PlanRenderState } from './analytics'
import { ProxyError, ProxyRejection, isQuotaState, type QuotaState } from './quotaWall'
import { wallMessage } from './quotaCopy'

// The refusal classes live in `quotaWall.ts` (no Firebase, no i18n) so the
// transport classifier and the UI can recognize a wall, or carry its status into
// the retry policy, without loading this module. Re-exported here because the
// proxy is where a caller meets them.
export {
  ProxyError,
  ProxyRejection,
  isProxyRejection,
  isQuotaState,
  type QuotaState,
} from './quotaWall'

/**
 * Cliente del proxy prepago (Cloud Run). Es el único escritor de datos de
 * usuario cuando está configurado: el proxy resuelve ACL, cuota y saldo, y
 * debita en la misma transacción. Sin `VITE_PROXY_URL` la app sigue escribiendo
 * directo a Firestore (modo desarrollo y transición de E2).
 *
 * Ver docs/prepaid-usage-model.md §3.4-§3.6.
 */
const base = ((import.meta.env.VITE_PROXY_URL as string | undefined) ?? '').replace(/\/+$/, '')

export const proxyEnabled = base !== ''

export type AccountState = 'free' | 'paid' | 'low' | 'subscribed' | QuotaState | 'admin'
export type CollabMode = 'free' | 'live'

export interface Allowance {
  day: string
  opsUsed: number
  quota: number
  remaining: number
  renewsAt: string
}

export interface Receipt {
  id: string
  kind: 'block' | 'body' | 'compact'
  idempotent: boolean
  chargeUsd: number
  balanceUsd: number
  /** D1: `free` (liviano: sin presencia, flush lento, sin compactación del cliente) o `live`. */
  mode?: CollabMode
  state: AccountState
  /** D15: la operación la cubrió el plan mensual, no la cuota ni el saldo. */
  subscribed?: boolean
  allowance: Allowance
  /** Equipo al que se atribuyó el gasto, si el pagador es su dueño (D14). */
  teamId?: string
}

export interface SubscriptionInfo {
  status: 'active' | 'grace' | 'cancelled' | 'expired'
  active: boolean
  currentPeriodEnd: string | null
  provider: string
  cancelAtPeriodEnd: boolean
  priceUsd: number
}

export interface Account {
  day: string
  opsUsed: number
  quota: number
  remaining: number
  renewsAt: string
  storageBytes: number
  storageLimit: number
  balanceUsd: number
  admin: boolean
  /** D15: plan mensual activo (uso humano sin tope diario). */
  subscribed?: boolean
  subscription?: SubscriptionInfo | null
  /** D1: `free` (liviano: sin presencia, flush lento, sin compactación del cliente) o `live`. */
  mode?: CollabMode
  state: AccountState
  /** Equipo del que esta cuenta es dueña y pagadora, si tiene plan (D14). */
  teamId?: string | null
  /** Eventos SSE realtime entregados hoy por el proxy (D19). */
  syncEvents?: number
}

/**
 * The message a rejected write carries. `wallMessage` is the single source of
 * truth for the three §4 walls, shared with the usage panel; a state that is
 * not a wall keeps the quota sentence as its fallback.
 */
export function rejectionMessage(state: AccountState): string {
  return wallMessage(isQuotaState(state) ? state : 'free-exhausted')
}

/** Idempotencia: el mismo opId no se cobra dos veces. */
export function newOpId(): string {
  return crypto.randomUUID().replace(/-/g, '')
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const user = auth?.currentUser
  if (!user) throw new Error(t('error.firebaseNotConfigured'))
  const token = await user.getIdToken()
  const appCheckToken = await getAppCheckToken()
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      // Sin esta marca + token de App Check válido el proxy cobra la escritura
      // como automatización: pool de agente y sin el plan (docs/proxy.md §2).
      'X-FireMD-Client': 'web',
      ...(appCheckToken ? { 'X-Firebase-AppCheck': appCheckToken } : {}),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      state?: unknown
      error?: string
      renewsAt?: string
      allowance?: { renewsAt?: string }
    }
    // The free quota's email gate is a `403` about the account, not the note's
    // ACL. It has no renewal instant: only verifying (or credit) lifts it.
    const unverified = body.state === 'email-unverified' || body.error === 'email-not-verified'
    if (unverified && (response.status === 402 || response.status === 403)) {
      throw new ProxyRejection(rejectionMessage('email-unverified'), 'email-unverified')
    }
    if (response.status === 402) {
      const state = isQuotaState(body.state) ? body.state : 'free-exhausted'
      // The daily quota's renewal travels on the rejection's allowance; the
      // shell names that instant instead of a vague "later" (§4 invariant 3).
      const renewsAt = body.renewsAt ?? body.allowance?.renewsAt ?? null
      throw new ProxyRejection(rejectionMessage(state), state, renewsAt)
    }
    // Cualquier otro `403` es el ACL de la nota (docs/proxy.md §2), no un fallo de red: el
    // mensaje tiene que decirlo, no mostrar `forbidden`.
    if (response.status === 403) throw new ProxyError(t('error.noPermissionEdit'), 403)
    throw new ProxyError(body.error ?? `proxy ${response.status}`, response.status)
  }
  return (await response.json()) as T
}

/**
 * El `opId` lo genera quien reintenta, no esta función: un reintento del mismo
 * payload tiene que mandar el mismo id para que el proxy lo reconozca como la
 * misma operación y no lo cobre dos veces (docs/proxy.md §3, punto 3).
 */
export function postBlock(
  noteId: string,
  block: { v: number; jid: number; hash: string; bytes: number; data: string; clientId: number },
  opId: string
): Promise<Receipt> {
  return call<Receipt>(`/v1/notes/${encodeURIComponent(noteId)}/blocks`, {
    method: 'POST',
    body: JSON.stringify({ opId, block }),
  })
}

export function postBody(
  noteId: string,
  body: {
    markdown: string
    title?: string
    tags?: string[]
    encryptedMeta?: string
    version?: number
    maxChars?: number
  },
  opId: string
): Promise<Receipt> {
  return call<Receipt>(`/v1/notes/${encodeURIComponent(noteId)}/body`, {
    method: 'POST',
    body: JSON.stringify({ opId, body }),
  })
}

export interface Manifest {
  epoch: number
  snapshot: string
  stateVector: string
  jid: number
  bytes: number
  clientId: number
}

/**
 * Compactación server-side: manda el snapshot ya aplicado y los ids que quedaron
 * plegados en él. El proxy escribe el manifest y borra esos bloques, cobrando
 * los borrados. Un bloque escrito mientras tanto no está en la lista, así que
 * no se pierde.
 */
export function postCompact(
  noteId: string,
  compaction: { blockIds: string[]; manifest: Manifest },
  opId: string
): Promise<Receipt> {
  return call<Receipt>(`/v1/notes/${encodeURIComponent(noteId)}/compact`, {
    method: 'POST',
    body: JSON.stringify({ opId, compact: compaction }),
  })
}

/**
 * Analítica que agrega el servidor (`GET /v1/admin/metrics`). Un `track()` va a
 * `analytics/{uid}/events`, que el agregado no lee: este es el camino que suma.
 */
export function postPlanState(state: PlanRenderState): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>('/v1/metrics/event', {
    method: 'POST',
    headers: { 'X-Firemd-Source': 'web' },
    body: JSON.stringify({ name: 'plan_state_rendered', props: { state } }),
  })
}

export function fetchAccount(): Promise<Account> {
  return call<Account>('/v1/account')
}

export interface DirectoryLookupEntry {
  uid: string
  name: string
}

/** Resolve an exact email to `{ uid, name }` through the rate-limited proxy. */
export async function lookupDirectoryByEmail(
  email: string
): Promise<DirectoryLookupEntry | null> {
  const res = await call<{ entry: DirectoryLookupEntry | null }>('/v1/directory/lookup', {
    method: 'POST',
    body: JSON.stringify({ email }),
  })
  return res.entry ?? null
}

/** Lo que devuelve un borrado: cuántos bytes volvieron al stock. */
export interface DeleteReceipt {
  id: string
  kind: 'delete'
  /** `true` cuando la nota ya no estaba (reintento): no se descontó nada. */
  idempotent: boolean
  deleted: boolean
  freedBytes: number
}

/**
 * Borrar la nota por el proxy. Es el único que sabe cuánto pesaba el body, así
 * que es el único que puede devolver el stock a `allowance/{uid}.storageBytes`:
 * un `deleteDoc` directo dejaba la cuenta cobrando bytes que ya no existen.
 */
export function deleteRemoteNote(noteId: string): Promise<DeleteReceipt> {
  return call<DeleteReceipt>(`/v1/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' })
}

/**
 * The automatic purge: same delete, but the server refuses it (409 `not-expired`)
 * unless the note has been in Trash for 30 days by its own clock.
 */
export function purgeRemoteNote(noteId: string): Promise<DeleteReceipt> {
  return call<DeleteReceipt>(`/v1/notes/${encodeURIComponent(noteId)}?onlyExpired=1`, {
    method: 'DELETE',
  })
}

/** Sesión de checkout del MoR para cargar saldo (E6). */
/** Portal de Polar: ahí el usuario guarda la tarjeta, ve comprobantes y cancela el plan. */
export function startPortal(): Promise<{ url: string; id: string }> {
  return call<{ url: string; id: string }>('/v1/billing/portal', {
    method: 'POST',
    body: JSON.stringify({ returnUrl: `${location.origin}/?portal=ok` }),
  })
}

/**
 * Checkout de la suscripción de $5/mes (D15). El entitlement lo escribe el
 * webhook del MoR: al volver, la app refresca el token para que el proxy vea el
 * claim sin esperar la hora que tarda Firebase en rotarlo.
 */
export function startSubscription(): Promise<{ url: string; id: string }> {
  return call<{ url: string; id: string }>('/v1/billing/subscribe', {
    method: 'POST',
    body: JSON.stringify({ successUrl: `${location.origin}/?sub=ok` }),
  })
}

/** Sesión de checkout del MoR para cargar saldo: cualquier monto del rango (E6). */
export function startCheckout(amountUsd: number): Promise<{ url: string; amountUsd: number }> {
  return call<{ url: string; amountUsd: number }>('/v1/billing/checkout', {
    method: 'POST',
    body: JSON.stringify({ amountUsd, successUrl: `${location.origin}/?topup=ok` }),
  })
}

/**
 * Suscripción del plan Equipo ($12/mes hasta 5 personas, D14). El proxy marca
 * al dueño como pagador y abre el checkout recurrente del MoR.
 */
export function startTeamCheckout(
  teamId: string
): Promise<{ url: string; teamId: string; priceUsd: number; maxSeats: number }> {
  return call<{ url: string; teamId: string; priceUsd: number; maxSeats: number }>(
    '/v1/team/checkout',
    {
      method: 'POST',
      body: JSON.stringify({ teamId, successUrl: `${location.origin}/?team=ok` }),
    }
  )
}
