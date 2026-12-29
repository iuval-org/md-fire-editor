// @vitest-environment jsdom
import { act, type ReactElement } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShareDialog, type ShareTarget } from '../src/components/ShareDialog'
import {
  createMemoryPinStore,
  generateAccountKeyPair,
  grantFolderKey,
  parseShareLinkKey,
  unwrapAccountPrivateKey,
} from '../src/lib/encryptedSharing'
import {
  createFolderKey,
  createNoteKey,
  openNoteKey,
  rewrapNoteKey,
} from '../src/lib/encryptedNotes'
import { ensureAccountKeyPair, setupEncryption, type KeyringBackend } from '../src/lib/encryption'
import { aesKey, randomKey, toB64, type Keyring } from '../src/lib/fmd1'

const mockLookupByEmail = vi.fn()
const mockGetProfilePublicKey = vi.fn()

vi.mock('../src/lib/directory', () => ({
  getProfileName: vi.fn(async (uid: string) => uid),
  getProfilePublicKey: (...args: unknown[]) => mockGetProfilePublicKey(...args),
  lookupByEmail: (...args: unknown[]) => mockLookupByEmail(...args),
  publishPublicKey: vi.fn(async () => undefined),
}))

let roots: Root[] = []
let host: HTMLDivElement | null = null

function renderInto(element: ReactElement): HTMLElement {
  if (!host) {
    host = document.createElement('div')
    document.body.appendChild(host)
  }
  const root = createRoot(host)
  roots.push(root)
  act(() => {
    root.render(element)
  })
  // Modal renders through a portal into document.body.
  return document.body
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text)
  )
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

afterEach(() => {
  act(() => {
    for (const root of roots) root.unmount()
  })
  roots = []
  host?.remove()
  host = null
  mockLookupByEmail.mockReset()
  mockGetProfilePublicKey.mockReset()
})

const ENCRYPTED_FOLDER_TARGET: ShareTarget = {
  kind: 'folder',
  id: 'enc-folder-1',
  name: 'Shared Secrets',
  acl: { memberIds: ['alice'], roles: { alice: 'owner' }, access: 'restricted' },
  ownerId: 'alice',
  encrypted: true,
}

describe('ShareDialog encrypted folder sharing', () => {
  it('passes publicKey to onAddMember and defers TOFU pin until write succeeds', async () => {
    const bobKeys = await generateAccountKeyPair()
    const bobPub = toB64(bobKeys.publicKey)
    const pinStore = createMemoryPinStore()
    mockLookupByEmail.mockResolvedValue({ uid: 'bob', name: 'Bob' })
    mockGetProfilePublicKey.mockResolvedValue(bobPub)

    const onAddMember = vi
      .fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(undefined)

    const el = renderInto(
      <ShareDialog
        target={ENCRYPTED_FOLDER_TARGET}
        pinStore={pinStore}
        currentUid="alice"
        onChangeAccess={async () => undefined}
        onAddMember={onAddMember}
        onSetRole={async () => undefined}
        onRemoveMember={async () => undefined}
        onClose={() => undefined}
      />
    )

    const emailInput = el.querySelector('input[type="email"]') as HTMLInputElement
    act(() => {
      setInputValue(emailInput, 'bob@example.com')
    })

    // First attempt fails -> pin must NOT be stored yet
    const addBtn = findButton(el, 'Add')!
    await act(async () => {
      addBtn.click()
      await Promise.resolve()
    })
    await flush()

    expect(onAddMember).toHaveBeenCalledWith('bob', 'editor', { publicKey: bobPub })
    expect(pinStore.get('bob')).toBeNull()

    // Retry succeeds -> pin is now stored
    await act(async () => {
      addBtn.click()
      await Promise.resolve()
    })
    await flush()

    expect(onAddMember).toHaveBeenCalledTimes(2)
    expect(pinStore.get('bob')).toBe(bobPub)
  })

  it('warns on changed key and preserves old pin if confirmed grant write fails', async () => {
    const bobOld = await generateAccountKeyPair()
    const bobNew = await generateAccountKeyPair()
    const bobOldPub = toB64(bobOld.publicKey)
    const bobNewPub = toB64(bobNew.publicKey)
    const pinStore = createMemoryPinStore({ bob: bobOldPub })

    mockLookupByEmail.mockResolvedValue({ uid: 'bob', name: 'Bob' })
    mockGetProfilePublicKey.mockResolvedValue(bobNewPub)

    const onAddMember = vi
      .fn()
      .mockRejectedValueOnce(new Error('rules denied'))
      .mockResolvedValueOnce(undefined)

    const el = renderInto(
      <ShareDialog
        target={ENCRYPTED_FOLDER_TARGET}
        pinStore={pinStore}
        currentUid="alice"
        onChangeAccess={async () => undefined}
        onAddMember={onAddMember}
        onSetRole={async () => undefined}
        onRemoveMember={async () => undefined}
        onClose={() => undefined}
      />
    )

    const emailInput = el.querySelector('input[type="email"]') as HTMLInputElement
    act(() => {
      setInputValue(emailInput, 'bob@example.com')
    })

    await act(async () => {
      findButton(el, 'Add')!.click()
      await Promise.resolve()
    })
    await flush()

    // Warning alert shown; onAddMember has NOT been called yet; pin unchanged
    expect(el.querySelector('[role="alert"]')).not.toBeNull()
    expect(onAddMember).not.toHaveBeenCalled()
    expect(pinStore.get('bob')).toBe(bobOldPub)

    // Confirm while backend fails -> pin MUST stay bobOldPub so retry still warns
    const trustBtn = el.querySelector('[role="alert"] button:last-child') as HTMLButtonElement
    await act(async () => {
      trustBtn.click()
      await Promise.resolve()
    })
    await flush()

    expect(onAddMember).toHaveBeenCalledWith('bob', 'editor', {
      acceptChangedKey: true,
      publicKey: bobNewPub,
    })
    expect(pinStore.get('bob')).toBe(bobOldPub)
    expect(el.querySelector('[role="alert"]')).not.toBeNull()

    // Confirm succeeds -> pin now updates to bobNewPub and warning closes
    await act(async () => {
      trustBtn.click()
      await Promise.resolve()
    })
    await flush()

    expect(pinStore.get('bob')).toBe(bobNewPub)
    expect(el.querySelector('[role="alert"]')).toBeNull()
  })

  it('produces a fragment-only share link when shareKey is supplied for a note', () => {
    const noteKey = randomKey()
    const el = renderInto(
      <ShareDialog
        target={{
          kind: 'note',
          id: 'enc-note-42',
          name: 'Encrypted Note',
          acl: { memberIds: ['alice'], roles: { alice: 'owner' }, access: 'link-view' },
          ownerId: 'alice',
          encrypted: true,
          shareKey: noteKey,
        }}
        currentUid="alice"
        onChangeAccess={async () => undefined}
        onAddMember={async () => undefined}
        onSetRole={async () => undefined}
        onRemoveMember={async () => undefined}
        onClose={() => undefined}
      />
    )

    const linkInput = el.querySelector('input[readonly]') as HTMLInputElement
    expect(linkInput).not.toBeNull()
    const parsed = new URL(linkInput.value)
    expect(parsed.searchParams.get('note')).toBe('enc-note-42')
    expect(parsed.search).not.toContain('k=')
    const extracted = parseShareLinkKey(parsed.hash)
    expect(extracted).not.toBeNull()
    expect(toB64(extracted!)).toBe(toB64(noteKey))
  })
})

