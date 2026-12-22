/**
 * El muro de la cuota prepago, como contrato entre el proxy y la UI.
 *
 * `docs/prepaid-usage-model.md` §4 defines three walls — the daily free quota,
 * an empty balance and the 100 MB storage stock — and requires that a cut names
 * the renewal instant or the exact amount, that the text in flight survives,
 * and that nothing is ever deleted for lack of payment. The transport has to
 * tell those apart from a broken note, so the rejection is its own class here,
 * with no Firebase in the module: it is imported by the UI and by the transport
 * classifier, and neither should pay for the other's dependencies.
 */

export type QuotaState = 'free-exhausted' | 'pay-exhausted' | 'storage-over' | 'email-unverified'

const QUOTA_STATES: readonly string[] = [
  'free-exhausted',
  'pay-exhausted',
  'storage-over',
  // The free quota needs a verified email (§6). The proxy answers `403`, not
  // `402`, but it is the same kind of refusal: the account, not the note.
  'email-unverified',
]

export function isQuotaState(value: unknown): value is QuotaState {
  return typeof value === 'string' && QUOTA_STATES.includes(value)
}

/**
 * Un fallo del proxy que trae su status HTTP. El status es lo que decide si
 * reintentar: sin él, el cliente solo veía el texto y reintentaba para siempre
 * un `403` o un `400`.
 *
 * Vive acá, con el muro, por la misma razón: el transporte y la UI clasifican
 * un fallo sin cargar Firebase ni i18n.
 */
export class ProxyError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ProxyError'
    this.status = status
  }
}

/** Rechazo de negocio del proxy: no es un fallo de red, es un tope. */
export class ProxyRejection extends ProxyError {
  readonly code = 'quota'
  readonly state: QuotaState
  /**
   * ISO instant the wall lifts by itself (the daily quota's renewal, carried on
   * the 402). `null` for the walls that only a person can lift: a top-up, an
   * export or an email verification.
   */
  readonly renewsAt: string | null

  constructor(message: string, state: QuotaState, renewsAt: string | null = null) {
    // El status del muro (`402`, o `403` sin email verificado) es lo que hace que
    // `isRetryable` no reintente la misma escritura en cada throttle.
    super(message, state === 'email-unverified' ? 403 : 402)
    this.name = 'ProxyRejection'
    this.state = state
    this.renewsAt = renewsAt
  }
}

/**
 * `instanceof` first; the shape check covers a rejection that crossed a bundle
 * boundary, where two copies of this module make the constructor identity
 * differ while the wall is the same one.
 */
export function isProxyRejection(err: unknown): err is ProxyRejection {
  if (err instanceof ProxyRejection) return true
  if (!(err instanceof Error) || err.name !== 'ProxyRejection') return false
  return isQuotaState((err as { state?: unknown }).state)
}

export interface WeighedNote {
  id: string
  title: string
  bytes: number
}

/**
 * The note the storage wall has to name — the heaviest one — so the message
 * points at something countable instead of asking the person to guess. It only
 * names it: the wall offers an export, never a deletion (§4, invariant 2).
 */
export function heaviestNote(
  notes: Iterable<{ id: string; title: string; markdownBytes?: number }>
): WeighedNote | null {
  let heaviest: WeighedNote | null = null
  for (const note of notes) {
    const bytes = Math.max(0, Math.round(Number(note.markdownBytes) || 0))
    if (bytes === 0) continue
    if (!heaviest || bytes > heaviest.bytes) {
      heaviest = { id: note.id, title: note.title, bytes }
    }
  }
  return heaviest
}
