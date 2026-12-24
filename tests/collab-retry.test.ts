// El transporte contra el proxy: qué se reintenta, cuánto se espera y con qué
// `opId`. Es el criterio de aceptación del ticket #12: un `402`/`403` deja de
// martillar el endpoint, un fallo de red vuelve con backoff y el reintento manda
// el mismo `opId` (si no, el proxy cobra dos veces una escritura que sí entró).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { Firestore } from 'firebase/firestore'
import type { FirestoreYjsProvider as Provider } from '../src/lib/collab/provider'

// `proxyEnabled` se decide al importar el módulo, así que la URL tiene que
// existir antes de que se evalúe `src/lib/proxy.ts`. `vi.hoisted` corre antes.
vi.hoisted(() => {
  vi.stubEnv('VITE_PROXY_URL', 'https://proxy.test')
})

// El proxy firma con el token del usuario; el resto de Firebase no participa.
vi.mock('../src/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'token' } },
  db: null,
  getAppCheckToken: async () => 'appcheck-token',
}))

// El provider se suscribe a Firestore en `connect()`. Acá el transporte bajo
// prueba es el proxy, así que los listeners son inertes.
vi.mock('firebase/firestore', () => ({
  addDoc: vi.fn(),
  collection: () => ({}),
  deleteDoc: vi.fn(async () => undefined),
  doc: () => ({}),
  getDoc: vi.fn(async () => ({ data: () => undefined })),
  onSnapshot: () => () => {},
  query: (ref: unknown) => ref,
  serverTimestamp: () => 'ts',
  setDoc: vi.fn(async () => undefined),
  writeBatch: vi.fn(),
}))

// `sha256Hex` usa `crypto.subtle`, que resuelve en tiempo real y no en el reloj
// falso: con el hash real, a veces el `fetch` caía en el `advance` siguiente y
// los conteos dependían de la carga de la máquina. Acá el hash es una
// microtarea, así que `advanceTimersByTimeAsync` lo deja terminado.
vi.mock('../src/lib/collab/encoding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/collab/encoding')>()),
  sha256Hex: async () => 'hash',
}))

import { FirestoreYjsProvider, FLUSH_MS, type ProviderStatus } from '../src/lib/collab/provider'
import { t } from '../src/i18n/index.ts'
import { ProxyError, ProxyRejection } from '../src/lib/proxy'
import { backoffDelay, isRetryable, msUntilUtcMidnight } from '../src/lib/collab/retry'

const fetchMock = vi.fn()
const live: Provider[] = []

/**
 * Deja correr el trabajo asíncrono real (`sha256Hex` usa `crypto.subtle`, que
 * no es una microtarea) antes de mirar los contadores. Sin esto el `fetch` de
 * un test aparece en el siguiente.
 */
async function tick() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Avanza el reloj falso y deja que la cadena de `flush()` termine. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
  await tick()
}

function receipt(id: string) {
  return {
    ok: true,
    json: async () => ({
      id,
      kind: 'block',
      idempotent: false,
      chargeUsd: 0,
      balanceUsd: 0,
      state: 'free',
      allowance: { day: '2026-11-23', opsUsed: 1, quota: 700, remaining: 699, renewsAt: '' },
    }),
  }
}

const quotaRejection = () => ({
  ok: false,
  status: 402,
  json: async () => ({ state: 'free-exhausted', error: 'no-funds' }),
})

const forbidden = () => ({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) })

function makeProvider() {
  const doc = new Y.Doc()
  // El proxy es el único escritor en este modo: el `Firestore` real no se toca.
  const provider = new FirestoreYjsProvider('n1', doc, {} as Firestore, () => null, undefined, 'live')
  live.push(provider)
  const statuses: ProviderStatus[] = []
  provider.onStatus((status) => statuses.push(status))
  provider.connect()
  return {
    provider,
    doc,
    last: () => statuses[statuses.length - 1],
    type: (text: string) => doc.getText('content').insert(0, text),
  }
}

/** The `opId` and `jid` of every request the proxy received. */
function sent() {
  return fetchMock.mock.calls.map((call) => {
    const body = JSON.parse((call as unknown as [string, { body: string }])[1].body) as {
      opId: string
      block: { jid: number }
    }
    return { opId: body.opId, jid: body.block.jid }
  })
}

beforeEach(() => {
  // Solo lo que el provider agenda: `setImmediate` queda real para poder
  // esperar el hash y el `fetch`.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-11-23T10:00:00.000Z'))
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  // Jitter fijo en el techo de cada ventana (1 s, 2 s, 4 s…): los bordes del
  // backoff quedan exactos en vez de depender de `Math.random`.
  vi.spyOn(Math, 'random').mockReturnValue(1)
})

