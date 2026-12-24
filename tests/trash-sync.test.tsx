// @vitest-environment jsdom
// Trash against a live Firestore listener: what a pending write looks like, and
// when an open session purges what has expired.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  vi.stubEnv('VITE_PROXY_URL', 'https://proxy.test')
})

vi.mock('../src/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'token' } },
  db: {},
  getAppCheckToken: async () => null,
  isFirebaseReady: () => true,
  signInWithGoogle: vi.fn(),
  signOutUser: vi.fn(),
  warmSignIn: vi.fn(),
}))

type Listener = (snap: unknown) => void
const listeners = vi.hoisted(() => new Map<string, (snap: unknown) => void>())

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db: unknown, name: string) => name),
  deleteField: vi.fn(),
  deleteDoc: vi.fn(async () => undefined),
  doc: vi.fn((_db: unknown, ...path: string[]) => path.join('/')),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => undefined })),
  getDocs: vi.fn(async () => ({ docs: [], empty: true, size: 0 })),
  onSnapshot: vi.fn((ref: string, next: Listener) => {
    listeners.set(ref, next)
    return () => listeners.delete(ref)
  }),
  orderBy: vi.fn(),
  query: vi.fn((ref: unknown) => ref),
  serverTimestamp: vi.fn(),
  setDoc: vi.fn(async () => undefined),
  updateDoc: vi.fn(async () => undefined),
  where: vi.fn(),
  writeBatch: vi.fn(),
}))

import { PURGE_INTERVAL_MS, useWorkspace } from '../src/hooks/useFirebase'
import {
  isTrashed,
  subscribeMyNotes,
  subscribeNote,
  TRASH_RETENTION_MS,
  type Note,
} from '../src/lib/notes'

const NOW = Date.UTC(2026, 11, 22)

/** A document as the SDK hands it over; `pending` leaves `deletedAt` unacknowledged. */
function docSnap(id: string, deletedAtMs: number | null, pending = false) {
  return {
    id,
    exists: () => true,
    metadata: { fromCache: false },
    data: (options?: { serverTimestamps?: string }) => ({
      ownerId: 'u1',
      memberIds: ['u1'],
      title: id,
      markdownBytes: 0,
      deletedAt:
        deletedAtMs === null || (pending && options?.serverTimestamps !== 'estimate')
          ? null
          : { seconds: deletedAtMs / 1000 },
    }),
  }
}

describe('a pending move to Trash', () => {
  it('reads as trashed before the server acknowledges it', () => {
    const list = vi.fn<(notes: Note[]) => void>()
    const single = vi.fn<(note: Note | null) => void>()
    subscribeMyNotes('u1', list, vi.fn())
    subscribeNote('n1', single, vi.fn())

    listeners.get('notes')!({ docs: [docSnap('n1', NOW, true)] })
    listeners.get('notes/n1')!(docSnap('n1', NOW, true))

    expect(isTrashed(list.mock.calls[0][0][0])).toBe(true)
    expect(isTrashed(single.mock.calls[0][0]!)).toBe(true)
  })
})

describe('auto-purge in an open session', () => {
  let root: Root
  const fetchMock = vi.fn()
  const purgeResponse = () =>
    new Response(
      JSON.stringify({ ok: true, id: 'n1', kind: 'delete', idempotent: false, deleted: true, freedBytes: 0 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )

  function Probe() {
    useWorkspace('u1')
    return null
  }

  const deliver = (...docs: unknown[]) =>
    act(async () => {
      listeners.get('notes')!({ docs })
      await vi.advanceTimersByTimeAsync(0)
    })
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW })
    fetchMock.mockReset().mockImplementation(async () => purgeResponse())
    vi.stubGlobal('fetch', fetchMock)
    root = createRoot(document.createElement('div'))
    await act(async () => root.render(<Probe />))
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('purges a note that expires after it was first listed', async () => {
    await deliver(docSnap('n1', NOW - TRASH_RETENTION_MS + 60_000))
    expect(fetchMock).not.toHaveBeenCalled()

    // No further snapshot: the clock alone has to be enough.
    await pass(PURGE_INTERVAL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await pass(PURGE_INTERVAL_MS * 3)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('asks the server to check the 30 days instead of trusting this clock', async () => {
    await deliver(docSnap('n1', NOW - TRASH_RETENTION_MS - 60_000))
    expect(fetchMock.mock.calls[0][0]).toBe('https://proxy.test/v1/notes/n1?onlyExpired=1')
  })

  it('retries a failed purge later, not on every snapshot', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 403 }))
    const expired = docSnap('n1', NOW - TRASH_RETENTION_MS - 60_000)
    await deliver(expired)
    const perAttempt = fetchMock.mock.calls.length
    expect(perAttempt).toBeGreaterThan(0)

    await deliver(expired)
    expect(fetchMock).toHaveBeenCalledTimes(perAttempt)

    fetchMock.mockImplementation(async () => purgeResponse())
    await pass(PURGE_INTERVAL_MS)
    expect(fetchMock).toHaveBeenCalledTimes(perAttempt + 1)
  })
})
