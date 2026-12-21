/**
 * Whether this origin's data survives storage pressure.
 *
 * IndexedDB and Cache Storage are *evictable* by default: when the device runs
 * low on space the browser may drop them without asking. `navigator.storage.persist()`
 * asks for the exemption, and the answer is what lets the UI say "saved here"
 * without lying (see `syncStatus.ts` and `docs/prepaid-usage-model.md` §4.1).
 */
export type PersistenceState = 'granted' | 'denied' | 'default' | 'unsupported'

function manager(): StorageManager | null {
  if (typeof navigator === 'undefined') return null
  return navigator.storage ?? null
}

/** What the browser says right now, without asking for anything. */
export async function storagePersistence(): Promise<PersistenceState> {
  const storage = manager()
  if (!storage?.persisted) return 'unsupported'
  try {
    return (await storage.persisted()) ? 'granted' : 'default'
  } catch {
    return 'unsupported'
  }
}

let request: Promise<PersistenceState> | null = null

/**
 * Asks once per page, at the first save.
 *
 * Browsers remember the answer per origin, so asking again cannot change it —
 * and asking on every render (or every note) would be a prompt storm for a
 * permission the user cannot take back.
 */
export function requestPersistentStorage(): Promise<PersistenceState> {
  request ??= ask()
  return request
}

async function ask(): Promise<PersistenceState> {
  const storage = manager()
  if (!storage?.persist) return 'unsupported'
  try {
    if (storage.persisted && (await storage.persisted())) return 'granted'
    return (await storage.persist()) ? 'granted' : 'denied'
  } catch {
    return 'unsupported'
  }
}

/** Test seam: forget the answer so the next call asks again. */
export function resetPersistentStorageRequest(): void {
  request = null
}
