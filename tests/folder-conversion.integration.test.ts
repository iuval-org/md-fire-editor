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
  deleteField,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore'
import * as Y from 'yjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { base64ToBytes, bytesToBase64, sha256Hex } from '../src/lib/collab/encoding'
import {
  createFolderKey,
  openFolderKey,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  sealFolderName,
} from '../src/lib/encryptedNotes'
import { aesKey, randomKey } from '../src/lib/fmd1'
import {
  convertFolderToEncrypted,
  convertFolderToPlaintext,
} from '../src/lib/folderConversion'

const PROJECT_ID = 'demo-firemd'
const RULES = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8')

const ALICE = { uid: 'alice-conv', token: { firebase: { sign_in_provider: 'password' } } }
const BOB = { uid: 'bob-conv', token: { firebase: { sign_in_provider: 'password' } } }

async function dumpFolderSubtree(
  env: RulesTestEnvironment,
  folderId: string,
  noteIds: string[]
): Promise<string> {
  const chunks: unknown[] = []
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore()
    const folder = await getDoc(doc(db, 'folders', folderId))
    chunks.push(folder.data())
    for (const id of noteIds) {
      const note = await getDoc(doc(db, 'notes', id))
      const body = await getDoc(doc(db, 'notes', id, 'body', 'main'))
      const manifest = await getDoc(doc(db, 'notes', id, 'collab', 'manifest'))
      const state = await getDoc(doc(db, 'notes', id, 'collab', 'state'))
      const updates = await getDocs(collection(db, 'notes', id, 'updates'))
      chunks.push({
        id,
        note: note.exists() ? note.data() : null,
        body: body.exists() ? body.data() : null,
        manifest: manifest.exists() ? manifest.data() : null,
        state: state.exists() ? state.data() : null,
        updates: updates.docs.map((d) => d.data()),
      })
    }
  })
  return JSON.stringify(chunks)
}

async function seedPlaintextFolderAndNotes(
  env: RulesTestEnvironment,
  folderId: string
): Promise<{
  noteLegacyId: string
  noteCollabId: string
  notePlainId: string
  collabExpected: string
}> {
  const noteLegacyId = `${folderId}-legacy`
  const noteCollabId = `${folderId}-collab`
  const notePlainId = `${folderId}-plain`
  let collabExpected = ''

  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore()
    const now = serverTimestamp()

    await setDoc(doc(db, 'folders', folderId), {
      ownerId: ALICE.uid,
      name: 'SecretFolderName',
      parentId: null,
      tags: [],
      memberIds: [ALICE.uid],
      roles: { [ALICE.uid]: 'owner' },
      access: 'restricted',
      createdAt: now,
      updatedAt: now,
    })

    // 1. Legacy note carrying inline `markdown` and no `body/main`.
    await setDoc(doc(db, 'notes', noteLegacyId), {
      ownerId: ALICE.uid,
      folderId,
      aclSource: 'folder',
      memberIds: [ALICE.uid],
      roles: { [ALICE.uid]: 'owner' },
      access: 'restricted',
      title: 'LegacyInlineTitle',
      markdown: 'LegacyInlineBodyContent',
      markdownBytes: 'LegacyInlineBodyContent'.length,
      tags: ['legacytag'],
      version: 1,
      createdAt: now,
      updatedAt: now,
    })

    // 2. Note with body/main + collab/manifest + collab/state + updates/*
    const ydoc = new Y.Doc()
    const text = ydoc.getText('body')
    text.insert(0, 'ManifestPart ')
    const snapBytes = Y.encodeStateAsUpdate(ydoc)
    const sv1 = Y.encodeStateVector(ydoc)

    text.insert(text.length, 'LegacyStatePart ')
    const legacyStateBytes = Y.encodeStateAsUpdate(ydoc)
    const sv2 = Y.encodeStateVector(ydoc)

    text.insert(text.length, 'UpdateBlockPart')
    const deltaBytes = Y.encodeStateAsUpdate(ydoc, sv2)
    collabExpected = text.toString()

    await setDoc(doc(db, 'notes', noteCollabId), {
      ownerId: ALICE.uid,
      folderId,
      aclSource: 'folder',
      memberIds: [ALICE.uid],
      roles: { [ALICE.uid]: 'owner' },
      access: 'restricted',
      title: 'CollabNoteTitle',
      markdownBytes: collabExpected.length,
      tags: ['collabtag'],
      version: 2,
      createdAt: now,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', noteCollabId, 'body', 'main'), {
      markdown: 'CollabBodySecret',
      bytes: 'CollabBodySecret'.length,
      version: 2,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', noteCollabId, 'collab', 'manifest'), {
      epoch: 1,
      snapshot: bytesToBase64(snapBytes),
      stateVector: bytesToBase64(sv1),
      jid: 1,
      bytes: snapBytes.byteLength,
      clientId: ydoc.clientID,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', noteCollabId, 'collab', 'state'), {
      state: bytesToBase64(legacyStateBytes),
      clientId: ydoc.clientID,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', noteCollabId, 'updates', 'upd-1'), {
      v: 1,
      jid: 2,
      hash: await sha256Hex(deltaBytes),
      bytes: deltaBytes.byteLength,
      data: bytesToBase64(deltaBytes),
      clientId: ydoc.clientID,
      createdAt: now,
    })
    ydoc.destroy()

    // 3. Regular note with body/main only.
    await setDoc(doc(db, 'notes', notePlainId), {
      ownerId: ALICE.uid,
      folderId,
      aclSource: 'folder',
      memberIds: [ALICE.uid],
      roles: { [ALICE.uid]: 'owner' },
      access: 'restricted',
      title: 'PlainNoteTitle',
      markdownBytes: 'PlainBodySecret'.length,
      tags: ['plaintag'],
      version: 1,
      createdAt: now,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', notePlainId, 'body', 'main'), {
      markdown: 'PlainBodySecret',
      bytes: 'PlainBodySecret'.length,
      version: 1,
      updatedAt: now,
    })
  })

  return { noteLegacyId, noteCollabId, notePlainId, collabExpected }
}

