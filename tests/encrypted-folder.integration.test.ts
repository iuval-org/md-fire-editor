import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
  writeBatch,
} from 'firebase/firestore'
import * as Y from 'yjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  createFolderKey,
  createNoteCipher,
  createNoteKey,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from '../src/lib/encryptedNotes'
import { base64ToBytes, bytesToBase64, sha256Hex } from '../src/lib/collab/encoding'
import { aesKey, randomKey } from '../src/lib/fmd1'

const PROJECT_ID = 'demo-firemd'
const RULES = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')

const ALICE = { uid: 'alice-enc', token: { firebase: { sign_in_provider: 'password' } } }
const BOB = { uid: 'bob-enc', token: { firebase: { sign_in_provider: 'password' } } }

describe('encrypted folders emulator acceptance (#70)', () => {
  let env: RulesTestEnvironment

  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules: RULES },
    })
  })

  beforeEach(async () => {
    await env.clearFirestore()
  })

  afterAll(async () => {
    await env.cleanup()
  })

  it('rejects malformed or shared encrypted folders', async () => {
    const db = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const umk = await aesKey(randomKey())
    const { fk, encryptedKey } = await createFolderKey(umk, 'bad-f')
    const encryptedName = await sealFolderName(fk, 'bad-f', 'Secret')
    const now = serverTimestamp()

    // Non-empty plaintext name
    await assertFails(
      setDoc(doc(db, 'folders', 'bad-1'), {
        ownerId: ALICE.uid,
        name: 'Secret',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    )

    // Sharing disallowed on private encrypted folders
    await assertFails(
      setDoc(doc(db, 'folders', 'bad-2'), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'link-view',
        createdAt: now,
        updatedAt: now,
      })
    )

    // Missing encryptedKey
    await assertFails(
      setDoc(doc(db, 'folders', 'bad-3'), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    )

    // Second member disallowed on private encrypted folders (create)
    await assertFails(
      setDoc(doc(db, 'folders', 'bad-4'), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid, BOB.uid],
        roles: { [ALICE.uid]: 'owner', [BOB.uid]: 'editor' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    )

    // Second member disallowed on private encrypted folders (update)
    await assertSucceeds(
      setDoc(doc(db, 'folders', 'good-enc'), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    )
    await assertFails(
      updateDoc(doc(db, 'folders', 'good-enc'), {
        memberIds: [ALICE.uid, BOB.uid],
        roles: { [ALICE.uid]: 'owner', [BOB.uid]: 'editor' },
        updatedAt: serverTimestamp(),
      })
    )
  })

  it('writes an encrypted note, reads it in a second session, and hides all plaintext from Admin SDK', async () => {
    const SECRET_FOLDER = 'Confidential Projects'
    const SECRET_TITLE = 'Q4 Launch Strategy'
    const SECRET_TAG = 'embargoed'
    const SECRET_BODY = 'Launch date is hidden from the server.'

    const umk = await aesKey(randomKey())

    // --- Session 1: write encrypted folder, note, body, and Yjs update + manifest ---
    const db1 = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const folderId = 'enc-folder-1'
    const noteId = 'enc-note-1'
    const { fk, encryptedKey: encFk } = await createFolderKey(umk, folderId)
    const encFolderName = await sealFolderName(fk, folderId, SECRET_FOLDER)
    const now1 = serverTimestamp()

    await assertSucceeds(
      setDoc(doc(db1, 'folders', folderId), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedKey: encFk,
        encryptedName: encFolderName,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'restricted',
        createdAt: now1,
        updatedAt: now1,
      })
    )

    const { ck, encryptedKey: encCk } = await createNoteKey(fk, folderId, noteId)
    const encMeta = await sealNoteMeta(ck, noteId, {
      title: SECRET_TITLE,
      tags: [SECRET_TAG],
    })
    const encBody = await sealNoteBody(ck, noteId, SECRET_BODY)

    const batch = writeBatch(db1)
    batch.set(doc(db1, 'notes', noteId), {
      ownerId: ALICE.uid,
      folderId,
      aclSource: 'folder',
      memberIds: [ALICE.uid],
      roles: { [ALICE.uid]: 'owner' },
      access: 'restricted',
      title: '',
      markdownBytes: encBody.length,
      tags: [],
      version: 1,
      encryption: { v: 1 },
      encryptedKey: encCk,
      encryptedMeta: encMeta,
      createdAt: now1,
      updatedAt: now1,
    })
    batch.set(doc(db1, 'notes', noteId, 'body', 'main'), {
      markdown: encBody,
      bytes: encBody.length,
      version: 1,
      updatedAt: now1,
    })
    await assertSucceeds(batch.commit())

    // Two tabs edit the same encrypted note and write encrypted Yjs blocks.
    const cipher1 = createNoteCipher(ck, noteId)
    const tab1 = new Y.Doc()
    tab1.getText('body').insert(0, 'Tab1-Secret ')
    const u1 = Y.encodeStateAsUpdate(tab1)
    const sealed1 = await cipher1.sealUpdate(u1)

    await assertSucceeds(
      setDoc(doc(db1, 'notes', noteId, 'updates', 'block-1'), {
        v: 1,
        jid: 1,
        hash: await sha256Hex(sealed1),
        bytes: sealed1.byteLength,
        data: bytesToBase64(sealed1),
        clientId: tab1.clientID,
        createdAt: serverTimestamp(),
      })
    )

    const tab2 = new Y.Doc()
    tab2.getText('body').insert(0, 'Tab2-Secret')
    const u2 = Y.encodeStateAsUpdate(tab2)
    const sealed2 = await cipher1.sealUpdate(u2)

    await assertSucceeds(
      setDoc(doc(db1, 'notes', noteId, 'updates', 'block-2'), {
        v: 1,
        jid: 2,
        hash: await sha256Hex(sealed2),
        bytes: sealed2.byteLength,
        data: bytesToBase64(sealed2),
        clientId: tab2.clientID,
        createdAt: serverTimestamp(),
      })
    )

    // Write encrypted manifest with empty stateVector.
    const mergedRaw = Y.mergeUpdates([u1, u2])
    const sealedSnapshot = await cipher1.sealSnapshot(mergedRaw)
    await assertSucceeds(
      setDoc(doc(db1, 'notes', noteId, 'collab', 'manifest'), {
        epoch: 1,
        snapshot: bytesToBase64(sealedSnapshot),
        stateVector: '',
        jid: 2,
        bytes: sealedSnapshot.byteLength,
        clientId: tab1.clientID,
        updatedAt: serverTimestamp(),
      })
    )

    // --- Admin SDK dump: assert ZERO plaintext ---
    let rawDump = ''
    await env.withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore()
      const parts: unknown[] = []
      parts.push((await getDoc(doc(adminDb, 'folders', folderId))).data())
      parts.push((await getDoc(doc(adminDb, 'notes', noteId))).data())
      parts.push((await getDoc(doc(adminDb, 'notes', noteId, 'body', 'main'))).data())
      parts.push((await getDoc(doc(adminDb, 'notes', noteId, 'collab', 'manifest'))).data())
      const updatesSnap = await getDocs(collection(adminDb, 'notes', noteId, 'updates'))
      updatesSnap.forEach((d) => parts.push(d.data()))
      rawDump = JSON.stringify(parts)
    })

    for (const secret of [
      SECRET_FOLDER,
      SECRET_TITLE,
      SECRET_TAG,
      SECRET_BODY,
      'Tab1-Secret',
      'Tab2-Secret',
    ]) {
      expect(rawDump).not.toContain(secret)
    }

    // --- Session 2: read and decrypt everything, verify two-tab convergence ---
    const db2 = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const folderSnap = await getDoc(doc(db2, 'folders', folderId))
    const folderData = folderSnap.data()!
    const fk2 = await openFolderKey(umk, folderId, folderData.encryptedKey)
    expect(await openFolderName(fk2, folderId, folderData.encryptedName)).toBe(SECRET_FOLDER)

    const noteSnap = await getDoc(doc(db2, 'notes', noteId))
    const noteData = noteSnap.data()!
    const ck2 = await openNoteKey(fk2, noteId, noteData.encryptedKey)
    expect(await openNoteMeta(ck2, noteId, noteData.encryptedMeta)).toEqual({
      title: SECRET_TITLE,
      tags: [SECRET_TAG],
    })

    const bodySnap = await getDoc(doc(db2, 'notes', noteId, 'body', 'main'))
    expect(await openNoteBody(ck2, noteId, bodySnap.data()!.markdown)).toBe(SECRET_BODY)

    // Replay all encrypted blocks in a fresh Y.Doc and verify convergence.
    const cipher2 = createNoteCipher(ck2, noteId)
    const replayed = new Y.Doc()
    const blocksSnap = await getDocs(collection(db2, 'notes', noteId, 'updates'))
    for (const blockDoc of blocksSnap.docs) {
      const b = blockDoc.data()
      const sealedBytes = base64ToBytes(b.data)
      expect(await sha256Hex(sealedBytes)).toBe(b.hash)
      Y.applyUpdate(replayed, await cipher2.openUpdate(sealedBytes))
    }

    const fromManifest = new Y.Doc()
    const manifestSnap = await getDoc(doc(db2, 'notes', noteId, 'collab', 'manifest'))
    expect(manifestSnap.data()!.stateVector).toBe('')
    Y.applyUpdate(
      fromManifest,
      await cipher2.openSnapshot(base64ToBytes(manifestSnap.data()!.snapshot))
    )

    expect(replayed.getText('body').toString()).toBe(fromManifest.getText('body').toString())
    expect(replayed.getText('body').toString()).toContain('Tab1-Secret')
    expect(replayed.getText('body').toString()).toContain('Tab2-Secret')
  })
})
