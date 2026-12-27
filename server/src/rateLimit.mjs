// In-memory fixed-window rate limiters for the FireMD proxy.
//
// Zero Firestore reads/writes: the goal is to cut bursts and Polar API abuse
// per Cloud Run instance without putting a database round trip in front of
// every request. Mirrors `createSubscriptionLimiter` in `subscription.mjs`.

export const DEFAULT_RATE_LIMITS = {
  /** Billing endpoints trigger Polar API calls: keep burst tight. */
  billing: {
    perUid: { limit: 10, windowMs: 60_000 },
    perIp: { limit: 30, windowMs: 60_000 },
  },
  /** Hot-path note mutations: generous above SUBSCRIBED_OPS_PER_MINUTE (600). */
  notes: {
    perUid: { limit: 1200, windowMs: 60_000 },
    perIp: { limit: 2400, windowMs: 60_000 },
  },
  /** Account summary reads. */
  account: {
    perUid: { limit: 120, windowMs: 60_000 },
    perIp: { limit: 300, windowMs: 60_000 },
  },
  /** Collaborator email lookups: tight limit to prevent account enumeration. */
  directory: {
    perUid: { limit: 10, windowMs: 60_000 },
    perIp: { limit: 30, windowMs: 60_000 },
  },
}

/**
 * Extracts the client IP for per-IP rate limiting. On Cloud Run the load
 * balancer appends the real client IP to `X-Forwarded-For`, so reading the
 * last non-empty entry prevents spoofing via a client-supplied leftmost value.
 */
export function clientIp(req) {
  const header = req?.headers?.['x-forwarded-for']
  if (typeof header === 'string' && header.trim()) {
    const parts = header.split(',').map((part) => part.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  const remote = req?.socket?.remoteAddress
  return typeof remote === 'string' && remote ? remote : 'unknown'
}

export function createRateLimiter({ limit, windowMs = 60_000, now = Date.now } = {}) {
  const windows = new Map()
  return {
    limit,
    windowMs,
    check(key) {
      if (typeof key !== 'string' || !key) {
        return { allowed: true, remaining: limit, retryAfterSec: 0 }
      }
      const at = now()
      const entry = windows.get(key)
      if (!entry || at - entry.start >= windowMs) {
        windows.set(key, { start: at, count: 1 })
        return { allowed: true, remaining: Math.max(0, limit - 1), retryAfterSec: 0 }
      }
      if (entry.count >= limit) {
        const retryAfterMs = Math.max(1, entry.start + windowMs - at)
        return { allowed: false, remaining: 0, retryAfterSec: Math.ceil(retryAfterMs / 1000) }
      }
      entry.count += 1
      return { allowed: true, remaining: Math.max(0, limit - entry.count), retryAfterSec: 0 }
    },
    prune() {
      const at = now()
      for (const [key, entry] of windows) {
        if (at - entry.start >= windowMs) windows.delete(key)
      }
    },
  }
}

export function createProxyRateLimiters({ now = Date.now, config = DEFAULT_RATE_LIMITS } = {}) {
  const buckets = {}
  for (const [name, spec] of Object.entries(config)) {
    buckets[name] = {
      perUid: createRateLimiter({ ...spec.perUid, now }),
      perIp: createRateLimiter({ ...spec.perIp, now }),
    }
  }
  return {
    check(bucketName, { uid, ip } = {}) {
      const bucket = buckets[bucketName]
      if (!bucket) return { allowed: true, retryAfterSec: 0 }
      const byIp = bucket.perIp.check(ip)
      if (!byIp.allowed) return { allowed: false, scope: 'ip', retryAfterSec: byIp.retryAfterSec }
      const byUid = bucket.perUid.check(uid)
      if (!byUid.allowed) return { allowed: false, scope: 'uid', retryAfterSec: byUid.retryAfterSec }
      return { allowed: true, retryAfterSec: 0 }
    },
    prune() {
      for (const bucket of Object.values(buckets)) {
        bucket.perUid.prune()
        bucket.perIp.prune()
      }
    },
  }
}