afterEach(() => {
  live.splice(0).forEach((provider) => provider.destroy())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a rejection that a retry cannot fix', () => {
  // The proxy's answer to an unverified account without credit (#20): a `403`
  // that is about the account, so it must not read as a missing permission.
  it.each([403, 402])('maps email-unverified on a %i to its own wall and waits', async (status) => {
    fetchMock.mockResolvedValue({
      ok: false,
      status,
      json: async () => ({
        error: 'email-not-verified',
        state: 'email-unverified',
        allowance: { renewsAt: '2026-11-24T00:00:00.000Z' },
      }),
    })
    const { provider, last, type } = makeProvider()
    await tick()
    type('hola')
    await advance(FLUSH_MS)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(last().quotaState).toBe('email-unverified')
    expect(last().error).toBe(t('error.emailUnverified'))
    expect(last().renewsAt).toBeNull()
    expect(last().pendingWrites).toBeGreaterThan(0)

    // No rollover timer: the next UTC day does not verify anybody's email.
    await advance(24 * 60 * 60 * 1000)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValue(receipt('op'))
    provider.retry()
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(last().quotaState).toBeUndefined()
  })

  it('stops after the first 402 instead of hammering the proxy', async () => {
    fetchMock.mockResolvedValue(quotaRejection())
    const { type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Antes: ~14 requests en 5 s (una cada 350 ms).
    await advance(5_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    expect(last().error).toBe(t('error.quotaExhausted'))
    // El texto sigue en la cola: pausar no es perder.
    expect(last().pendingWrites).toBe(1)
  })

  it('stops after the first 403 and says it is a permission problem', async () => {
    fetchMock.mockResolvedValue(forbidden())
    const { type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await advance(5_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(last().error).toBe(t('error.noPermissionEdit'))
  })

  it('resumes when the quota renews at 00:00 UTC', async () => {
    fetchMock.mockResolvedValueOnce(quotaRejection()).mockResolvedValue(receipt('op-1'))
    const { type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 10:00 UTC → 14 h hasta la renovación.
    await advance(14 * 60 * 60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(last().error).toBeNull()
  })

  it('resumes on an explicit retry, with the same opId', async () => {
    fetchMock.mockResolvedValueOnce(forbidden()).mockResolvedValue(receipt('op-1'))
    const { provider, type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    provider.retry()
    await advance(0)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(last().error).toBeNull()
    expect(sent()[1].opId).toBe(sent()[0].opId)
  })

  it('keeps the 402 message when a write that was already in flight succeeds', async () => {
    // `MAX_INFLIGHT` es 2: mientras una escritura espera respuesta, una edición
    // arma su propio flush. Si esa segunda escritura choca con la cuota, la
    // primera —que ya estaba en vuelo— puede confirmarse después. Su éxito no
    // puede borrar el motivo por el que la cola quedó pausada, o la barra dice
    // "Guardando…" para siempre sin explicar nada.
    const pending: ((value: unknown) => void)[] = []
    fetchMock.mockImplementation(() => new Promise((resolve) => pending.push(resolve)))
    const { type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    type('mundo')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    pending[1](quotaRejection())
    await tick()
    expect(last().error).toBe(t('error.quotaExhausted'))

    // La escritura en vuelo se confirma después de la pausa.
    pending[0](receipt('op-1'))
    await tick()

    expect(last().error).toBe(t('error.quotaExhausted'))
    expect(last().pendingWrites).toBeGreaterThan(0)
  })
})

describe('a transient failure', () => {
  it('backs off exponentially and reuses the exact same opId and jid', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(receipt('op-1'))
    const { type } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Primer reintento a 1 s, no a los 350 ms de antes.
    await advance(999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Segundo: la ventana se duplica a 2 s.
    await advance(1_999)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    const calls = sent()
    expect(new Set(calls.map((c) => c.opId)).size).toBe(1)
    expect(new Set(calls.map((c) => c.jid)).size).toBe(1)
  })

  it('resets the backoff after a success', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(receipt('op-1'))
    const { type } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    await advance(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // La edición siguiente vuelve al throttle normal, no a la ventana de 2 s.
    type('mundo')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retries immediately when the browser comes back online', async () => {
    const listeners = new Map<string, () => void>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    })
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(receipt('op-1'))
    const { type } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    listeners.get('online')?.()
    await advance(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps a 5xx retrying with backoff instead of stopping', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) })
      .mockResolvedValue(receipt('op-1'))
    const { type, last } = makeProvider()

    type('hola')
    await advance(FLUSH_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await advance(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(last().error).toBeNull()
  })
})

describe('the retry policy', () => {
  it('does not retry answers that asking again cannot change', () => {
    expect(isRetryable(new ProxyRejection('quota', 'free-exhausted'))).toBe(false)
    expect(isRetryable(new ProxyError('forbidden', 403))).toBe(false)
    expect(isRetryable(new ProxyError('bad', 400))).toBe(false)
    expect(isRetryable({ code: 'permission-denied' })).toBe(false)
  })

  it('retries the network, a 5xx, a timeout and a rate limit', () => {
    expect(isRetryable(new TypeError('Failed to fetch'))).toBe(true)
    expect(isRetryable(new ProxyError('down', 503))).toBe(true)
    expect(isRetryable(new ProxyError('slow', 408))).toBe(true)
    expect(isRetryable(new ProxyError('busy', 429))).toBe(true)
    expect(isRetryable({ code: 'unavailable' })).toBe(true)
  })

  it('doubles from 1 s and caps at 30 s, with jitter only below the ceiling', () => {
    const top = () => 1
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n, top))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ])
    expect(backoffDelay(1, () => 0)).toBe(750)
  })

  it('waits until the next 00:00 UTC for the quota', () => {
    expect(msUntilUtcMidnight(Date.parse('2026-11-23T23:00:00.000Z'))).toBe(60 * 60_000)
  })
})
