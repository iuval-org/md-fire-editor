import { beforeEach, describe, expect, it } from 'vitest'
import type { Keyring } from '../src/lib/fmd1'
import {
  cacheDeviceKey,
  changePassphrase,
  clearAllCachedDeviceKeys,
  clearCachedDeviceKey,
  ENCRYPTION_LOSS_WARNING,
  formatRecoveryKey,
  generatePassphrase,
  generateRecoveryKey,
  loadCachedDeviceKey,
  parseRecoveryKey,
  PASSPHRASE_WORD_COUNT,
  PASSPHRASE_WORDS,
  setupEncryption,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  type KeyringBackend,
} from '../src/lib/encryption'

function createMemoryBackend(): KeyringBackend & { store: Map<string, Keyring> } {
  const store = new Map<string, Keyring>()
  return {
    store,
    async load(uid) {
      return store.get(uid) ?? null
    },
    async save(uid, keyring) {
      store.set(uid, structuredClone(keyring))
    },
  }
}

describe('encryption setup, unlock and recovery', () => {
  beforeEach(async () => {
    await clearAllCachedDeviceKeys()
  })

  it('generates a six-word passphrase from the wordlist', () => {
    const p1 = generatePassphrase()
    const p2 = generatePassphrase()
    const words = p1.split(' ')
    expect(words).toHaveLength(PASSPHRASE_WORD_COUNT)
    for (const w of words) {
      expect(PASSPHRASE_WORDS).toContain(w)
    }
    expect(p1).not.toBe(p2)
  })

  it('formats and parses a 256-bit recovery key', () => {
    const raw = generateRecoveryKey()
    expect(raw.length).toBe(32)
    const formatted = formatRecoveryKey(raw)
    expect(formatted).toContain('-')
    expect(parseRecoveryKey(formatted)).toEqual(raw)
    expect(parseRecoveryKey(formatted.replace(/-/g, ' '))).toEqual(raw)
  })

  it('states plainly that losing both passphrase and recovery key loses the notes', () => {
    expect(ENCRYPTION_LOSS_WARNING).toContain('lose both your passphrase and your recovery key')
    expect(ENCRYPTION_LOSS_WARNING).toContain('cannot reset')
  })

  it('sets up encryption, caches a non-extractable CryptoKey, and clears it on lock', async () => {
    const backend = createMemoryBackend()
    const passphrase = generatePassphrase()
    const recovery = generateRecoveryKey()

    const { key } = await setupEncryption('u1', passphrase, recovery, backend, { iterations: 1000 })
    expect(key.extractable).toBe(false)
    expect(await loadCachedDeviceKey('u1')).toBe(key)

    await clearCachedDeviceKey('u1')
    expect(await loadCachedDeviceKey('u1')).toBeNull()
  })

  it('refuses to cache an extractable CryptoKey', async () => {
    const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
    await expect(cacheDeviceKey('u1', extractable)).rejects.toThrow(/extractable/)
  })

  it('unlocks from a second browser profile with passphrase or recovery key', async () => {
    const backend = createMemoryBackend()
    const passphrase = generatePassphrase()
    const recovery = generateRecoveryKey()

    await setupEncryption('u1', passphrase, recovery, backend, { iterations: 1000 })

    // Simulate clearing site storage / second browser profile
    await clearAllCachedDeviceKeys()
    expect(await loadCachedDeviceKey('u1')).toBeNull()

    const byPass = await unlockWithPassphrase('u1', passphrase, backend)
    expect(byPass.extractable).toBe(false)

    // Simulate another browser profile unlocking with recovery key
    await clearAllCachedDeviceKeys()
    const byRec = await unlockWithRecoveryKey('u1', recovery, backend)
    expect(byRec.extractable).toBe(false)
  })

  it('rejects a wrong passphrase or recovery key', async () => {
    const backend = createMemoryBackend()
    await setupEncryption('u1', generatePassphrase(), generateRecoveryKey(), backend, { iterations: 1000 })
    await clearAllCachedDeviceKeys()

    await expect(unlockWithPassphrase('u1', 'wrong one two three four five', backend)).rejects.toThrow()
    await expect(unlockWithRecoveryKey('u1', generateRecoveryKey(), backend)).rejects.toThrow()
  })

  it('changes the passphrase while preserving recovery key access', async () => {
    const backend = createMemoryBackend()
    const oldPass = generatePassphrase()
    const newPass = generatePassphrase()
    const recovery = generateRecoveryKey()

    await setupEncryption('u1', oldPass, recovery, backend, { iterations: 1000 })
    await changePassphrase('u1', oldPass, newPass, backend, { iterations: 1000 })

    await clearAllCachedDeviceKeys()
    await expect(unlockWithPassphrase('u1', oldPass, backend)).rejects.toThrow()

    const unlockedNew = await unlockWithPassphrase('u1', newPass, backend)
    expect(unlockedNew.extractable).toBe(false)

    await clearAllCachedDeviceKeys()
    const unlockedRec = await unlockWithRecoveryKey('u1', recovery, backend)
    expect(unlockedRec.extractable).toBe(false)
  })

  it('refuses to overwrite an existing keyring on setupEncryption', async () => {
    const backend = createMemoryBackend()
    const p1 = generatePassphrase()
    const r1 = generateRecoveryKey()
    const p2 = generatePassphrase()
    const r2 = generateRecoveryKey()

    await setupEncryption('u1', p1, r1, backend, { iterations: 1000 })
    await expect(setupEncryption('u1', p2, r2, backend, { iterations: 1000 })).rejects.toThrow(
      /already set up/i
    )

    await clearAllCachedDeviceKeys()
    const unlocked = await unlockWithPassphrase('u1', p1, backend)
    expect(unlocked.extractable).toBe(false)
  })

  it('uses backend.create when provided to prevent concurrent setup overwrites', async () => {
    const store = new Map<string, Keyring>()
    let saveCalled = 0
    const backend: KeyringBackend = {
      async load(uid) {
        return store.get(uid) ?? null
      },
      async save(uid, keyring) {
        saveCalled += 1
        store.set(uid, structuredClone(keyring))
      },
      async create(uid, keyring) {
        if (store.has(uid)) throw new Error('encryption is already set up for this account')
        store.set(uid, structuredClone(keyring))
      },
    }

    const p1 = generatePassphrase()
    const r1 = generateRecoveryKey()
    const p2 = generatePassphrase()
    const r2 = generateRecoveryKey()

    // Both calls see `null` before either writes, simulating two tabs racing.
    const results = await Promise.allSettled([
      setupEncryption('u1', p1, r1, backend, { iterations: 1000 }),
      setupEncryption('u1', p2, r2, backend, { iterations: 1000 }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(saveCalled).toBe(0)
  })
})
