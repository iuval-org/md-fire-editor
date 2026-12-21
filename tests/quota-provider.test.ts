// @vitest-environment jsdom
/**
 * What the transport does at a plan wall, and what lifts it.
 *
 * `docs/prepaid-usage-model.md` §4: the daily quota, an empty balance and the
 * storage stock are refusals about the account, not a broken note. The write
 * stays queued (and on disk), the status carries which wall it is and when the
 * daily one lifts, and a top-up sends the queue again without a keystroke.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { QuotaState } from '../src/lib/quotaWall'

/** The wall the proxy is currently enforcing, or `null` when it lets writes in. */
let wall: { state: QuotaState; renewsAt: string | null } | null = null
/** Blocks the proxy accepted, in order. */
const accepted: string[] = []

vi.mock('../src/firebase', () => ({ db: {}, auth: null }))

vi.mock('firebase/firestore', () => ({
  collection: (_fs: unknown, ...path: string[]) => ({ path: path.join('/') }),
  doc: (_fs: unknown, ...path: string[]) => ({ path: path.join('/') }),
  query: (ref: unknown) => ref,
  serverTimestamp: () => 'SERVER_TS',
  onSnapshot: (_ref: unknown, next: (snap: unknown) => void) => {
    queueMicrotask(() => next({ exists: () => false, data: () => undefined, docChanges: () => [] }))
    return () => undefined
  },
  getDoc: async () => ({ exists: () => false, data: () => undefined }),
  addDoc: async (ref: { path: string }) => ({ id: `${ref.path}/block` }),
  setDoc: async () => undefined,
  deleteDoc: async () => undefined,
  writeBatch: () => ({ delete: () => undefined, commit: async () => undefined }),
}))

// The proxy is the only writer in this mode, and the only source of a 402.
vi.mock('../src/lib/proxy', async () => {
  const { ProxyRejection } = await import('../src/lib/quotaWall')
  return {
    proxyEnabled: true,
    // El `opId` lo asigna quien reintenta (main, #40): el mock lo tiene que exponer.
    newOpId: () => 'op-test',
    postBlock: async () => {
      if (wall) {
        throw new ProxyRejection(`refused: ${wall.state}`, wall.state, wall.renewsAt)
      }
      accepted.push('block')
      return { id: `op-${accepted.length}` }
    },
    postCompact: async () => ({ id: 'manifest' }),
  }
})

const { FirestoreYjsProvider } = await import('../src/lib/collab/provider')
const { memoryPendingQueue } = await import('../src/lib/collab/pendingQueue')
const { syncText, syncTone } = await import('../src/lib/syncStatus')

const fakeFs = {} as never
const RENEWS = '2026-11-24T00:00:00.000Z'

async function waitFor(condition: () => boolean, timeout = 4000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function open() {
  const doc = new Y.Doc()
  const pending = memoryPendingQueue()
  const provider = new FirestoreYjsProvider('n1', doc, fakeFs, () => null, pending)
  const seen: ReturnType<typeof snapshotOf>[] = []
  provider.onStatus((current) => seen.push(snapshotOf(current)))
  provider.connect()
  return { doc, provider, pending, seen }
}

function snapshotOf(status: {
  quotaState?: QuotaState
  renewsAt?: string | null
  error: string | null
  pendingWrites: number
  offline?: boolean
  connected: boolean
  updateCount: number
}) {
  return {
    quotaState: status.quotaState,
    renewsAt: status.renewsAt ?? null,
    error: status.error,
    pendingWrites: status.pendingWrites,
  }
}

let live: ReturnType<typeof open> | null = null

beforeEach(() => {
  wall = null
  accepted.length = 0
})

afterEach(() => {
  live?.provider.destroy()
  live = null
})

describe('a write refused by a plan wall', () => {
  it('reports which wall it is and when it lifts, not a generic error', async () => {
    wall = { state: 'free-exhausted', renewsAt: RENEWS }
    live = open()
    live.doc.getText('content').insert(0, 'hola')

    await waitFor(() => live!.seen.some((status) => status.quotaState === 'free-exhausted'))
    const last = live.seen[live.seen.length - 1]
    expect(last.error).toBe('refused: free-exhausted')
    expect(last.renewsAt).toBe(RENEWS)
  })

  it('keeps the text queued instead of dropping it or calling it a permission error', async () => {
    wall = { state: 'pay-exhausted', renewsAt: null }
    live = open()
    live.doc.getText('content').insert(0, 'el texto sigue acá')

    await waitFor(() => live!.seen.some((status) => status.quotaState === 'pay-exhausted'))
    const last = live.seen[live.seen.length - 1]
    // The words are still in the document, the queue is not empty and nothing
    // claims the note is not ours to edit.
    expect(live.doc.getText('content').toString()).toBe('el texto sigue acá')
    expect(last.pendingWrites).toBeGreaterThan(0)
    expect(last.error).not.toMatch(/permission/i)
    expect(syncText({ ...last, connected: true, updateCount: 0 })).toBe('Sync paused')
    expect(syncTone({ ...last, connected: true, updateCount: 0 })).toBe('pending')
  })

  it('writes the durable draft, so a reload keeps the queued edit', async () => {
    wall = { state: 'storage-over', renewsAt: null }
    live = open()
    live.doc.getText('content').insert(0, 'no se pierde')
    await waitFor(() => live!.seen.some((status) => status.quotaState === 'storage-over'))

    await waitFor(() => live!.pending.has('n1'))
    const record = await live.pending.read('n1')
    expect(record).not.toBeNull()
    expect(record!.queue.byteLength).toBeGreaterThan(0)
  })
})

describe('a wall that stops being true', () => {
  it('sends the parked queue as soon as the top-up lifts it', async () => {
    wall = { state: 'pay-exhausted', renewsAt: null }
    live = open()
    live.doc.getText('content').insert(0, 'primero rechazado')
    await waitFor(() => live!.seen.some((status) => status.quotaState === 'pay-exhausted'))

    // The buyer came back from checkout: the proxy accepts writes again.
    wall = null
    live.provider.retry()

    // The queue goes out without a keystroke. A write already in flight when
    // the wall is lifted is re-sent by the next flush, so wait for the ack, not
    // for the next status snapshot.
    await waitFor(() => accepted.length > 0)
    await waitFor(() => live!.seen[live!.seen.length - 1].pendingWrites === 0)
    const last = live.seen[live.seen.length - 1]
    expect(last.quotaState).toBeUndefined()
    expect(last.error).toBeNull()
  })

  it('does not pretend the wall is gone while the proxy still refuses', async () => {
    wall = { state: 'free-exhausted', renewsAt: RENEWS }
    live = open()
    live.doc.getText('content').insert(0, 'otra vez')
    await waitFor(() => live!.seen.some((status) => status.quotaState === 'free-exhausted'))

    const before = live.seen.length
    live.provider.retry()
    await waitFor(() => live!.seen.slice(before).some((status) => status.quotaState === 'free-exhausted'))
    expect(live.seen[live.seen.length - 1].quotaState).toBe('free-exhausted')
  })
})
