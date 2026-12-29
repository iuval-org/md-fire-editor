// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShareDialog } from '../src/components/ShareDialog'
import {
  createFolderKey,
  createNoteKey,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from '../src/lib/encryptedNotes'
import {
  createMemoryPinStore,
  generateAccountKeyPair,
  openFolderGrant,
} from '../src/lib/encryptedSharing'
import { aesKey, randomKey, toB64, type P256KeyPair } from '../src/lib/fmd1'
import {
  createEncryptedNote as appCreateEncryptedNote,
  getFolder,
  grantEncryptedFolderMember,
  importNotes,
  loadMyFolderKeyGrants,
  moveNoteTo,
  renameEncryptedFolder,
  rotateAndRemoveEncryptedFolderMember,
  toNote,
} from '../src/lib/notes'

/** The app's own code, signed in as whoever `session` says, against the real rules. */
const session = vi.hoisted(() => ({
  db: null as unknown,
  uid: '',
  /** Runs once, right after the rotation has listed the notes it will re-wrap. */
  afterListing: null as null | (() => Promise<void>),
}))
vi.mock('../src/firebase', () => ({
  get db() {
    return session.db
  },
  get auth() {
    return { currentUser: { uid: session.uid } }
  },
}))

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>()
  return {
    ...actual,
    getDocsFromServer: async (...args: Parameters<typeof actual.getDocsFromServer>) => {
      const snap = await actual.getDocsFromServer(...args)
      const hook = session.afterListing
      session.afterListing = null
      await hook?.()
      return snap
    },
  }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ANA = 'ana-rot'
const BEN = 'ben-rot'
const CAM = 'cam-rot'
const FOLDER = 'rot-folder'

let env: RulesTestEnvironment
let root: Root | null = null
let umk: CryptoKey
let keys: Record<string, P256KeyPair>

const token = { firebase: { sign_in_provider: 'password' } }

function signIn(uid: string): Firestore {
  session.uid = uid
  session.db = env.authenticatedContext(uid, token).firestore()
  return session.db as Firestore
}

async function folder() {
  return { ...(await getFolder(FOLDER))!, name: 'Shared Secrets' }
}

async function createEncryptedNote(author: string, id: string, fk: CryptoKey, body: string) {
  const db = signIn(author)
  const acl = await folder()
  const { ck, encryptedKey } = await createNoteKey(fk, FOLDER, id)
  const now = serverTimestamp()
  await assertSucceeds(
    setDoc(doc(db, 'notes', id), {
      ownerId: author,
      folderId: FOLDER,
      aclSource: 'folder',
      memberIds: acl.memberIds,
      roles: acl.roles,
      access: acl.access,
      title: '',
      tags: [],
      version: 1,
      encryption: { v: 1 },
      encryptedKey,
      encryptedMeta: await sealNoteMeta(ck, id, { title: id, tags: [] }),
      createdAt: now,
      updatedAt: now,
    })
  )
  const markdown = await sealNoteBody(ck, id, body)
  await assertSucceeds(
    setDoc(doc(db, 'notes', id, 'body', 'main'), {
      markdown,
      bytes: markdown.length,
      version: 1,
      updatedAt: serverTimestamp(),
    })
  )
}

async function readNote(uid: string, id: string, fk: CryptoKey): Promise<string> {
  const db = signIn(uid)
  const note = (await getDoc(doc(db, 'notes', id))).data()!
  const body = (await getDoc(doc(db, 'notes', id, 'body', 'main'))).data()!
  return openNoteBody(await openNoteKey(fk, id, note.encryptedKey), id, body.markdown)
}

async function ownerFolderKey(): Promise<CryptoKey> {
  signIn(ANA)
  return openFolderKey(umk, FOLDER, (await folder()).encryptedKey!)
}

/** Everything a rotation may touch, to prove that a refused one touched nothing. */
async function dump(): Promise<string> {
  let out = ''
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore()
    const parts = [
      (await getDoc(doc(db, 'folders', FOLDER))).data(),
      ...(await getDocs(collection(db, 'folders', FOLDER, 'keyGrants'))).docs.map((d) => d.id),
      ...(await getDocs(collection(db, 'notes'))).docs.map((d) => d.data()),
    ]
    out = JSON.stringify(parts)
  })
  return out
}

const remove = (removedMemberId: string) => async () => {
  signIn(ANA)
  return rotateAndRemoveEncryptedFolderMember({
    folder: await folder(),
    umk,
    removedMemberId,
    pinStore: createMemoryPinStore(),
  })
}

