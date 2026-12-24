// Lightweight free mode vs live paid mode (Decision D1, issue #19):
// - Free mode makes 0 writes (and 0 deletes) to presence/{uid}, uses the
//   slower flush cadence (LIGHTWEIGHT_FLUSH_MS), and skips
//   client-triggered compaction.
// - Live mode (paid/subscribed/admin) retains full presence, fast flush
//   (FLUSH_MS), and compaction.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { Firestore } from 'firebase/firestore'

const setDocMock = vi.fn(async () => undefined)
const deleteDocMock = vi.fn(async () => undefined)
const addDocMock = vi.fn(async () => ({ id: 'b1' }))
const onSnapshotMock = vi.fn((_ref: unknown, _next: unknown, _err?: unknown) => () => undefined)

vi.mock('../src/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'token' } },
  db: null,
  getAppCheckToken: async () => null,
}))

vi.mock('firebase/firestore', () => ({
  addDoc: (...args: unknown[]) => addDocMock(...args),
  collection: (...args: unknown[]) => ({ kind: 'collection', args }),
  deleteDoc: (...args: unknown[]) => deleteDocMock(...args),
  doc: (...args: unknown[]) => ({ kind: 'doc', args }),
  getDoc: vi.fn(async () => ({ data: () => undefined })),
  onSnapshot: (...args: unknown[]) => onSnapshotMock(...args),
  query: (ref: unknown) => ref,
  serverTimestamp: () => 'ts',
  setDoc: (...args: unknown[]) => setDocMock(...args),
  writeBatch: () => ({ delete: vi.fn(), commit: vi.fn(async () => undefined) }),
}))

vi.mock('../src/lib/collab/encoding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/collab/encoding')>()),
  sha256Hex: async () => 'hash00000000',
}))

import { FirestoreAwareness } from '../src/lib/collab/awareness'
import {
  FLUSH_MS,
  LIGHTWEIGHT_FLUSH_MS,
  FirestoreYjsProvider,
  flushMsForMode,
} from '../src/lib/collab/provider'
import { MODE_RETRY_DELAYS_MS, createModeSync } from '../src/lib/collab/modeSync'
import type { Account } from '../src/lib/proxy'
import {
  acquireNoteSession,
  getCollabMode,
  setAllSessionsMode,
} from '../src/lib/collab/noteSession'

const fakeFs = {} as Firestore
const user = { name: 'Ana', color: '#c25e00' }

