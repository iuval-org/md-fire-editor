// Canal SSE de sincronización realtime para escritorio (D4 fase 2 / D19).
//
// Cada `event: note` entregado se debita a `PRICES.read` ($0,30 / 100k) del
// saldo del dueño, con o sin plan (D1 + D4 + D16). No toca `humanOps` ni la
// cuota gratis. Los heartbeats, `retry` y reconexiones cuentan 0.
//
// Para evitar una escritura por evento, el medidor acumula en memoria por
// conexión y vuelca en lote en una sola transacción: al llegar a
// `flushEvery` eventos, cada `flushIntervalMs`, o al cerrar la conexión.

import { PRICES, dayKey, docPath, renewalAt, roundUsd, spendableUsd } from './core.mjs'

export const SYNC_HEARTBEAT_MS = 20_000
export const SYNC_FLUSH_INTERVAL_MS = 5 * 60_000
export const SYNC_FLUSH_EVERY = 100
export const SYNC_RETRY_MS = 3_000

function toIso(value) {
  if (!value) return null
  if (typeof value?.toDate === 'function') return value.toDate().toISOString()
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

/** Proyección mínima del evento `note` enviado por SSE. */
export function serializeNoteEvent(note) {
  return {
    id: String(note?.id ?? ''),
    title: String(note?.title ?? ''),
    version: Number(note?.version ?? 0),
    updatedAt: toIso(note?.updatedAt),
  }
}

/**
 * Comprueba si la cuenta tiene saldo gastable para abrir el canal realtime.
 * Con saldo 0 o vencido (D3), el servidor responde 402 y el escritorio vuelve
 * al polling de 15 s (gratis por D9).
 */
export async function checkSyncBalance(store, uid, now = new Date()) {
  const credits = await store.readDoc(docPath.credits(uid))
  const balanceUsd = roundUsd(spendableUsd(credits, now))
  const totalToppedUpUsd = Number(credits?.totalToppedUpUsd ?? 0)
  const state = balanceUsd > 0 ? 'paid' : totalToppedUpUsd > 0 ? 'pay-exhausted' : 'free-exhausted'
  return { allowed: balanceUsd > 0, balanceUsd, totalToppedUpUsd, state }
}

/**
 * Vuelca en una sola transacción un lote de eventos SSE entregados:
 *  - debita `min(saldo disponible, count * PRICES.read)` de `credits/{uid}`
 *  - escribe una entrada en `credits/{uid}/ledger/{id}`
 *  - suma `syncEvents` en `usage/{uid}/days/{YYYY-MM-DD}` para transparencia
 */
export async function flushSyncEvents(store, { uid, count, now = new Date() }) {
  const events = Math.max(0, Math.floor(Number(count) || 0))
  if (events === 0) return { ok: true, events: 0, chargeUsd: 0, balanceUsd: null, exhausted: false }

  const costUsd = roundUsd(events * PRICES.read)
  const day = dayKey(now)

  return store.runTransaction(async (tx) => {
    const credits = (await tx.get(docPath.credits(uid))) ?? {}
    const available = roundUsd(spendableUsd(credits, now))
    const chargeUsd = roundUsd(Math.min(available, costUsd))
    const balanceUsd = roundUsd(available - chargeUsd)

    if (chargeUsd > 0) {
      tx.set(docPath.credits(uid), { balanceUsd, updatedAt: now }, { merge: true })
      tx.set(docPath.ledger(uid, tx.newId()), {
        kind: 'charge',
        reason: 'sync-events',
        events,
        chargeUsd,
        balanceUsd,
        at: now,
      })
    }

    tx.increment(docPath.usageDay(uid, day), { syncEvents: events }, { updatedAt: now })

    return {
      ok: true,
      events,
      chargeUsd,
      balanceUsd,
      exhausted: balanceUsd <= 0,
    }
  })
}

/**
 * Atiende `GET /v1/sync/events` (SSE). El watcher se inyecta igual que
 * `checkout`, así los tests corren sin emulador.
 */
export async function handleSyncEvents({
  req,
  res,
  identity,
  store,
  watchNotes,
  now = () => new Date(),
  cors = false,
  corsHeaders = {},
  sendJson,
  heartbeatMs = SYNC_HEARTBEAT_MS,
  flushIntervalMs = SYNC_FLUSH_INTERVAL_MS,
  flushEvery = SYNC_FLUSH_EVERY,
  retryMs = SYNC_RETRY_MS,
  logger = console,
}) {
  if (typeof watchNotes !== 'function') {
    sendJson(res, 503, { error: 'sync-events-not-configured' }, cors)
    return
  }

  const at = now()
  const balance = await checkSyncBalance(store, identity.uid, at)
  if (!balance.allowed) {
    sendJson(
      res,
      402,
      {
        ok: false,
        error: 'no-funds',
        state: balance.state,
        balanceUsd: balance.balanceUsd,
        pricePerEventUsd: PRICES.read,
        allowance: { renewsAt: renewalAt(at).toISOString() },
      },
      cors
    )
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...(cors ? corsHeaders : {}),
  })
  res.write(`retry: ${retryMs}\n\n`)

  let closed = false
  let pendingEvents = 0
  let flushChain = Promise.resolve()
  let unsubscribe = null
  let heartbeatTimer = null
  let flushTimer = null

  function enqueueFlush() {
    if (pendingEvents <= 0) return flushChain
    const batch = pendingEvents
    pendingEvents = 0
    flushChain = flushChain
      .then(async () => {
        const result = await flushSyncEvents(store, { uid: identity.uid, count: batch, now: now() })
        if (result.exhausted && !closed) {
          closeStream()
        }
      })
      .catch((error) => {
        logger.error?.('sync events flush error', error)
      })
    return flushChain
  }

  function closeStream() {
    if (closed) return
    closed = true
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (flushTimer) clearInterval(flushTimer)
    heartbeatTimer = null
    flushTimer = null
    try {
      unsubscribe?.()
    } catch (error) {
      logger.error?.('sync events unsubscribe error', error)
    }
    unsubscribe = null
    void enqueueFlush()
    try {
      if (!res.writableEnded) res.end()
    } catch {
      // el socket ya se cerró
    }
  }

  heartbeatTimer = setInterval(() => {
    if (closed || res.writableEnded) return
    res.write(': ping\n\n')
  }, heartbeatMs)
  heartbeatTimer.unref?.()

  flushTimer = setInterval(() => {
    if (closed) return
    void enqueueFlush()
  }, flushIntervalMs)
  flushTimer.unref?.()

  req.on('close', closeStream)
  res.on('close', closeStream)

  try {
    unsubscribe = watchNotes(identity.uid, {
      onNote(note) {
        if (closed || res.writableEnded) return
        const payload = serializeNoteEvent(note)
        if (!payload.id) return
        res.write(`event: note\ndata: ${JSON.stringify(payload)}\n\n`)
        pendingEvents += 1
        if (pendingEvents >= flushEvery) {
          void enqueueFlush()
        }
      },
      onError(error) {
        logger.error?.('sync events watcher error', error)
        closeStream()
      },
    })
  } catch (error) {
    logger.error?.('sync events watch start error', error)
    closeStream()
  }
}
