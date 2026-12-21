// @vitest-environment jsdom
/**
 * The durable draft: what happens to the text that has not reached the server
 * when the tab reloads, and what the status line is allowed to promise.
 *
 * `docs/prepaid-usage-model.md` §4.1 makes this a prerequisite of D10: the cut
 * degrades to a local durable draft, never to a loss.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { ProviderStatus } from '../src/lib/collab/provider'

/** Every write the transport makes, in order. */
const writes: Array<{ path: string; data: Record<string, unknown> }> = []
/** Flip to make the backend unreachable, like a dropped socket. */
let offline = false
let nextBlockId = 0

vi.mock('../src/firebase', () => ({ db: {}, auth: null }))

vi.mock('firebase/firestore', () => ({
  collection: (_fs: unknown, ...path: string[]) => ({ path: path.join('/') }),
  doc: (_fs: unknown, ...path: string[]) => ({ path: path.join('/') }),
  query: (ref: unknown) => ref,
  serverTimestamp: () => 'SERVER_TS',
  onSnapshot: (_ref: unknown, next: (snap: unknown) => void) => {
    // An empty note: the listener answers once and then stays quiet.
    queueMicrotask(() =>
      next({ exists: () => false, data: () => undefined, docChanges: () => [] })
    )
    return () => undefined
  },
  getDoc: async () => ({ exists: () => false, data: () => undefined }),
  addDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
    if (offline) throw new Error('unavailable')
    const id = `block-${(nextBlockId += 1)}`
    writes.push({ path: `${ref.path}/${id}`, data })
    return { id }
  },
  setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
    if (offline) throw new Error('unavailable')
    writes.push({ path: ref.path, data })
  },
  deleteDoc: async () => undefined,
  writeBatch: () => ({ delete: () => undefined, commit: async () => undefined }),
}))

const { FirestoreYjsProvider } = await import('../src/lib/collab/provider')
const { memoryPendingQueue } = await import('../src/lib/collab/pendingQueue')
const { requestPersistentStorage, resetPersistentStorageRequest, storagePersistence } =
  await import('../src/lib/storagePersistence')
const { syncDetail, syncText, syncTone } = await import('../src/lib/syncStatus')

const NO_LOCAL_LANE = () => null
const fakeFs = {} as never

async function waitFor(condition: () => boolean, timeout = 4000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** A record as the previous session would have left it: body + unsent edit. */
function recordWith(text: string) {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return { state: Y.encodeStateAsUpdate(doc), queue: Y.encodeStateAsUpdate(doc), savedAt: 1 }
}

beforeEach(() => {
  writes.length = 0
  offline = false
  nextBlockId = 0
  resetPersistentStorageRequest()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('rehydrating the queue', () => {
  it('puts the unsent text back before any network read', async () => {
    const pending = memoryPendingQueue()
    await pending.write('n1', recordWith('texto sin guardar'))

    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)
    provider.connect()

    expect(provider.pendingOnDisk).toBe(true)
    await provider.whenLocalStateReady
    expect(doc.getText('content').toString()).toBe('texto sin guardar')
    provider.destroy()
  })

  it('reports the recovered queue as pending, not as synced', async () => {
    const pending = memoryPendingQueue()
    await pending.write('n1', recordWith('hola'))

    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)
    let status: ProviderStatus | null = null
    provider.onStatus((next) => {
      status = next
    })
    provider.connect()
    await provider.whenLocalStateReady

    expect(status!.pendingWrites).toBeGreaterThan(0)
    expect(syncTone(status!)).toBe('pending')
    provider.destroy()
  })

  it('does not duplicate text when the same draft is recovered twice', async () => {
    const pending = memoryPendingQueue()
    await pending.write('n1', recordWith('una sola vez'))

    const first = new Y.Doc()
    const a = new FirestoreYjsProvider('n1', first, fakeFs, NO_LOCAL_LANE, pending)
    await a.whenLocalStateReady

    // A second session over the same record (a reload, StrictMode's remount).
    const second = new Y.Doc()
    const b = new FirestoreYjsProvider('n1', second, fakeFs, NO_LOCAL_LANE, pending)
    await b.whenLocalStateReady

    expect(first.getText('content').toString()).toBe('una sola vez')
    expect(second.getText('content').toString()).toBe('una sola vez')
    a.destroy()
    b.destroy()
  })

  it('opens normally when there is nothing to recover', async () => {
    const pending = memoryPendingQueue()
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)

    // Synchronous answer: the editor seeds the body on its first render.
    expect(provider.pendingOnDisk).toBe(false)
    await provider.whenLocalStateReady
    expect(doc.getText('content').toString()).toBe('')
    provider.destroy()
  })

  it('still opens when the store itself fails', async () => {
    const pending = memoryPendingQueue()
    await pending.write('n1', recordWith('x'))
    const broken = { ...pending, read: async () => Promise.reject(new Error('boom')) }

    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, broken)
    await expect(provider.whenLocalStateReady).resolves.toBeUndefined()
    expect(doc.getText('content').toString()).toBe('')
    provider.destroy()
  })
})