async function tick() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('collab mode separation (Decision D1)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    setDocMock.mockClear()
    deleteDocMock.mockClear()
    addDocMock.mockClear()
    onSnapshotMock.mockClear()
  })

  afterEach(() => {
    setAllSessionsMode('live')
    vi.useRealTimers()
  })

  it('uses slower flush interval for free mode and fast interval for live mode', () => {
    expect(LIGHTWEIGHT_FLUSH_MS).toBeGreaterThanOrEqual(1_200)
    expect(LIGHTWEIGHT_FLUSH_MS).toBeLessThanOrEqual(2_000)
    expect(flushMsForMode('free')).toBe(LIGHTWEIGHT_FLUSH_MS)
    expect(flushMsForMode('live')).toBe(FLUSH_MS)
  })

  it('makes 0 presence writes and 0 deletes in free mode', async () => {
    const doc = new Y.Doc()
    const awareness = new FirestoreAwareness('n1', 'u1', user, doc, fakeFs, 'free')
    awareness.connect()
    awareness.setLocalState({ user, cursor: { anchor: 1, head: 1 } })

    await vi.advanceTimersByTimeAsync(120_000)
    await tick()

    expect(setDocMock).not.toHaveBeenCalled()
    expect(deleteDocMock).not.toHaveBeenCalled()
    expect(onSnapshotMock).not.toHaveBeenCalled()
    expect(awareness.stats.writes).toBe(0)
    expect(awareness.stats.deletes).toBe(0)

    awareness.destroy()
    await tick()
    expect(deleteDocMock).not.toHaveBeenCalled()
    doc.destroy()
  })

  it('writes presence in live mode and cleans up on switch to free', async () => {
    const doc = new Y.Doc()
    const awareness = new FirestoreAwareness('n1', 'u1', user, doc, fakeFs, 'live')
    awareness.setLocalState({ user, cursor: { anchor: 1, head: 1 } })
    awareness.connect()
    await tick()

    expect(onSnapshotMock).toHaveBeenCalledTimes(1)
    expect(setDocMock).toHaveBeenCalledTimes(1)
    expect(awareness.stats.writes).toBe(1)

    awareness.setMode('free')
    await tick()
    expect(deleteDocMock).toHaveBeenCalledTimes(1)

    setDocMock.mockClear()
    awareness.setLocalState({ user, cursor: { anchor: 2, head: 2 } })
    await vi.advanceTimersByTimeAsync(120_000)
    await tick()
    expect(setDocMock).not.toHaveBeenCalled()

    awareness.destroy()
    doc.destroy()
  })

  it('flushes blocks at LIGHTWEIGHT_FLUSH_MS in free mode and FLUSH_MS in live mode', async () => {
    const freeDoc = new Y.Doc()
    const freeProvider = new FirestoreYjsProvider('n-free', freeDoc, fakeFs, () => null, null, 'free')
    freeProvider.connect()
    freeDoc.getText('t').insert(0, 'hola')

    await vi.advanceTimersByTimeAsync(FLUSH_MS + 100)
    await tick()
    expect(addDocMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(LIGHTWEIGHT_FLUSH_MS - FLUSH_MS)
    await tick()
    expect(addDocMock).toHaveBeenCalledTimes(1)

    freeProvider.destroy()
    freeDoc.destroy()

    addDocMock.mockClear()
    const liveDoc = new Y.Doc()
    const liveProvider = new FirestoreYjsProvider('n-live', liveDoc, fakeFs, () => null, null, 'live')
    liveProvider.connect()
    liveDoc.getText('t').insert(0, 'hola')

    await vi.advanceTimersByTimeAsync(FLUSH_MS)
    await tick()
    expect(addDocMock).toHaveBeenCalledTimes(1)

    liveProvider.destroy()
    liveDoc.destroy()
  })

  it('skips client-triggered compaction while editing in free mode', async () => {
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n-compact', doc, fakeFs, () => null, null, 'free')
    // Simulate hydrated state with enough applied blocks to trigger compaction.
    ;(provider as unknown as { hydrated: boolean; appliedIds: Set<string> }).hydrated = true
    const ids = (provider as unknown as { appliedIds: Set<string> }).appliedIds
    for (let i = 0; i < 45; i++) ids.add(`b${i}`)

    await provider.compactNow()
    expect(setDocMock).not.toHaveBeenCalled()
    expect(provider.stats.compactions).toBe(0)

    provider.setMode('live')
    await tick()
    expect(setDocMock).toHaveBeenCalledTimes(1)
    expect(provider.stats.compactions).toBe(1)

    provider.destroy()
    doc.destroy()
  })

  it('makes 0 presence writes for a note acquired before any mode is applied', async () => {
    // A deep link acquires its note during the first render, before the shell's
    // effect calls `setAllSessionsMode`: the module default has to be free.
    vi.stubEnv('VITE_PROXY_URL', 'https://proxy.test')
    vi.resetModules()
    vi.doMock('../src/firebase', () => ({ auth: null, db: fakeFs }))
    try {
      const fresh = await import('../src/lib/collab/noteSession')
      const session = fresh.acquireNoteSession('n-first', 'u1', user, 'view-1')
      session.awareness.setLocalState({ user, cursor: { anchor: 1, head: 1 } })
      await vi.advanceTimersByTimeAsync(120_000)
      fresh.setAllSessionsMode('free')
      session.release('view-1')
      await tick()

      expect(setDocMock).not.toHaveBeenCalled()
      expect(deleteDocMock).not.toHaveBeenCalled()
      expect(session.stats.presenceWrites).toBe(0)
      expect(session.stats.presenceDeletes).toBe(0)
    } finally {
      vi.doUnmock('../src/firebase')
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('defaults to free mode when a transport is built without one', () => {
    const doc = new Y.Doc()
    const provider = new FirestoreYjsProvider('n1', doc, null, () => null, null)
    const awareness = new FirestoreAwareness('n1', 'u1', user, doc, null)
    expect(provider.getMode()).toBe('free')
    expect(awareness.getMode()).toBe('free')
    awareness.destroy()
    provider.destroy()
    doc.destroy()
  })

  it('propagates mode changes to live and future note sessions', () => {
    setAllSessionsMode('free')
    expect(getCollabMode()).toBe('free')
    const session = acquireNoteSession('n-sess', 'u1', user, 'view-1', true)
    expect(session.provider.getMode()).toBe('free')
    expect(session.awareness.getMode()).toBe('free')

    setAllSessionsMode('live')
    expect(getCollabMode()).toBe('live')
    expect(session.provider.getMode()).toBe('live')
    expect(session.awareness.getMode()).toBe('live')

    session.release('view-1')
  })
})

describe('account mode sync', () => {
  const paid = { mode: 'live' } as Account
  const down = () => Promise.reject(new Error('proxy 503'))

  beforeEach(() => {
    vi.useFakeTimers()
    setAllSessionsMode('free')
  })

  afterEach(() => {
    setAllSessionsMode('live')
    vi.useRealTimers()
  })

  it('reaches live mode after a transient /v1/account failure', async () => {
    const fetchAccount = vi.fn<() => Promise<Account>>().mockImplementationOnce(down)
    fetchAccount.mockResolvedValue(paid)
    const session = acquireNoteSession('n-retry', 'u1', user, 'view-1', true)
    await createModeSync(fetchAccount, setAllSessionsMode).sync()
    expect(session.awareness.getMode()).toBe('free')

    await vi.advanceTimersByTimeAsync(MODE_RETRY_DELAYS_MS[0])
    expect(session.awareness.getMode()).toBe('live')
    expect(session.provider.getMode()).toBe('live')

    // Answered: nothing else is scheduled and coming back asks nothing.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchAccount).toHaveBeenCalledTimes(2)
    session.release('view-1')
  })

  it('stops after the last delay and asks again when the person returns', async () => {
    const fetchAccount = vi.fn<() => Promise<Account>>(down)
    const apply = vi.fn()
    const sync = createModeSync(fetchAccount, apply)
    await sync.sync()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchAccount).toHaveBeenCalledTimes(1 + MODE_RETRY_DELAYS_MS.length)
    expect(apply).not.toHaveBeenCalled()

    fetchAccount.mockResolvedValue(paid)
    sync.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(apply).toHaveBeenCalledWith('live')

    const calls = fetchAccount.mock.calls.length
    sync.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchAccount).toHaveBeenCalledTimes(calls)
  })

  it('drops the retries and the late answer of a session that ended', async () => {
    let answer: (account: Account) => void = () => undefined
    const fetchAccount = vi.fn<() => Promise<Account>>(
      () => new Promise((resolve) => (answer = resolve))
    )
    const apply = vi.fn()
    const sync = createModeSync(fetchAccount, apply)
    const pending = sync.sync()
    sync.stop()
    answer(paid)
    await pending
    expect(apply).not.toHaveBeenCalled()

    fetchAccount.mockImplementation(down)
    await sync.sync()
    sync.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchAccount).toHaveBeenCalledTimes(2)
  })
})
