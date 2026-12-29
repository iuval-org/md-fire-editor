/**
 * Web-app encryption setup, unlock, recovery, passphrase rotation, and
 * non-extractable CryptoKey caching.
 *
 * Uses `fmd1.ts` for all cryptographic operations. See docs/encryption-plan.md (§5.2, §5.3).
 */

import { doc, getDoc, runTransaction, setDoc } from 'firebase/firestore'
import { db } from '../firebase'
import {
  aesKey,
  createKeyring,
  derivePassphraseKey,
  fromB64,
  KDF_NAME,
  PBKDF2_ITERATIONS,
  randomBytes,
  randomKey,
  seal,
  toB64,
  unlockKeyringWithPassphrase,
  unlockKeyringWithRecoveryKey,
  type Keyring,
  type P256KeyPair,
} from './fmd1'
import { publishPublicKey } from './directory'
import {
  generateAccountKeyPair,
  unwrapAccountPrivateKey,
  wrapAccountPrivateKey,
} from './encryptedSharing'

/** Plain-language warning required by §5.3 of docs/encryption-plan.md. */
export const ENCRYPTION_LOSS_WARNING =
  'If you lose both your passphrase and your recovery key, your encrypted notes are gone. We cannot reset them.'

/**
 * Compact curated wordlist (256 common, distinct, easy-to-type English words).
 * Used to generate memorable multi-word passphrases with crypto.getRandomValues.
 */
export const PASSPHRASE_WORDS: readonly string[] = [
  'able', 'acid', 'acre', 'aged', 'also', 'alto', 'arch', 'area', 'army', 'atom', 'aunt', 'auto', 'away', 'axis', 'baby', 'back',
  'bake', 'ball', 'band', 'bank', 'bark', 'barn', 'base', 'bath', 'beam', 'bean', 'bear', 'beat', 'bell', 'belt', 'bend', 'best',
  'bike', 'bird', 'bite', 'blow', 'blue', 'boat', 'body', 'bold', 'bolt', 'bond', 'bone', 'book', 'boom', 'boot', 'born', 'both',
  'bowl', 'bulk', 'burn', 'bush', 'busy', 'cafe', 'cage', 'cake', 'call', 'calm', 'camp', 'card', 'care', 'cart', 'case', 'cash',
  'cast', 'cave', 'cell', 'chat', 'chef', 'chin', 'chip', 'city', 'clad', 'clay', 'clip', 'club', 'clue', 'coal', 'coat', 'code',
  'coin', 'cold', 'comb', 'come', 'cook', 'cool', 'cope', 'copy', 'cord', 'core', 'corn', 'cost', 'cozy', 'crab', 'crew', 'crop',
  'crow', 'cube', 'cure', 'curl', 'cute', 'damp', 'dare', 'dark', 'dash', 'data', 'date', 'dawn', 'days', 'deal', 'dear', 'debt',
  'deck', 'deed', 'deep', 'deer', 'desk', 'dial', 'diet', 'dime', 'dirt', 'disc', 'dish', 'disk', 'dock', 'does', 'dome', 'done',
  'door', 'dose', 'down', 'draw', 'drop', 'drum', 'dual', 'duck', 'dune', 'dusk', 'dust', 'duty', 'each', 'earn', 'ease', 'east',
  'easy', 'echo', 'edge', 'edit', 'else', 'emit', 'envy', 'epic', 'even', 'ever', 'evil', 'exam', 'exit', 'face', 'fact', 'fade',
  'fail', 'fair', 'fall', 'fame', 'farm', 'fast', 'fate', 'fear', 'feed', 'feel', 'feet', 'fell', 'felt', 'fern', 'file', 'fill',
  'film', 'find', 'fine', 'fire', 'firm', 'fish', 'five', 'flag', 'flat', 'flaw', 'fled', 'flew', 'flow', 'foam', 'fold', 'folk',
  'fond', 'food', 'foot', 'ford', 'fork', 'form', 'fort', 'foul', 'four', 'free', 'frog', 'from', 'fuel', 'full', 'fund', 'fury',
  'fuse', 'gain', 'gale', 'game', 'gang', 'gate', 'gave', 'gaze', 'gear', 'gene', 'gift', 'girl', 'give', 'glad', 'glow', 'glue',
  'goal', 'goat', 'gold', 'golf', 'gone', 'good', 'grab', 'gray', 'grew', 'grid', 'grin', 'grip', 'grow', 'gulf', 'gust', 'hail',
  'hair', 'half', 'hall', 'halt', 'hand', 'hang', 'hard', 'harm', 'harp', 'hash', 'have', 'hawk', 'head', 'heal', 'heap', 'hear',
]

