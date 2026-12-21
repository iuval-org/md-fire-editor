/**
 * The unsent part of a note, on disk.
 *
 * The transport keeps its queue in memory (`provider.ts`), so reloading in the
 * middle of typing dropped whatever had not reached the server yet. This is the
 * durable copy: written when the tab is hidden and while the queue is
 * non-empty, cleared the moment the server acknowledges it.
 *
 * Two fields, because one is not enough:
 *
 *   - `state` is the whole Yjs document. Replaying *only* the queue would be
 *     inert: its structs depend on the items the previous session seeded, and a
 *     seed is local (it never reaches the server), so a fresh document cannot
 *     integrate them and the text stays invisible. The state is what puts the
 *     words back on screen before any network read.
 *   - `queue` is the part the server has not confirmed, so it can be sent again
 *     when the connection returns. Yjs is idempotent, so sending it twice is
 *     not a duplicate.
 *
 * A `localStorage` flag per note says whether a record exists, because that
 * question has to be answered *synchronously*: the editor decides during its
 * first render whether to seed the body, and seeding on top of a recovered
 * document would insert the text twice. IndexedDB cannot answer in time.
 */
export interface PendingRecord {
  /** Whole document, so the text is on screen before any network read. */
  state: Uint8Array
  /** Updates the server has not acknowledged. */
  queue: Uint8Array
  savedAt: number
}

export interface PendingQueue {
  /** Synchronous: is there a durable draft for this note? */
  has(noteId: string): boolean
  read(noteId: string): Promise<PendingRecord | null>
  write(noteId: string, record: PendingRecord): Promise<void>
  clear(noteId: string): Promise<void>
}

const DB_NAME = 'firemd-collab'
const DB_VERSION = 1
const STORE = 'pending'
const HINT_PREFIX = 'firemd-collab-pending:'

function hintStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/**
 * `null` when the browser will not say. The caller treats that as "maybe":
 * a wasted read is cheaper than silently skipping a draft that exists.
 */
function readHint(noteId: string): boolean | null {
  const store = hintStore()
  if (!store) return null
  try {
    return store.getItem(HINT_PREFIX + noteId) !== null
  } catch {
    return null
  }
}

function writeHint(noteId: string, present: boolean): void {
  const store = hintStore()
  if (!store) return
  try {
    if (present) store.setItem(HINT_PREFIX + noteId, '1')
    else store.removeItem(HINT_PREFIX + noteId)
  } catch {
    // Private mode or a full quota: the record is still written, it just takes
    // the slow path (a read on every open) to be found.
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Resolves when the transaction is committed, not merely queued. */
function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DB_NAME, DB_VERSION)
    opening.onupgradeneeded = () => {
      const db = opening.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    opening.onsuccess = () => resolve(opening.result)
    opening.onerror = () => reject(opening.error)
    opening.onblocked = () => reject(new Error('IndexedDB upgrade blocked'))
  })
}

function indexedDbQueue(): PendingQueue | null {
  if (typeof indexedDB === 'undefined') return null
  let opening: Promise<IDBDatabase> | null = null
  const db = (): Promise<IDBDatabase> => {
    if (!opening) {
      opening = openDatabase()
      // A transient failure (a blocked upgrade, a locked profile) must not
      // disable the durable draft for the rest of the page.
      opening.catch(() => {
        opening = null
      })
    }
    return opening
  }

  const run = async <T>(
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> => {
    const database = await db()
    const transaction = database.transaction(STORE, mode)
    const done = committed(transaction)
    // A failed request rejects below; this keeps the transaction's own rejection
    // from surfacing as an unhandled one.
    done.catch(() => undefined)
    const result = await request(fn(transaction.objectStore(STORE)))
    await done
    return result
  }

  return {
    has: (noteId) => readHint(noteId) ?? true,
    async read(noteId) {
      const value = await run('readonly', (store) => store.get(noteId))
      const record = value as PendingRecord | undefined
      if (!record || !(record.state instanceof Uint8Array)) return null
      return record
    },
    async write(noteId, record) {
      // The flag goes first: a crash between the two leaves a wasted read, not
      // a record nobody looks for.
      writeHint(noteId, true)
      await run('readwrite', (store) => store.put(record, noteId))
    },
    async clear(noteId) {
      writeHint(noteId, false)
      await run('readwrite', (store) => store.delete(noteId))
    },
  }
}

let shared: PendingQueue | null | undefined

/**
 * The browser's store, or `null` where there is none (a test runner, a browser
 * with IndexedDB disabled). Opening is lazy and shared: one connection per page.
 */
export function openPendingQueue(): PendingQueue | null {
  if (shared === undefined) shared = indexedDbQueue()
  return shared
}

/** Test seam: the same contract without a browser. */
export function memoryPendingQueue(): PendingQueue {
  const records = new Map<string, PendingRecord>()
  return {
    has: (noteId) => records.has(noteId),
    read: async (noteId) => records.get(noteId) ?? null,
    write: async (noteId, record) => {
      records.set(noteId, record)
    },
    clear: async (noteId) => {
      records.delete(noteId)
    },
  }
}
