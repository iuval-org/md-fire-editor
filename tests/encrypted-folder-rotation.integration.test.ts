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
  getFolder,
  grantEncryptedFolderMember,
  loadMyFolderKeyGrants,
  rotateAndRemoveEncryptedFolderMember,
} from '../src/lib/notes'

/** The app's own code, signed in as whoever `session` says, against the real rules. */
const session = vi.hoisted(() => ({ db: null as unknown, uid: '' }))
vi.mock('../src/firebase', () => ({
  get db() {
    return session.db
  },
  get auth() {
    return { currentUser: { uid: session.uid } }
  },
}))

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

  it('lets only the folder owner re-wrap, and only the key', async () => {
    const { encryptedKey } = await createNoteKey(await aesKey(randomKey()), FOLDER, 'x')
    await assertFails(updateDoc(doc(signIn(BEN), 'notes', 'by-ana'), { encryptedKey }))
    await assertFails(
      updateDoc(doc(signIn(ANA), 'notes', 'by-ben'), { encryptedKey, ownerId: ANA })
    )
    await assertFails(updateDoc(doc(signIn(ANA), 'folders', FOLDER), { encryptedKey }))
  })
})
