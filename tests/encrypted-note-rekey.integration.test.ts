// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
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
  type Firestore,
} from 'firebase/firestore'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { sha256Hex } from '../src/lib/collab/encoding'
import {
  createFolderKey,
  createNoteCipher,
  createNoteKey,
  folderKeyId,
  needsNoteRekey,
  noteEpochFromEnvelope,
  NoteKeyring,
  openFolderKey,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from '../src/lib/encryptedNotes'
import {
  createMemoryPinStore,
  generateAccountKeyPair,
  openFolderGrant,
} from '../src/lib/encryptedSharing'
import { aesKey, fromB64, peekKeyId, randomKey, toB64, type P256KeyPair } from '../src/lib/fmd1'
import {
  deleteFolder,
  getFolder,
  grantEncryptedFolderMember,
  loadMyFolderKeyGrants,
  moveEncryptedNote,
  rekeyEncryptedNote,
  rotateAndRemoveEncryptedFolderMember,
  toNote,
} from '../src/lib/notes'

const session = vi.hoisted(() => ({
  db: null as unknown,
  uid: '',
}))

vi.mock('../src/firebase', () => ({
  get db() {
    return session.db
  },
  get auth() {
    return { currentUser: { uid: session.uid } }
  },
}))

const ANA = 'ana-rekey'
const BEN = 'ben-rekey'
const CAM = 'cam-rekey'
const FOLDER_A = 'rekey-folder-a'
const FOLDER_B = 'rekey-folder-b'
const FOLDER_PLAIN = 'plain-folder'

const token = { firebase: { sign_in_provider: 'password' } }

let env: RulesTestEnvironment
let anaUmk: CryptoKey
let benUmk: CryptoKey
let keys: Record<string, P256KeyPair>

function signIn(uid: string): Firestore {
  session.uid = uid
  session.db = env.authenticatedContext(uid, token).firestore()
  return session.db as Firestore
}

async function seedEncryptedFolder(owner: string, umk: CryptoKey, id: string, name: string) {
  const db = signIn(owner)
  const { fk, encryptedKey } = await createFolderKey(umk, id)
  const now = serverTimestamp()
  await assertSucceeds(
    setDoc(doc(db, 'folders', id), {
      ownerId: owner,
      name: '',
      encryption: { v: 1 },
      encryptedKey,
      encryptedName: await sealFolderName(fk, id, name),
      parentId: null,
      tags: [],
      memberIds: [owner],
      roles: { [owner]: 'owner' },
      access: 'restricted',
      createdAt: now,
      updatedAt: now,
    })
  )
  return fk
}

async function seedEncryptedNoteWithCollab(
  author: string,
  folderId: string,
  fk: CryptoKey,
  noteId: string,
  title: string,
  body: string,
  collabInitial: string,
  collabUpdate: string
) {
  const db = signIn(author)
  const folder = (await getFolder(folderId))!
  const { ck, encryptedKey } = await createNoteKey(fk, folderId, noteId, folder.epoch ?? 1)
  const now = serverTimestamp()

  await assertSucceeds(
    setDoc(doc(db, 'notes', noteId), {
      ownerId: author,
      folderId,
      aclSource: 'folder',
      memberIds: folder.memberIds,
      roles: folder.roles,
      access: folder.access,
      title: '',
      tags: [],
      version: 1,
      encryption: { v: 1 },
      encryptedKey,
      encryptedMeta: await sealNoteMeta(ck, noteId, { title, tags: ['secret'] }),
      keyEpoch: folder.epoch ?? 1,
      createdAt: now,
      updatedAt: now,
    })
  )
  const sealedBody = await sealNoteBody(ck, noteId, body)
  await assertSucceeds(
    setDoc(doc(db, 'notes', noteId, 'body', 'main'), {
      markdown: sealedBody,
      bytes: sealedBody.length,
      version: 1,
      updatedAt: serverTimestamp(),
    })
  )

  const cipher = createNoteCipher(ck, noteId, 1)
  const ydoc = new Y.Doc()
  ydoc.getText('body').insert(0, collabInitial)
  const svBefore = Y.encodeStateVector(ydoc)
  const sealedSnap = await cipher.sealSnapshot(Y.encodeStateAsUpdate(ydoc))
  await assertSucceeds(
    setDoc(doc(db, 'notes', noteId, 'collab', 'manifest'), {
      epoch: 1,
      snapshot: toB64(sealedSnap),
      stateVector: '',
      jid: 1,
      bytes: sealedSnap.byteLength,
      clientId: ydoc.clientID,
      updatedAt: serverTimestamp(),
    })
  )

  ydoc.getText('body').insert(ydoc.getText('body').length, collabUpdate)
  const delta = Y.encodeStateAsUpdate(ydoc, svBefore)
  const sealedUpdate = await cipher.sealUpdate(delta)
  await assertSucceeds(
    setDoc(doc(db, 'notes', noteId, 'updates', 'u1'), {
      v: 1,
      jid: 2,
      hash: await sha256Hex(sealedUpdate),
      bytes: sealedUpdate.byteLength,
      data: toB64(sealedUpdate),
      clientId: ydoc.clientID,
      createdAt: serverTimestamp(),
    })
  )
  ydoc.destroy()
  return { ck, svBefore }
}

async function readCollabText(uid: string, noteId: string, ckOrRing: CryptoKey | NoteKeyring) {
  const db = signIn(uid)
  const cipher = createNoteCipher(ckOrRing, noteId)
  const ydoc = new Y.Doc()
  const manifestSnap = await getDoc(doc(db, 'notes', noteId, 'collab', 'manifest'))
  if (manifestSnap.exists()) {
    const plain = await cipher.openSnapshot(fromB64(manifestSnap.data().snapshot))
    Y.applyUpdate(ydoc, plain)
  }
  const updatesSnap = await getDocs(collection(db, 'notes', noteId, 'updates'))
  for (const d of updatesSnap.docs) {
    const plain = await cipher.openUpdate(fromB64(d.data().data))
    Y.applyUpdate(ydoc, plain)
  }
  const text = ydoc.getText('body').toString()
  ydoc.destroy()
  return { text, updateCount: updatesSnap.size }
}

describe('fresh note keys on rotation, move, and folder delete (#104)', () => {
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
    anaUmk = await aesKey(randomKey())
    benUmk = await aesKey(randomKey())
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
    await seedEncryptedFolder(ANA, anaUmk, FOLDER_A, 'Folder A')
    await seedEncryptedFolder(ANA, anaUmk, FOLDER_B, 'Folder B')
    await assertSucceeds(
      setDoc(doc(signIn(ANA), 'folders', FOLDER_PLAIN), {
        ownerId: ANA,
        name: 'Plain',
        parentId: null,
        tags: [],
        memberIds: [ANA],
        roles: { [ANA]: 'owner' },
        access: 'restricted',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    )
    for (const uid of [BEN, CAM]) {
      signIn(ANA)
      await grantEncryptedFolderMember({
        folder: { ...(await getFolder(FOLDER_A))!, name: 'Folder A' },
        umk: anaUmk,
        memberId: uid,
        role: 'editor',
        recipientPublicKey: toB64(keys[uid].publicKey),
        pinStore: createMemoryPinStore(),
      })
    }
  })

  afterAll(async () => {
    await env.cleanup()
  })

  it('re-keys an existing note (including Yjs collab data) on first save after rotation', async () => {
    signIn(ANA)
    const fk1 = await openFolderKey(anaUmk, FOLDER_A, (await getFolder(FOLDER_A))!.encryptedKey!)
    const { ck: oldCk } = await seedEncryptedNoteWithCollab(
      ANA,
      FOLDER_A,
      fk1,
      'note-rot',
      'Before',
      'old body',
      'hello ',
      'world'
    )

    // Remove CAM -> rotates FOLDER_A to epoch 2 (note CK is only re-wrapped, not replaced yet).
    signIn(ANA)
    const nextEpoch = await rotateAndRemoveEncryptedFolderMember({
      folder: { ...(await getFolder(FOLDER_A))!, name: 'Folder A' },
      umk: anaUmk,
      removedMemberId: CAM,
      pinStore: createMemoryPinStore(),
    })
    expect(nextEpoch).toBe(2)

    // Editor BEN detects the note needs re-keying and saves with a fresh CK under real rules.
    signIn(BEN)
    const benGrants = await loadMyFolderKeyGrants(FOLDER_A, BEN)
    const benFk2 = (await openFolderGrant(keys[BEN], FOLDER_A, benGrants.find((g) => g.epoch === 2)!)).fk
    const folder2 = (await getFolder(FOLDER_A))!
    const noteBefore = toNote('note-rot', (await getDoc(doc(signIn(BEN), 'notes', 'note-rot'))).data()!)
    expect(needsNoteRekey(noteBefore, folder2)).toBe(true)

    const result = await rekeyEncryptedNote({
      note: noteBefore,
      oldCk,
      wrapperKey: benFk2,
      wrapperKeyId: folderKeyId(FOLDER_A, 2),
      keyEpoch: 2,
      patch: {
        title: 'After Removal',
        markdown: 'secret written after removal',
        tags: ['post-rotation'],
        version: noteBefore.version + 1,
      },
    })
    expect(result.noteEpoch).toBe(2)
    expect(result.keyEpoch).toBe(2)

    // Verify old CK (held by removed member CAM) cannot decrypt ANY post-rotation ciphertext.
    const noteAfter = toNote('note-rot', (await getDoc(doc(signIn(ANA), 'notes', 'note-rot'))).data()!)
    expect(needsNoteRekey(noteAfter, folder2)).toBe(false)
    const bodyAfter = (await getDoc(doc(signIn(ANA), 'notes', 'note-rot', 'body', 'main'))).data()!
    const manifestAfter = (await getDoc(doc(signIn(ANA), 'notes', 'note-rot', 'collab', 'manifest'))).data()!

    await expect(openNoteMeta(oldCk, 'note-rot', noteAfter.encryptedMeta!)).rejects.toThrow()
    await expect(openNoteBody(oldCk, 'note-rot', bodyAfter.markdown)).rejects.toThrow()
    await expect(
      createNoteCipher(oldCk, 'note-rot').openSnapshot(fromB64(manifestAfter.snapshot))
    ).rejects.toThrow()

    // Remaining member ANA can decrypt everything with the new CK from fk2.
    const anaFk2 = await openFolderKey(anaUmk, FOLDER_A, folder2.encryptedKey!)
    const newCk = await openNoteKey(anaFk2, 'note-rot', noteAfter.encryptedKey!)
    expect(await openNoteMeta(newCk, 'note-rot', noteAfter.encryptedMeta!)).toEqual({
      title: 'After Removal',
      tags: ['post-rotation'],
    })
    expect(await openNoteBody(newCk, 'note-rot', bodyAfter.markdown)).toBe('secret written after removal')
    const collab = await readCollabText(ANA, 'note-rot', newCk)
    expect(collab.text).toBe('hello world')
    expect(collab.updateCount).toBe(0) // old update was folded and deleted
  })

  it('preserves a concurrent edit written under the old CK during re-key via NoteKeyring', async () => {
    signIn(ANA)
    const fk1 = await openFolderKey(anaUmk, FOLDER_A, (await getFolder(FOLDER_A))!.encryptedKey!)
    const { ck: oldCk } = await seedEncryptedNoteWithCollab(
      ANA,
      FOLDER_A,
      fk1,
      'note-conc',
      'Shared',
      'base',
      'base ',
      'u1 '
    )

    // Re-key the note (folds u1 into epoch 2 snapshot and deletes u1).
    const noteBefore = toNote('note-conc', (await getDoc(doc(signIn(ANA), 'notes', 'note-conc'))).data()!)
    const rekeyed = await rekeyEncryptedNote({
      note: noteBefore,
      oldCk,
      wrapperKey: fk1,
      wrapperKeyId: folderKeyId(FOLDER_A, 1),
      keyEpoch: 1,
    })

    // Simulate another open client whose in-flight update sealed with oldCk arrives after the read.
    const peerDoc = new Y.Doc()
    peerDoc.getText('body').insert(0, 'peer-edit ')
    const peerCipher = createNoteCipher(oldCk, 'note-conc', 1)
    const peerSealed = await peerCipher.sealUpdate(Y.encodeStateAsUpdate(peerDoc))
    await assertSucceeds(
      setDoc(doc(signIn(BEN), 'notes', 'note-conc', 'updates', 'u-peer'), {
        v: 1,
        jid: 3,
        hash: await sha256Hex(peerSealed),
        bytes: peerSealed.byteLength,
        data: toB64(peerSealed),
        clientId: peerDoc.clientID,
        createdAt: serverTimestamp(),
      })
    )
    peerDoc.destroy()

    // Reader holding NoteKeyring (epoch 1 + epoch 2) reads BOTH the new snapshot AND the peer edit.
    const ring = new NoteKeyring({ epoch: 1, key: oldCk })
    ring.add(rekeyed.noteEpoch, rekeyed.ck)
    const collab = await readCollabText(ANA, 'note-conc', ring)
    expect(collab.text).toContain('base u1 ')
    expect(collab.text).toContain('peer-edit ')
    expect(collab.updateCount).toBe(1)
  })

  it('moves an encrypted note to another encrypted folder with a fresh CK', async () => {
    signIn(ANA)
    const fkA = await openFolderKey(anaUmk, FOLDER_A, (await getFolder(FOLDER_A))!.encryptedKey!)
    const fkB = await openFolderKey(anaUmk, FOLDER_B, (await getFolder(FOLDER_B))!.encryptedKey!)
    const { ck: oldCk } = await seedEncryptedNoteWithCollab(
      ANA,
      FOLDER_A,
      fkA,
      'note-move-f',
      'Move Me',
      'body moved',
      'collab ',
      'moved'
    )

    const note = toNote('note-move-f', (await getDoc(doc(signIn(ANA), 'notes', 'note-move-f'))).data()!)
    const targetB = (await getFolder(FOLDER_B))!
    await moveEncryptedNote({ note, oldCk, target: targetB, wrapperKey: fkB })

    const moved = toNote('note-move-f', (await getDoc(doc(signIn(ANA), 'notes', 'note-move-f'))).data()!)
    expect(moved.folderId).toBe(FOLDER_B)
    expect(moved.aclSource).toBe('folder')
    expect(peekKeyId(fromB64(moved.encryptedKey!))).toBe(folderKeyId(FOLDER_B, 1))
    expect(noteEpochFromEnvelope(moved.encryptedMeta!)).toBe(2)

    const bodyAfter = (await getDoc(doc(signIn(ANA), 'notes', 'note-move-f', 'body', 'main'))).data()!
    await expect(openNoteMeta(oldCk, 'note-move-f', moved.encryptedMeta!)).rejects.toThrow()
    await expect(openNoteBody(oldCk, 'note-move-f', bodyAfter.markdown)).rejects.toThrow()

    const newCk = await openNoteKey(fkB, 'note-move-f', moved.encryptedKey!)
    expect(await openNoteMeta(newCk, 'note-move-f', moved.encryptedMeta!)).toEqual({
      title: 'Move Me',
      tags: ['secret'],
    })
    expect(await openNoteBody(newCk, 'note-move-f', bodyAfter.markdown)).toBe('body moved')
    expect((await readCollabText(ANA, 'note-move-f', newCk)).text).toBe('collab moved')
  })

  it('moves an encrypted note to root wrapped under UMK and refuses unencrypted folder target', async () => {
    signIn(ANA)
    const fkA = await openFolderKey(anaUmk, FOLDER_A, (await getFolder(FOLDER_A))!.encryptedKey!)
    const { ck: oldCk } = await seedEncryptedNoteWithCollab(
      ANA,
      FOLDER_A,
      fkA,
      'note-move-root',
      'Root Note',
      'at root',
      'root ',
      'collab'
    )

    const note = toNote('note-move-root', (await getDoc(doc(signIn(ANA), 'notes', 'note-move-root'))).data()!)
    const plainTarget = (await getFolder(FOLDER_PLAIN))!
    await expect(
      moveEncryptedNote({ note, oldCk, target: plainTarget, wrapperKey: anaUmk })
    ).rejects.toThrow('unencrypted folder')

    await moveEncryptedNote({ note, oldCk, target: null, wrapperKey: anaUmk })

    const moved = toNote('note-move-root', (await getDoc(doc(signIn(ANA), 'notes', 'note-move-root'))).data()!)
    expect(moved.folderId).toBeNull()
    expect(moved.aclSource).toBe('own')
    expect(moved.memberIds).toEqual([ANA])
    expect(peekKeyId(fromB64(moved.encryptedKey!))).toBe('umk')

    const bodyAfter = (await getDoc(doc(signIn(ANA), 'notes', 'note-move-root', 'body', 'main'))).data()!
    await expect(openNoteBody(oldCk, 'note-move-root', bodyAfter.markdown)).rejects.toThrow()

    const rootCk = await openNoteKey(anaUmk, 'note-move-root', moved.encryptedKey!)
    expect(await openNoteBody(rootCk, 'note-move-root', bodyAfter.markdown)).toBe('at root')
    expect((await readCollabText(ANA, 'note-move-root', rootCk)).text).toBe('root collab')
  })

  it('deletes an encrypted folder by re-keying owner notes to root under UMK', async () => {
    signIn(ANA)
    const fkA = await openFolderKey(anaUmk, FOLDER_A, (await getFolder(FOLDER_A))!.encryptedKey!)
    const { ck: oldCk } = await seedEncryptedNoteWithCollab(
      ANA,
      FOLDER_A,
      fkA,
      'note-del',
      'Survives Delete',
      'still readable',
      'keep ',
      'me'
    )

    // Without UMK, delete is refused and folder stays intact.
    await expect(deleteFolder(FOLDER_A)).rejects.toThrow('encryption key is required')
    expect(await getFolder(FOLDER_A)).not.toBeNull()

    // With UMK, owner's note is re-keyed under UMK and moved to root, then folder is deleted.
    await deleteFolder(FOLDER_A, { umk: anaUmk })
    await env.withSecurityRulesDisabled(async (ctx) => {
      const snap = await getDoc(doc(ctx.firestore(), 'folders', FOLDER_A))
      expect(snap.exists()).toBe(false)
    })

    const detached = toNote('note-del', (await getDoc(doc(signIn(ANA), 'notes', 'note-del'))).data()!)
    expect(detached.folderId).toBeNull()
    expect(detached.aclSource).toBe('own')
    expect(peekKeyId(fromB64(detached.encryptedKey!))).toBe('umk')

    const bodyAfter = (await getDoc(doc(signIn(ANA), 'notes', 'note-del', 'body', 'main'))).data()!
    await expect(openNoteBody(oldCk, 'note-del', bodyAfter.markdown)).rejects.toThrow()

    const newCk = await openNoteKey(anaUmk, 'note-del', detached.encryptedKey!)
    expect(await openNoteMeta(newCk, 'note-del', detached.encryptedMeta!)).toEqual({
      title: 'Survives Delete',
      tags: ['secret'],
    })
    expect(await openNoteBody(newCk, 'note-del', bodyAfter.markdown)).toBe('still readable')
    expect((await readCollabText(ANA, 'note-del', newCk)).text).toBe('keep me')
  })

  it('refuses to delete an encrypted folder containing another member encrypted note', async () => {
    signIn(ANA)
    const benGrants = await loadMyFolderKeyGrants(FOLDER_A, BEN)
    const benFk = (await openFolderGrant(keys[BEN], FOLDER_A, benGrants[0])).fk
    await seedEncryptedNoteWithCollab(
      BEN,
      FOLDER_A,
      benFk,
      'note-by-ben',
      'Bens Note',
      'belongs to ben',
      'ben ',
      'text'
    )

    signIn(ANA)
    await expect(deleteFolder(FOLDER_A, { umk: anaUmk })).rejects.toThrow()
    // Folder and Ben's note remain intact and readable.
    expect(await getFolder(FOLDER_A)).not.toBeNull()
    const noteSnap = await getDoc(doc(signIn(BEN), 'notes', 'note-by-ben'))
    expect(noteSnap.data()?.folderId).toBe(FOLDER_A)
    const benCk = await openNoteKey(benFk, 'note-by-ben', noteSnap.data()!.encryptedKey)
    const bodySnap = await getDoc(doc(signIn(BEN), 'notes', 'note-by-ben', 'body', 'main'))
    expect(await openNoteBody(benCk, 'note-by-ben', bodySnap.data()!.markdown)).toBe('belongs to ben')
    void benUmk
  })
})