export const PASSPHRASE_WORD_COUNT = 6

/** Generate a space-separated six-word passphrase using CSPRNG. */
export function generatePassphrase(wordCount = PASSPHRASE_WORD_COUNT): string {
  const words: string[] = []
  const max = PASSPHRASE_WORDS.length
  for (let i = 0; i < wordCount; i++) {
    const idx = randomBytes(1)[0] % max
    words.push(PASSPHRASE_WORDS[idx])
  }
  return words.join(' ')
}

/** Generate a fresh 256-bit (32-byte) recovery key. */
export function generateRecoveryKey(): Uint8Array {
  return randomKey()
}

/** Format a 32-byte recovery key into a readable, copy-safe base64 string. */
export function formatRecoveryKey(raw: Uint8Array): string {
  if (raw.length !== 32) throw new Error(`recovery key must be 32 bytes, got ${raw.length}`)
  const b64 = toB64(raw)
  return b64.match(/.{1,4}/g)?.join('-') ?? b64
}

/** Parse a formatted or raw base64 recovery key back into 32 bytes. */
export function parseRecoveryKey(text: string): Uint8Array {
  const cleaned = text.replace(/[\s-]+/g, '')
  const raw = fromB64(cleaned)
  if (raw.length !== 32) throw new Error(`recovery key must be 32 bytes, got ${raw.length}`)
  return raw
}

/** Storage backend for the user's encrypted keyring document. */
export interface KeyringBackend {
  load(uid: string): Promise<Keyring | null>
  save(uid: string, keyring: Keyring): Promise<void>
  /** Atomically create a keyring only if none exists yet. */
  create?(uid: string, keyring: Keyring): Promise<void>
}

export const firestoreKeyringBackend: KeyringBackend = {
  async load(uid: string): Promise<Keyring | null> {
    if (!db) throw new Error('Firestore is not initialized')
    const snap = await getDoc(doc(db, 'users', uid, 'encryption', 'keyring'))
    if (!snap.exists()) return null
    return snap.data() as Keyring
  },
  async save(uid: string, keyring: Keyring): Promise<void> {
    if (!db) throw new Error('Firestore is not initialized')
    await setDoc(doc(db, 'users', uid, 'encryption', 'keyring'), keyring)
  },
  async create(uid: string, keyring: Keyring): Promise<void> {
    if (!db) throw new Error('Firestore is not initialized')
    const ref = doc(db, 'users', uid, 'encryption', 'keyring')
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref)
      if (snap.exists()) {
        throw new Error('encryption is already set up for this account')
      }
      tx.set(ref, keyring)
    })
  },
}

const IDB_NAME = 'firemd-encryption'
const IDB_STORE = 'keys'
const IDB_VERSION = 1

const memoryKeyCache = new Map<string, CryptoKey>()

function openKeyDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION)
      req.onupgradeneeded = () => {
        const database = req.result
        if (!database.objectStoreNames.contains(IDB_STORE)) {
          database.createObjectStore(IDB_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

/** Cache a non-extractable CryptoKey on this device (IndexedDB + in-memory). */
export async function cacheDeviceKey(uid: string, key: CryptoKey): Promise<void> {
  if (key.extractable) {
    throw new Error('refusing to cache an extractable CryptoKey')
  }
  memoryKeyCache.set(uid, key)
  const idb = await openKeyDb()
  if (!idb) return
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(key, uid)
      tx.oncomplete = () => {
        idb.close()
        resolve()
      }
      tx.onerror = () => {
        idb.close()
        resolve()
      }
    } catch {
      idb.close()
      resolve()
    }
  })
}

