/**
 * When a failed write is worth repeating, and how long to wait before it.
 *
 * The transport used to retry everything on the same 350 ms throttle, so a
 * daily quota (`402`), a revoked ACL (`403`) or a malformed payload (`400`) was
 * re-sent ~3 times per second forever: the server answered the same thing every
 * time and the user's battery paid for it. Only failures that can change on
 * their own — the network, a `5xx`, a rate limit — are retried.
 *
 * Pure on purpose: no Firebase, no timers, so the policy is unit-testable.
 */

/** First wait after a transient failure. */
export const BACKOFF_BASE_MS = 1_000
/** A retry never waits longer than this, however long the outage lasts. */
export const BACKOFF_MAX_MS = 30_000

/** Codes the Firestore SDK uses for failures that a retry cannot fix. */
const FATAL_CODES = /permission-denied|invalid-argument|not-found|failed-precondition|unauthenticated|already-exists/i

/**
 * `true` when repeating the same request could succeed later.
 *
 * - HTTP status from the proxy (`ProxyError.status`): `5xx`, `408` and `429` are
 *   transient; `400`/`402`/`403` are answers that will not change by asking
 *   again (quota, ACL, payload).
 * - Firestore string codes (direct mode): the same split.
 * - Neither: `fetch` threw before a response existed (DNS, socket, timeout), so
 *   the request may have committed — retry, with the same `opId`.
 */
export function isRetryable(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number') return status >= 500 || status === 408 || status === 429

  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code) return !FATAL_CODES.test(code)

  return true
}

/**
 * Exponential backoff with jitter: 1 s, 2 s, 4 s … capped at 30 s.
 *
 * The jitter sits in the last quarter of the window, so several tabs retrying
 * the same outage stop marching in lockstep without ever waiting longer than
 * the schedule says.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1))
  return Math.round(ceiling * (0.75 + random() * 0.25))
}

/**
 * The proxy's free quota renews at 00:00 UTC (docs/prepaid-usage-model.md §3.6),
 * so a `402` is the one rejection with a deadline: an open tab can resume by
 * itself instead of waiting for the user to touch something.
 */
export function msUntilUtcMidnight(now: number = Date.now()): number {
  const next = new Date(now)
  next.setUTCHours(24, 0, 0, 0)
  return Math.max(BACKOFF_BASE_MS, next.getTime() - now)
}