describe('removing a member of an encrypted folder', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'demo-firemd',
      firestore: {
        rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8'),
        host: '127.0.0.1',
        port: 8080,
      },
    })
  })

  beforeEach(async () => {
    await env.clearFirestore()
    umk = await aesKey(randomKey())
    keys = { [BEN]: await generateAccountKeyPair(), [CAM]: await generateAccountKeyPair() }
    for (const uid of [BEN, CAM]) {
      await assertSucceeds(
        setDoc(doc(signIn(uid), 'profiles', uid), {
          name: uid,
          encryptionPublicKey: toB64(keys[uid].publicKey),
          updatedAt: serverTimestamp(),
        })
      )
    }
    const db = signIn(ANA)
    const { fk, encryptedKey } = await createFolderKey(umk, FOLDER)
    const now = serverTimestamp()
    await assertSucceeds(
      setDoc(doc(db, 'folders', FOLDER), {
        ownerId: ANA,
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName: await sealFolderName(fk, FOLDER, 'Shared Secrets'),
        parentId: null,
        tags: [],
        memberIds: [ANA],
        roles: { [ANA]: 'owner' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    )
    for (const uid of [BEN, CAM]) {
      await grantEncryptedFolderMember({
        folder: await folder(),
        umk,
        memberId: uid,
        role: 'editor',
        recipientPublicKey: toB64(keys[uid].publicKey),
        pinStore: createMemoryPinStore(),
      })
    }
    await createEncryptedNote(ANA, 'by-ana', fk, 'written by ana')
    const [grant] = await loadGrants(BEN)
    const opened = await openFolderGrant(keys[BEN], FOLDER, grant)
    await createEncryptedNote(BEN, 'by-ben', opened.fk, 'written by ben')
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = null
  })

  afterAll(async () => {
    await env.cleanup()
  })

  async function loadGrants(uid: string) {
    signIn(uid)
    return loadMyFolderKeyGrants(FOLDER, uid)
  }

  it('from the dialog: notes by every author stay readable, and only for who stays', async () => {
    signIn(ANA)
    const target = await folder()
    let removal: Promise<unknown> | undefined
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => {
      root!.render(
        createElement(ShareDialog, {
          target: {
            kind: 'folder',
            id: FOLDER,
            name: target.name,
            acl: target,
            ownerId: ANA,
            encrypted: true,
          },
          currentUid: ANA,
          onClose: () => undefined,
          onChangeAccess: async () => undefined,
          onAddMember: async () => undefined,
          onSetRole: async () => undefined,
          onRemoveMember: async (uid: string) => {
            removal = remove(uid)()
            await removal
          },
        })
      )
    })
    const button = await vi.waitFor(() => {
      const found = document.body.querySelector<HTMLButtonElement>(`button[aria-label*="${CAM}"]`)
      if (!found) throw new Error('no remove button yet')
      return found
    })
    await act(async () => {
      button.click()
      await removal
    })

    const after = await folder()
    expect(after.epoch).toBe(2)
    expect(after.memberIds).toEqual([ANA, BEN])

    const anaKey = await ownerFolderKey()
    const benGrants = await loadGrants(BEN)
    const benKey = (await openFolderGrant(keys[BEN], FOLDER, benGrants.find((g) => g.epoch === 2)!))
      .fk
    for (const [uid, fk] of [[ANA, anaKey], [BEN, benKey]] as const) {
      expect(await readNote(uid, 'by-ana', fk)).toBe('written by ana')
      expect(await readNote(uid, 'by-ben', fk)).toBe('written by ben')
    }

    const camDb = signIn(CAM)
    await assertFails(getDoc(doc(camDb, 'notes', 'by-ben')))
    await env.withSecurityRulesDisabled(async (ctx) => {
      const ids = (
        await getDocs(collection(ctx.firestore(), 'folders', FOLDER, 'keyGrants'))
      ).docs.map((d) => d.id)
      expect(ids.sort()).toEqual([`1_${BEN}`, `2_${BEN}`])
    })
  })

  it('re-wraps a folder with many notes in the same commit', async () => {
    const fk = await ownerFolderKey()
    for (let i = 0; i < 30; i++) {
      await createEncryptedNote(i % 2 ? ANA : BEN, `many-${i}`, fk, `body ${i}`)
    }
    expect(await remove(CAM)()).toBe(2)
    const next = await ownerFolderKey()
    for (let i = 0; i < 30; i++) expect(await readNote(ANA, `many-${i}`, next)).toBe(`body ${i}`)
  })

  it('changes nothing when the commit is refused', async () => {
    signIn(ANA)
    const stale = await folder()
    await remove(CAM)()
    const before = await dump()
    signIn(ANA)
    // Another tab still holds the folder as it was before the first rotation.
    await assertFails(
      rotateAndRemoveEncryptedFolderMember({
        folder: stale,
        umk,
        removedMemberId: BEN,
        pinStore: createMemoryPinStore(),
      })
    )
    expect(await dump()).toBe(before)
    expect(await readNote(ANA, 'by-ben', await ownerFolderKey())).toBe('written by ben')
  })

  it('refuses to cut off a remaining member with no published key', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', BEN), { name: BEN })
    })
    const before = await dump()
    await expect(remove(CAM)()).rejects.toThrow(`${BEN} has no encryption key`)
    expect(await dump()).toBe(before)
  })

  it('a corrupt note cannot block the removal of its author', async () => {
    const fk = await ownerFolderKey()
    await createEncryptedNote(BEN, 'corrupt', fk, 'x')
    const { encryptedKey } = await createNoteKey(await aesKey(randomKey()), FOLDER, 'corrupt')
    await assertSucceeds(updateDoc(doc(signIn(BEN), 'notes', 'corrupt'), { encryptedKey }))
    expect(await remove(BEN)()).toBe(2)
    expect(await readNote(ANA, 'by-ben', await ownerFolderKey())).toBe('written by ben')
  })

  async function memberKey(uid: string, epoch: number): Promise<CryptoKey> {
    const grant = (await loadGrants(uid)).find((g) => g.epoch === epoch)!
    return (await openFolderGrant(keys[uid], FOLDER, grant)).fk
  }

  it('refuses a note wrapped under a key the removed member still holds', async () => {
    const oldKey = await memberKey(BEN, 1)
    await remove(CAM)()

    // Ben's client already has the new folder document but not the new key yet.
    signIn(BEN)
    await expect(appCreateEncryptedNote(BEN, await folder(), oldKey, 'late')).rejects.toThrow()
    expect(await dump()).not.toContain('"late"')

    const newKey = await memberKey(BEN, 2)
    signIn(BEN)
    await appCreateEncryptedNote(BEN, await folder(), newKey, 'fresh')
    const db = signIn(BEN)
    const { encryptedKey } = (await getDoc(doc(db, 'notes', 'fresh'))).data()!
    await expect(openNoteKey(oldKey, 'fresh', encryptedKey)).rejects.toThrow()
    await openNoteKey(newKey, 'fresh', encryptedKey)
  })

  it('refuses a stale folder and key even when the member list matches again', async () => {
    const oldKey = await memberKey(BEN, 1)
    const stale = await folder()
    await remove(CAM)()
    signIn(ANA)
    await grantEncryptedFolderMember({
      folder: await folder(),
      umk,
      memberId: CAM,
      role: 'editor',
      recipientPublicKey: toB64(keys[CAM].publicKey),
      pinStore: createMemoryPinStore(),
    })
    signIn(BEN)
    await expect(appCreateEncryptedNote(BEN, stale, oldKey, 'late')).rejects.toThrow()

    signIn(ANA)
    const input = { folder: stale, title: 'late', markdown: 'late', tags: [] }
    expect(await importNotes(ANA, [input], { umk })).toEqual({ created: [], failed: 1 })
    const current = { ...input, folder: await folder() }
    const { created, failed } = await importNotes(ANA, [current, current], { umk })
    expect([created.length, failed]).toEqual([2, 0])
    expect(await readNote(ANA, created[1], await ownerFolderKey())).toBe('late')
  })

  it('refuses a folder name sealed with the old key', async () => {
    const oldKey = await memberKey(BEN, 1)
    await remove(CAM)()
    signIn(BEN)
    await expect(renameEncryptedFolder(await folder(), 'Renamed', oldKey)).rejects.toThrow()
    const newKey = await memberKey(BEN, 2)
    signIn(BEN)
    await renameEncryptedFolder(await folder(), 'Renamed', newKey)
    const { encryptedName } = await folder()
    expect(await openFolderName(newKey, FOLDER, encryptedName!)).toBe('Renamed')
  })

  it('re-wraps a note created while the rotation was running', async () => {
    const oldKey = await memberKey(BEN, 1)
    session.afterListing = async () => {
      signIn(BEN)
      await appCreateEncryptedNote(BEN, await folder(), oldKey, 'during')
      signIn(ANA)
    }
    expect(await remove(CAM)()).toBe(2)
    expect(session.afterListing).toBeNull()
    expect(await readNote(ANA, 'during', await ownerFolderKey())).toBe('')
    expect(await readNote(BEN, 'during', await memberKey(BEN, 2))).toBe('')
    const { encryptedKey } = (await getDoc(doc(signIn(ANA), 'notes', 'during'))).data()!
    await expect(openNoteKey(oldKey, 'during', encryptedKey)).rejects.toThrow()
  })

  it('does not move an encrypted note away from the key that opens it', async () => {
    const db = signIn(ANA)
    const note = toNote('by-ana', (await getDoc(doc(db, 'notes', 'by-ana'))).data()!)
    const before = await dump()
    await expect(moveNoteTo(note, null)).rejects.toThrow('encrypted note')
    expect(await dump()).toBe(before)
  })

  it('lets only the folder owner re-wrap, and only the key', async () => {
    const { encryptedKey } = await createNoteKey(await aesKey(randomKey()), FOLDER, 'x')
    await assertFails(updateDoc(doc(signIn(BEN), 'notes', 'by-ana'), { encryptedKey }))
    await assertFails(
      updateDoc(doc(signIn(ANA), 'notes', 'by-ben'), { encryptedKey, ownerId: ANA })
    )
    await assertFails(updateDoc(doc(signIn(ANA), 'folders', FOLDER), { encryptedKey }))
  })
})