/** Load the cached non-extractable CryptoKey for this device, or null if locked. */
export async function loadCachedDeviceKey(uid: string): Promise<CryptoKey | null> {
  const mem = memoryKeyCache.get(uid)
  if (mem) return mem
  const idb = await openKeyDb()
  if (!idb) return null
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(uid)
      req.onsuccess = () => {
        idb.close()
        const found = req.result as CryptoKey | undefined
        if (found && !found.extractable) {
          memoryKeyCache.set(uid, found)
          resolve(found)
        } else {
          resolve(null)
        }
      }
      req.onerror = () => {
        idb.close()
        resolve(null)
      }
    } catch {
      idb.close()
      resolve(null)
    }
  })
}

/** Clear the cached device key for a single user (lock). */
export async function clearCachedDeviceKey(uid: string): Promise<void> {
  memoryKeyCache.delete(uid)
  const idb = await openKeyDb()
  if (!idb) return
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(uid)
      tx.oncomplete = () => {
        idb.close()
        resolve()
      }
      tx.onerror = () => {
        idb.close()
        resolve()
      }
    } catch {
      idb.close()
      resolve()
    }
  })
}

/** Clear all cached device keys (sign-out). */
export async function clearAllCachedDeviceKeys(): Promise<void> {
  memoryKeyCache.clear()
  const idb = await openKeyDb()
  if (!idb) return
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).clear()
      tx.oncomplete = () => {
        idb.close()
        resolve()
      }
      tx.onerror = () => {
        idb.close()
        resolve()
      }
    } catch {
      idb.close()
      resolve()
    }
  })
}

/** Initial encryption setup: creates the keyring (including P-256 sharing keypair), persists it, publishes public key, and caches the non-extractable UMK. */
export async function setupEncryption(
  uid: string,
  passphrase: string,
  recoveryKeyRaw: Uint8Array,
  backend: KeyringBackend = firestoreKeyringBackend,
  opts: {
    iterations?: number
    publishKey?: (uid: string, publicKeyB64: string) => Promise<void>
  } = {}
): Promise<{ keyring: Keyring; key: CryptoKey; accountKeyPair: P256KeyPair }> {
  const existing = await backend.load(uid)
  if (existing) {
    throw new Error('encryption is already set up for this account')
  }
  const { keyring: baseKeyring, umk } = await createKeyring(passphrase, recoveryKeyRaw, undefined, opts)
  try {
    const key = await aesKey(umk)
    const accountKeyPair = await generateAccountKeyPair()
    const publicKeyB64 = toB64(accountKeyPair.publicKey)
    const wrappedPrivateKey = await wrapAccountPrivateKey(key, accountKeyPair.privateKey)
    const keyring: Keyring = {
      ...baseKeyring,
      accountKey: { publicKey: publicKeyB64, wrappedPrivateKey },
    }
    if (backend.create) {
      await backend.create(uid, keyring)
    } else {
      const again = await backend.load(uid)
      if (again) {
        throw new Error('encryption is already set up for this account')
      }
      await backend.save(uid, keyring)
    }
    const publish =
      opts.publishKey ?? (backend === firestoreKeyringBackend ? publishPublicKey : undefined)
    if (publish) await publish(uid, publicKeyB64)
    await cacheDeviceKey(uid, key)
    return { keyring, key, accountKeyPair }
  } finally {
    umk.fill(0)
  }
}

/**
 * Ensure the account has a P-256 keypair in its keyring and its public key published.
 * Unlocks and returns the existing keypair if present, or generates, wraps, saves,
 * and publishes one for legacy keyrings created before sharing support.
 */