describe('writing the durable draft', () => {
  it('keeps the queue on disk while the backend is unreachable', async () => {
    offline = true
    const pending = memoryPendingQueue()
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)
    provider.connect()

    doc.getText('content').insert(0, 'en vuelo')
    await waitFor(() => pending.has('n1'))

    const record = await pending.read('n1')
    expect(record).not.toBeNull()
    const recovered = new Y.Doc()
    Y.applyUpdate(recovered, record!.state)
    expect(recovered.getText('content').toString()).toBe('en vuelo')
    provider.destroy()
  })

  it('drops the draft once the server acknowledges it', async () => {
    offline = true
    const pending = memoryPendingQueue()
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)
    provider.connect()

    doc.getText('content').insert(0, 'se va a sincronizar')
    await waitFor(() => pending.has('n1'))

    offline = false
    await waitFor(() => !pending.has('n1'))
    expect(writes.some((write) => write.path.includes('/updates/'))).toBe(true)
    provider.destroy()
  })

  it('writes the draft when the note closes with unsent edits', async () => {
    offline = true
    const pending = memoryPendingQueue()
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, fakeFs, NO_LOCAL_LANE, pending)
    provider.connect()

    doc.getText('content').insert(0, 'al cerrar')
    provider.destroy()

    expect(pending.has('n1')).toBe(true)
    const record = await pending.read('n1')
    const recovered = new Y.Doc()
    Y.applyUpdate(recovered, record!.state)
    expect(recovered.getText('content').toString()).toBe('al cerrar')
  })
})

describe('navigator.storage.persist()', () => {
  it('asks once per page, at the first save', async () => {
    const persist = vi.fn(async () => true)
    vi.stubGlobal('navigator', { storage: { persist, persisted: async () => false } })

    const [first, second] = await Promise.all([
      requestPersistentStorage(),
      requestPersistentStorage(),
    ])
    expect(await requestPersistentStorage()).toBe('granted')
    expect(first).toBe('granted')
    expect(second).toBe('granted')
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('reports what the browser already decided without asking again', async () => {
    const persist = vi.fn(async () => true)
    vi.stubGlobal('navigator', { storage: { persist, persisted: async () => true } })

    expect(await requestPersistentStorage()).toBe('granted')
    expect(persist).not.toHaveBeenCalled()
  })

  it('says so when the browser refuses, instead of pretending', async () => {
    vi.stubGlobal('navigator', { storage: { persist: async () => false, persisted: async () => false } })
    expect(await requestPersistentStorage()).toBe('denied')
    expect(await storagePersistence()).toBe('default')
  })

  it('is unsupported, not broken, where the API does not exist', async () => {
    vi.stubGlobal('navigator', {})
    expect(await requestPersistentStorage()).toBe('unsupported')
    expect(await storagePersistence()).toBe('unsupported')
  })
})

describe('what the status line may promise', () => {
  const base: ProviderStatus = { connected: false, offline: true, pendingWrites: 0, updateCount: 0, error: null }

  it('does not claim the text is safe when the browser can evict it', () => {
    const detail = syncDetail({ ...base, storagePersisted: false })
    expect(detail).toMatch(/sync when you reconnect/)
    expect(detail).toMatch(/has not promised/)
  })

  it('says it plainly once the browser promised to keep the draft', () => {
    const detail = syncDetail({ ...base, storagePersisted: true })
    expect(detail).toBe('Your changes are saved here and sync when you reconnect.')
  })

  it('keeps the word and the tone unchanged', () => {
    expect(syncText({ ...base, storagePersisted: false })).toBe('Offline')
    expect(syncTone({ ...base, storagePersisted: false })).toBe('pending')
  })
})
