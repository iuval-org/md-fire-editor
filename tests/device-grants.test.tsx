// @vitest-environment jsdom
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import {
  acceptApprovedGrant,
  deviceKeyFingerprint as nodeFingerprint,
  generateDeviceKeyPair,
  loadGrantedKey,
  loadOrCreateDeviceKeyPair,
  pollDeviceGrant,
  publishDeviceGrantRequest,
  saveGrantedKey,
} from '../agent/device-grant.mjs'
import { createSecretStore } from '../agent/keychain.mjs'
import { RestStore } from '../agent/firestore-rest.mjs'
import { aesKey, randomKey, seal, toB64 } from '../src/lib/fmd1'
import {
  buildDeviceGrantPayload,
  checkKeyPin,
  deviceKeyFingerprint as webFingerprint,
  pinDeviceKey,
  unpinDeviceKey,
  type DeviceGrantRequest,
} from '../src/lib/deviceGrants'
import { DeviceGrantsPanel } from '../src/components/DeviceGrantsPanel'

const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'firemd-grant-test-'))
  tempDirs.push(dir)
  return dir
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key)
    },
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

function makeFakeDb(uid = 'owner-1') {
  const docs = new Map<string, { id: string; data: Record<string, unknown> }>()
  return {
    uid,
    docs,
    newId: () => `dev-${docs.size + 1}`,
    async get(col: string, id: string) {
      return docs.get(`${col}/${id}`) ?? null
    },
    async create(col: string, id: string, data: Record<string, unknown>) {
      docs.set(`${col}/${id}`, { id, data: { ...data } })
    },
    async remove(col: string, id: string) {
      docs.delete(`${col}/${id}`)
    },
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('device grants: crypto & interop', () => {
  it('computes identical SHA-256 fingerprints in Node and Web', async () => {
    const pair = generateDeviceKeyPair()
    const nodeFp = nodeFingerprint(pair.publicKeyB64)
    const webFp = await webFingerprint(pair.publicKeyB64)
    expect(nodeFp).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)
    expect(webFp).toBe(nodeFp)
  })

  it('wraps a folder key with Web fmd1 ECDH and opens it in Node', async () => {
    const pair = generateDeviceKeyPair()
    const umkRaw = randomKey()
    const fkRaw = randomKey()
    const umkKey = await aesKey(umkRaw)
    const wrappedFk = toB64(
      await seal(umkKey, fkRaw, { keyId: 'umk', slot: 'wrap/fk/folder-1', noteVersion: 0 })
    )

    const payload = await buildDeviceGrantPayload('owner-1', pair.publicKeyB64, {
      kind: 'folder',
      folderId: 'folder-1',
      encryptedKey: wrappedFk,
      umkRaw,
    })

    expect(payload.status).toBe('approved')
    expect(payload.slot).toBe('grant/fk/folder-1')
    expect(Object.keys(payload.grant).sort()).toEqual(['ck', 'epk'])
    // Plaintext folder key must never appear anywhere in the Firestore payload.
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain(toB64(fkRaw))
    expect(serialized).not.toContain(toB64(umkRaw))

    const opened = acceptApprovedGrant(pair, payload)
    expect(opened.slot).toBe('grant/fk/folder-1')
    expect(opened.folderId).toBe('folder-1')
    expect(opened.keyRaw).toEqual(fkRaw)
  })

  it('wraps and opens a UMK grant envelope', async () => {
    const pair = generateDeviceKeyPair()
    const umkRaw = randomKey()
    const payload = await buildDeviceGrantPayload('owner-1', pair.publicKeyB64, {
      kind: 'umk',
      umkRaw,
    })

    expect(payload.slot).toBe('grant/umk')
    expect(JSON.stringify(payload)).not.toContain(toB64(umkRaw))

    const opened = acceptApprovedGrant(pair, payload)
    expect(opened.slot).toBe('grant/umk')
    expect(opened.keyRaw).toEqual(umkRaw)
  })
})

describe('keychain & 0600 file storage', () => {
  it('stores device keys and accepted grants in a 0600 file when mode=file', async () => {
    const dir = makeTempDir()
    const store = createSecretStore({ mode: 'file', configDir: dir })

    const pair = await loadOrCreateDeviceKeyPair(store)
    expect(pair.storage).toBe('file')
    const mode = statSync(store.filePath).mode & 0o777
    expect(mode).toBe(0o600)

    const reloaded = await loadOrCreateDeviceKeyPair(store)
    expect(reloaded.publicKeyB64).toBe(pair.publicKeyB64)
    expect(reloaded.fingerprint).toBe(pair.fingerprint)

    const fkRaw = randomKey()
    const savedInto = await saveGrantedKey('grant/fk/f1', fkRaw, store)
    expect(savedInto).toBe('file')
    expect(await loadGrantedKey('grant/fk/f1', store)).toEqual(fkRaw)
  })

  it('uses OS keychain when available and falls back to file on failure', async () => {
    const dir = makeTempDir()
    const keychainMap = new Map<string, string>()
    const execOk = vi.fn(async (cmd: string, args: string[], input?: string) => {
      if (cmd === 'security' && args[0] === '-h') return ''
      if (cmd === 'security' && args[0] === 'add-generic-password') {
        keychainMap.set(args[args.indexOf('-a') + 1], args[args.indexOf('-w') + 1])
        return ''
      }
      if (cmd === 'security' && args[0] === 'find-generic-password') {
        const val = keychainMap.get(args[args.indexOf('-a') + 1])
        if (!val) throw new Error('not found')
        return val
      }
      if (cmd === 'which') return '/usr/bin/secret-tool'
      if (cmd === 'secret-tool' && args[0] === 'store') {
        keychainMap.set(args[3], input ?? '')
        return ''
      }
      return ''
    })

    const store = createSecretStore({ mode: 'auto', configDir: dir, platform: 'darwin', exec: execOk })
    expect(await store.set('device-p256-keypair', 'secret-val')).toBe('keychain')
    expect(await store.get('device-p256-keypair')).toBe('secret-val')

    const failingStore = createSecretStore({
      mode: 'auto',
      configDir: dir,
      platform: 'darwin',
      exec: async () => {
        throw new Error('keychain unavailable')
      },
    })
    expect(await failingStore.set('fallback-key', 'value-2')).toBe('file')
    expect(await failingStore.get('fallback-key')).toBe('value-2')
  })
})

describe('headless publish & poll flow', () => {
  it('publishes public key only and accepts wrapped grant once approved', async () => {
    const dir = makeTempDir()
    const store = createSecretStore({ mode: 'file', configDir: dir })
    const db = makeFakeDb('owner-1')
    const keyPair = await loadOrCreateDeviceKeyPair(store)

    const published = await publishDeviceGrantRequest(db, {
      ownerUid: 'owner-1',
      deviceId: 'device-abc',
      name: 'Build Box',
      kind: 'cli',
      keyPair,
    })

    const stored = db.docs.get('deviceGrants/owner-1/requests/device-abc')
    expect(stored?.data.status).toBe('pending')
    expect(stored?.data.fingerprint).toBe(published.fingerprint)
    expect(stored?.data.publicKey).toBe(keyPair.publicKeyB64)
    expect(stored?.data).not.toHaveProperty('privateKey')
    expect(stored?.data).not.toHaveProperty('grant')

    const umkRaw = randomKey()
    const approvedPayload = await buildDeviceGrantPayload('owner-1', keyPair.publicKeyB64, {
      kind: 'umk',
      umkRaw,
    })

    let polls = 0
    const pollingDb = {
      ...db,
      async get(col: string, id: string) {
        polls += 1
        if (polls === 2) {
          return { id, data: { ...stored!.data, ...approvedPayload } }
        }
        return db.get(col, id)
      },
    }

    const result = await pollDeviceGrant(pollingDb, {
      ownerUid: 'owner-1',
      deviceId: 'device-abc',
      keyPair,
      store,
      intervalMs: 1,
      timeoutMs: 100,
      sleep: async () => undefined,
    })

    expect(result.slot).toBe('grant/umk')
    expect(result.storage).toBe('file')
    expect(await loadGrantedKey('grant/umk', store)).toEqual(umkRaw)
  })

  it('replaces an existing request doc via db.remove() when re-publishing (including RestStore)', async () => {
    const db = makeFakeDb('owner-1')
    const firstKey = generateDeviceKeyPair()
    const secondKey = generateDeviceKeyPair()

    await publishDeviceGrantRequest(db, {
      ownerUid: 'owner-1',
      deviceId: 'agent-stable-id',
      name: 'CI Runner',
      kind: 'agent',
      keyPair: firstKey,
    })

    // Re-publishing with the same deviceId must call remove() and succeed.
    const republished = await publishDeviceGrantRequest(db, {
      ownerUid: 'owner-1',
      deviceId: 'agent-stable-id',
      name: 'CI Runner',
      kind: 'agent',
      keyPair: secondKey,
    })

    const stored = db.docs.get('deviceGrants/owner-1/requests/agent-stable-id')
    expect(stored?.data.publicKey).toBe(secondKey.publicKeyB64)
    expect(stored?.data.fingerprint).toBe(republished.fingerprint)
    expect(stored?.data.status).toBe('pending')

    // Also exercise the real RestStore surface (which exposes remove(), not delete()).
    const restStore = new RestStore({ projectId: 'test-proj', token: 'fake-token' })
    const calls: string[] = []
    restStore.get = async () => ({ id: 'agent-stable-id', data: { status: 'pending' } })
    restStore.request = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      return {}
    }
    restStore.create = async (col: string, id: string) => {
      calls.push(`CREATE ${col}/${id}`)
    }

    await publishDeviceGrantRequest(restStore, {
      ownerUid: 'owner-1',
      deviceId: 'agent-stable-id',
      deviceUid: 'agent-stable-id',
      name: 'CI Runner',
      kind: 'agent',
      keyPair: secondKey,
    })

    expect(calls).toEqual([
      `DELETE ${restStore.root}/deviceGrants/owner-1/requests/agent-stable-id`,
      'CREATE deviceGrants/owner-1/requests/agent-stable-id',
    ])
  })
})