describe('account keypair setup and deferred grant pinning', () => {
  it('generates, wraps, and publishes account keypair during setupEncryption and migrates legacy keyrings', async () => {
    let stored: Keyring | null = null
    const backend: KeyringBackend = {
      load: async () => stored,
      save: async (_uid, kr) => {
        stored = kr
      },
    }
    const published: Array<{ uid: string; pub: string }> = []
    const publishKey = async (uid: string, pub: string) => {
      published.push({ uid, pub })
    }

    const { keyring, key, accountKeyPair } = await setupEncryption(
      'alice',
      'correct horse battery staple',
      randomKey(),
      backend,
      { iterations: 1000, publishKey }
    )

    expect(keyring.accountKey).toBeDefined()
    expect(published).toHaveLength(1)
    expect(published[0]).toEqual({ uid: 'alice', pub: keyring.accountKey!.publicKey })

    const unwrapped = await unwrapAccountPrivateKey(
      key,
      keyring.accountKey!.publicKey,
      keyring.accountKey!.wrappedPrivateKey
    )
    expect(toB64(unwrapped.publicKey)).toBe(toB64(accountKeyPair.publicKey))
    expect(toB64(unwrapped.privateKey)).toBe(toB64(accountKeyPair.privateKey))

    // Simulate legacy keyring without accountKey
    stored = { v: 1, kdf: keyring.kdf, umk: keyring.umk }
    published.length = 0
    const migrated = await ensureAccountKeyPair('alice', key, backend, { publishKey })
    expect(stored.accountKey).toBeDefined()
    expect(published).toHaveLength(1)
    expect(published[0].pub).toBe(toB64(migrated.publicKey))
  })

  it('grantFolderKey with deferPin does not mutate pinStore, and rewrapNoteKey moves CK to rotated FK', async () => {
    const pins = createMemoryPinStore()
    const bob = await generateAccountKeyPair()
    const bobPub = toB64(bob.publicKey)
    const fkRaw = randomKey()

    const grant = await grantFolderKey(fkRaw, 'f1', 1, 'bob', bobPub, pins, { deferPin: true })
    expect(grant.epoch).toBe(1)
    expect(pins.get('bob')).toBeNull()

    const umk = await aesKey(randomKey())
    const { fk: oldFk } = await createFolderKey(umk, 'f1')
    const { fk: newFk } = await createFolderKey(umk, 'f1')
    const { ck, encryptedKey } = await createNoteKey(oldFk, 'f1', 'n1', 1)

    const rewrapped = await rewrapNoteKey(oldFk, newFk, 'f1', 2, 'n1', encryptedKey)
    // Old FK cannot open the re-wrapped CK envelope; new FK opens the exact same CK
    await expect(openNoteKey(oldFk, 'n1', rewrapped)).rejects.toThrow()
    const openedCk = await openNoteKey(newFk, 'n1', rewrapped)
    expect(openedCk).toBeDefined()
    expect(ck).toBeDefined()
  })
})
