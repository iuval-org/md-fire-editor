// Lightweight free mode vs live paid mode (Decision D1, issue #19):
// - Free mode makes 0 writes (and 0 deletes) to presence/{uid}, uses the
//   slower flush cadence (LIGHTWEIGHT_FLUSH_MS), and skips client compaction.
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

  it('skips client-triggered compaction in free mode', async () => {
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