describe('TOFU pinning & DeviceGrantsPanel', () => {
  it('detects new, trusted, and changed device public keys', () => {
    const storage = makeMemoryStorage()
    const first = generateDeviceKeyPair()
    const second = generateDeviceKeyPair()

    expect(checkKeyPin('dev-1', first.publicKeyB64, storage).status).toBe('new')

    pinDeviceKey('dev-1', first.publicKeyB64, first.fingerprint, storage)
    expect(checkKeyPin('dev-1', first.publicKeyB64, storage).status).toBe('trusted')

    const changed = checkKeyPin('dev-1', second.publicKeyB64, storage)
    expect(changed.status).toBe('changed')
    expect(changed.previousFingerprint).toBe(first.fingerprint)

    unpinDeviceKey('dev-1', storage)
    expect(checkKeyPin('dev-1', second.publicKeyB64, storage).status).toBe('new')
  })

  it('warns and gates Approve when a previously pinned device key changes', async () => {
    const storage = makeMemoryStorage()
    const oldPair = generateDeviceKeyPair()
    const newPair = generateDeviceKeyPair()
    pinDeviceKey('dev-99', oldPair.publicKeyB64, oldPair.fingerprint, storage)

    const req: DeviceGrantRequest = {
      id: 'dev-99',
      deviceId: 'dev-99',
      deviceUid: 'owner-1',
      name: 'CI Runner',
      kind: 'cli',
      publicKey: newPair.publicKeyB64,
      fingerprint: newPair.fingerprint,
      status: 'pending',
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const onApprove = vi.fn(async () => undefined)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <DeviceGrantsPanel
            uid="owner-1"
            folders={[]}
            initialRequests={[req]}
            pinStorage={storage}
            onApprove={onApprove}
          />
        )
      })

      expect(container.textContent).toContain('Key changed')
      expect(container.textContent).toContain(oldPair.fingerprint)
      expect(container.textContent).toContain(newPair.fingerprint)

      const approveBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Approve')
      ) as HTMLButtonElement
      expect(approveBtn.disabled).toBe(true)

      const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
      await act(async () => {
        checkbox.click()
      })
      expect(approveBtn.disabled).toBe(false)

      await act(async () => {
        approveBtn.click()
      })
      expect(onApprove).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