export async function ensureAccountKeyPair(
  uid: string,
  umk: CryptoKey,
  backend: KeyringBackend = firestoreKeyringBackend,
  opts: { publishKey?: (uid: string, publicKeyB64: string) => Promise<void> } = {}
): Promise<P256KeyPair> {
  const keyring = await backend.load(uid)
  if (!keyring) throw new Error('encryption is not set up for this account')
  const publish =
    opts.publishKey ?? (backend === firestoreKeyringBackend ? publishPublicKey : undefined)
  if (keyring.accountKey) {
    if (publish) await publish(uid, keyring.accountKey.publicKey)
    return unwrapAccountPrivateKey(umk, keyring.accountKey.publicKey, keyring.accountKey.wrappedPrivateKey)
  }
  const pair = await generateAccountKeyPair()
  const publicKeyB64 = toB64(pair.publicKey)
  const wrappedPrivateKey = await wrapAccountPrivateKey(umk, pair.privateKey)
  await backend.save(uid, {
    ...keyring,
    accountKey: { publicKey: publicKeyB64, wrappedPrivateKey },
  })
  if (publish) await publish(uid, publicKeyB64)
  return pair
}

/**
 * Temporarily unlock the raw 32-byte UMK bytes using the passphrase, run `fn`,
 * and zero the buffer in `finally`. Keeps the cached device CryptoKey strictly
 * non-extractable. Used when wrapping a device grant (`grantTo`).
 */
export async function withRawUmk<T>(
  uid: string,
  passphrase: string,
  fn: (umkRaw: Uint8Array) => Promise<T>,
  backend: KeyringBackend = firestoreKeyringBackend
): Promise<T> {
  const keyring = await backend.load(uid)
  if (!keyring) throw new Error('encryption is not set up for this account')
  const umk = await unlockKeyringWithPassphrase(keyring, passphrase)
  try {
    return await fn(umk)
  } finally {
    umk.fill(0)
  }
}

/** Unlock encryption on this device using the passphrase. */
export async function unlockWithPassphrase(
  uid: string,
  passphrase: string,
  backend: KeyringBackend = firestoreKeyringBackend
): Promise<CryptoKey> {
  const keyring = await backend.load(uid)
  if (!keyring) throw new Error('encryption is not set up for this account')
  const umk = await unlockKeyringWithPassphrase(keyring, passphrase)
  const key = await aesKey(umk)
  umk.fill(0)
  await cacheDeviceKey(uid, key)
  return key
}

/** Recover and unlock encryption on this device using the recovery key. */
export async function unlockWithRecoveryKey(
  uid: string,
  recoveryKeyRaw: Uint8Array,
  backend: KeyringBackend = firestoreKeyringBackend
): Promise<CryptoKey> {
  const keyring = await backend.load(uid)
  if (!keyring) throw new Error('encryption is not set up for this account')
  const umk = await unlockKeyringWithRecoveryKey(keyring, recoveryKeyRaw)
  const key = await aesKey(umk)
  umk.fill(0)
  await cacheDeviceKey(uid, key)
  return key
}

/**
 * Change the passphrase by re-wrapping the UMK under a fresh salt and new passphrase.
 * Preserves the existing recovery key wrapper untouched.
 */
export async function changePassphrase(
  uid: string,
  currentPassphrase: string,
  newPassphrase: string,
  backend: KeyringBackend = firestoreKeyringBackend,
  opts: { iterations?: number } = {}
): Promise<Keyring> {
  const existing = await backend.load(uid)
  if (!existing) throw new Error('encryption is not set up for this account')
  const umk = await unlockKeyringWithPassphrase(existing, currentPassphrase)
  const salt = randomBytes(16)
  const iterations = opts.iterations ?? PBKDF2_ITERATIONS
  const newPassKek = await derivePassphraseKey(newPassphrase, salt, iterations)
  const byPassphrase = toB64(await seal(newPassKek, umk, { keyId: 'umk', slot: 'wrap/umk', noteVersion: 0 }))
  const updated: Keyring = {
    v: 1,
    kdf: { name: KDF_NAME, iterations, salt: toB64(salt) },
    umk: {
      byPassphrase,
      byRecovery: existing.umk.byRecovery,
    },
    ...(existing.accountKey ? { accountKey: existing.accountKey } : {}),
  }
  await backend.save(uid, updated)
  const key = await aesKey(umk)
  umk.fill(0)
  await cacheDeviceKey(uid, key)
  return updated
}