describe('folder conversion emulator acceptance (#73)', () => {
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

  it('denies non-owners from converting folders or stripping encryption', async () => {
    const aliceDb = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const bobDb = env.authenticatedContext(BOB.uid, BOB.token).firestore()
    const umk = await aesKey(randomKey())
    const { fk, encryptedKey } = await createFolderKey(umk, 'shared-f')
    const encryptedName = await sealFolderName(fk, 'shared-f', 'Secret')
    const now = serverTimestamp()

    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'folders', 'shared-f'), {
        ownerId: ALICE.uid,
        name: 'SharedFolder',
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid, BOB.uid],
        roles: { [ALICE.uid]: 'owner', [BOB.uid]: 'editor' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    })

    // Non-owner cannot encrypt a folder.
    await assertFails(
      updateDoc(doc(bobDb, 'folders', 'shared-f'), {
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        updatedAt: serverTimestamp(),
      })
    )

    // Owner cannot encrypt a folder while it is still shared.
    await assertFails(
      updateDoc(doc(aliceDb, 'folders', 'shared-f'), {
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        updatedAt: serverTimestamp(),
      })
    )

    // Once converted privately, owner CAN strip encryption back to plaintext.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'folders', 'priv-f'), {
        ownerId: ALICE.uid,
        name: '',
        encryption: { v: 1 },
        encryptedKey,
        encryptedName,
        encryptedAt: now,
        parentId: null,
        tags: [],
        memberIds: [ALICE.uid],
        roles: { [ALICE.uid]: 'owner' },
        access: 'restricted',
        createdAt: now,
        updatedAt: now,
      })
    })
    await assertSucceeds(
      updateDoc(doc(aliceDb, 'folders', 'priv-f'), {
        name: 'Restored',
        encryption: deleteField(),
        encryptedKey: deleteField(),
        encryptedName: deleteField(),
        encryptedAt: deleteField(),
        updatedAt: serverTimestamp(),
      })
    )
  })

  it('encrypts all layouts with no plaintext in Admin dump, supports pause/resume, and converts back', async () => {
    const db = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const umk = await aesKey(randomKey())
    const folderId = 'conv-folder-1'
    const { noteLegacyId, noteCollabId, notePlainId, collabExpected } =
      await seedPlaintextFolderAndNotes(env, folderId)
    const noteIds = [noteLegacyId, noteCollabId, notePlainId]

    // 1. Interrupt halfway after the first note.
    const controller = new AbortController()
    let seenConverting = 0
    const partial = await convertFolderToEncrypted({
      fs: db,
      folderId,
      umk,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.phase === 'converting') {
          seenConverting++
          if (seenConverting >= 2) controller.abort()
        }
      },
    })
    expect(partial.aborted).toBe(true)
    expect(partial.converted).toBe(1)

    // Verify no note was lost mid-conversion.
    for (const id of noteIds) {
      const snap = await getDoc(doc(db, 'notes', id))
      expect(snap.exists()).toBe(true)
    }

    // 2. Resume conversion to completion.
    const finished = await convertFolderToEncrypted({
      fs: db,
      folderId,
      umk,
    })
    expect(finished.aborted).toBe(false)
    expect(finished.alreadyDone).toBe(1)
    expect(finished.converted).toBe(2)
    expect(partial.deletedLegacyState || finished.deletedLegacyState).toBe(true)
    expect(partial.deletedUpdates + finished.deletedUpdates).toBe(1)
    expect(partial.deletedInlineMarkdown + finished.deletedInlineMarkdown).toBe(1)
    expect(finished.fullEncryptionDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // 3. Admin SDK dump contains NO plaintext anywhere in the folder or its notes.
    const dump = await dumpFolderSubtree(env, folderId, noteIds)
    for (const secret of [
      'SecretFolderName',
      'LegacyInlineTitle',
      'LegacyInlineBodyContent',
      'legacytag',
      'CollabNoteTitle',
      'CollabBodySecret',
      'collabtag',
      'PlainNoteTitle',
      'PlainBodySecret',
      'plaintag',
      'ManifestPart',
      'LegacyStatePart',
      'UpdateBlockPart',
    ]) {
      expect(dump).not.toContain(secret)
    }

    // Verify older plaintext layouts were deleted.
    await env.withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore()
      const legacyNote = await getDoc(doc(adminDb, 'notes', noteLegacyId))
      expect(legacyNote.data()?.markdown).toBeUndefined()
      const collabState = await getDoc(doc(adminDb, 'notes', noteCollabId, 'collab', 'state'))
      expect(collabState.exists()).toBe(false)
      const updates = await getDocs(collection(adminDb, 'notes', noteCollabId, 'updates'))
      expect(updates.size).toBe(0)
    })

    // 4. Convert back to plaintext and verify every field & Yjs collab doc round-trips.
    const decrypted = await convertFolderToPlaintext({
      fs: db,
      folderId,
      umk,
    })
    expect(decrypted.aborted).toBe(false)
    expect(decrypted.folderName).toBe('SecretFolderName')
    expect(decrypted.converted).toBe(3)

    const folderSnap = await getDoc(doc(db, 'folders', folderId))
    expect(folderSnap.data()?.name).toBe('SecretFolderName')
    expect(folderSnap.data()?.encryption).toBeUndefined()
    expect(folderSnap.data()?.encryptedKey).toBeUndefined()
    expect(folderSnap.data()?.encryptedName).toBeUndefined()
    expect(folderSnap.data()?.encryptedAt).toBeUndefined()

    const legacyNote = await getDoc(doc(db, 'notes', noteLegacyId))
    const legacyBody = await getDoc(doc(db, 'notes', noteLegacyId, 'body', 'main'))
    expect(legacyNote.data()?.title).toBe('LegacyInlineTitle')
    expect(legacyNote.data()?.tags).toEqual(['legacytag'])
    expect(legacyBody.data()?.markdown).toBe('LegacyInlineBodyContent')

    const collabNote = await getDoc(doc(db, 'notes', noteCollabId))
    const collabBody = await getDoc(doc(db, 'notes', noteCollabId, 'body', 'main'))
    const collabManifest = await getDoc(doc(db, 'notes', noteCollabId, 'collab', 'manifest'))
    expect(collabNote.data()?.title).toBe('CollabNoteTitle')
    expect(collabNote.data()?.tags).toEqual(['collabtag'])
    expect(collabBody.data()?.markdown).toBe('CollabBodySecret')
    const restoredDoc = new Y.Doc()
    Y.applyUpdate(restoredDoc, base64ToBytes(collabManifest.data()?.snapshot as string))
    expect(restoredDoc.getText('body').toString()).toBe(collabExpected)
    restoredDoc.destroy()

    const plainNote = await getDoc(doc(db, 'notes', notePlainId))
    const plainBody = await getDoc(doc(db, 'notes', notePlainId, 'body', 'main'))
    expect(plainNote.data()?.title).toBe('PlainNoteTitle')
    expect(plainNote.data()?.tags).toEqual(['plaintag'])
    expect(plainBody.data()?.markdown).toBe('PlainBodySecret')
  })

  it('keeps encrypted note keys readable directly after conversion', async () => {
    const db = env.authenticatedContext(ALICE.uid, ALICE.token).firestore()
    const umk = await aesKey(randomKey())
    const folderId = 'conv-folder-2'
    const { notePlainId } = await seedPlaintextFolderAndNotes(env, folderId)

    await convertFolderToEncrypted({ fs: db, folderId, umk })

    const folderData = (await getDoc(doc(db, 'folders', folderId))).data()!
    const noteData = (await getDoc(doc(db, 'notes', notePlainId))).data()!
    const bodyData = (await getDoc(doc(db, 'notes', notePlainId, 'body', 'main'))).data()!

    const fk = await openFolderKey(umk, folderId, folderData.encryptedKey as string)
    const ck = await openNoteKey(fk, notePlainId, noteData.encryptedKey as string)
    expect(await openNoteMeta(ck, notePlainId, noteData.encryptedMeta as string)).toEqual({
      title: 'PlainNoteTitle',
      tags: ['plaintag'],
    })
    expect(await openNoteBody(ck, notePlainId, bodyData.markdown as string)).toBe('PlainBodySecret')
  })
})
