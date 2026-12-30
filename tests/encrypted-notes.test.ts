import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  createFolderKey,
  createNoteCipher,
  createNoteKey,
  needsNoteRekey,
  noteEpochFromEnvelope,
  NoteKeyring,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  openNoteMeta,
  sealFolderName,
  sealNoteBody,
  sealNoteMeta,
} from '../src/lib/encryptedNotes'
import { aesKey, fromB64, peekKeyId, randomKey } from '../src/lib/fmd1'
import { decryptForExport, notesToFiles } from '../src/lib/export'
import { memoryPendingQueue } from '../src/lib/collab/pendingQueue'
import { FirestoreYjsProvider } from '../src/lib/collab/provider'
import { sha256Hex } from '../src/lib/collab/encoding'
import type { Folder, Note } from '../src/lib/notes'

const textDecoder = new TextDecoder()

function containsAscii(bytes: Uint8Array, needle: string): boolean {
  return textDecoder.decode(bytes).includes(needle)
}

describe('encryptedNotes helpers', () => {
  it('round-trips folder key, folder name, note key, meta, and body (including gzip)', async () => {
    const umk = await aesKey(randomKey())
    const { fk, encryptedKey: encFk } = await createFolderKey(umk, 'f1')
    const reopenedFk = await openFolderKey(umk, 'f1', encFk)

    const encName = await sealFolderName(fk, 'f1', 'Private Vault')
    expect(encName).not.toContain('Private Vault')
    expect(await openFolderName(reopenedFk, 'f1', encName)).toBe('Private Vault')

    const { ck, encryptedKey: encCk } = await createNoteKey(reopenedFk, 'f1', 'n1')
    const reopenedCk = await openNoteKey(reopenedFk, 'n1', encCk)

    const encMeta = await sealNoteMeta(ck, 'n1', {
      title: 'Secret Plan',
      tags: ['alpha', 'beta'],
    })
    expect(encMeta).not.toContain('Secret Plan')
    expect(encMeta).not.toContain('alpha')
    expect(await openNoteMeta(reopenedCk, 'n1', encMeta)).toEqual({
      title: 'Secret Plan',
      tags: ['alpha', 'beta'],
    })

    const longBody = 'top-secret-line\n'.repeat(200)
    const encBody = await sealNoteBody(ck, 'n1', longBody)
    expect(peekKeyId(fromB64(encBody))).toBe('n1:1')
    expect(encBody).not.toContain('top-secret-line')
    expect(await openNoteBody(reopenedCk, 'n1', encBody)).toBe(longBody)
  })

  it('seals pendingQueue records without leaking plaintext and rehydrates them', async () => {
    const ck = await aesKey(randomKey())
    const cipher = createNoteCipher(ck, 'n-pending')
    const queue = memoryPendingQueue()

    const docA = new Y.Doc()
    docA.getText('body').insert(0, 'draft-secret-words')
    const state = Y.encodeStateAsUpdate(docA)
    const sealedState = await cipher.sealPendingState(state)
    const sealedQueue = await cipher.sealPendingQueue(state)
    await queue.write('n-pending', {
      state: sealedState,
      queue: sealedQueue,
      savedAt: Date.now(),
    })

    const stored = await queue.read('n-pending')
    expect(stored).not.toBeNull()
    expect(containsAscii(stored!.state, 'draft-secret-words')).toBe(false)
    expect(containsAscii(stored!.queue, 'draft-secret-words')).toBe(false)

    // Rehydrate a fresh provider with the same cipher from the sealed queue.
    const docB = new Y.Doc()
    const providerB = new FirestoreYjsProvider(
      'n-pending',
      docB,
      null,
      undefined,
      queue,
      'free',
      cipher
    )
    await providerB.whenLocalStateReady
    expect(docB.getText('body').toString()).toBe('draft-secret-words')
    providerB.destroy()
  })

  it('hashes ciphertext for updates and leaves stateVector empty on snapshots', async () => {
    const ck = await aesKey(randomKey())
    const cipher = createNoteCipher(ck, 'n-collab')

    const doc1 = new Y.Doc()
    doc1.getText('body').insert(0, 'hello from tab 1 ')
    const update1 = Y.encodeStateAsUpdate(doc1)
    const sealed1 = await cipher.sealUpdate(update1)
    const cipherHash = await sha256Hex(sealed1)
    const plainHash = await sha256Hex(update1)

    expect(cipherHash).not.toBe(plainHash)
    expect(containsAscii(sealed1, 'hello from tab 1')).toBe(false)

    // Snapshot round-trip
    const snapshot = await cipher.sealSnapshot(update1)
    expect(containsAscii(snapshot, 'hello from tab 1')).toBe(false)
    const openedSnapshot = await cipher.openSnapshot(snapshot)

    // Second tab edits concurrently and merges both encrypted updates.
    const doc2 = new Y.Doc()
    Y.applyUpdate(doc2, openedSnapshot)
    doc2.getText('body').insert(doc2.getText('body').length, 'and tab 2')
    const delta2 = Y.encodeStateAsUpdate(doc2, Y.encodeStateVector(doc1))
    const sealed2 = await cipher.sealUpdate(delta2)
    expect(containsAscii(sealed2, 'and tab 2')).toBe(false)

    const opened2 = await cipher.openUpdate(sealed2)
    Y.applyUpdate(doc1, opened2)
    expect(doc1.getText('body').toString()).toBe(doc2.getText('body').toString())
    expect(doc1.getText('body').toString()).toBe('hello from tab 1 and tab 2')
  })

  it('decrypts encrypted notes and folders for client export and skips locked notes', async () => {
    const umk = await aesKey(randomKey())
    const { fk, encryptedKey: encFk } = await createFolderKey(umk, 'f-exp')
    const encryptedName = await sealFolderName(fk, 'f-exp', 'Journal')
    const { ck, encryptedKey: encCk } = await createNoteKey(fk, 'f-exp', 'n-exp')
    const encryptedMeta = await sealNoteMeta(ck, 'n-exp', {
      title: 'Monday',
      tags: ['private'],
    })
    const sealedBody = await sealNoteBody(ck, 'n-exp', 'Quiet morning.')

    const folder: Folder = {
      id: 'f-exp',
      ownerId: 'u1',
      name: '',
      parentId: null,
      order: 0,
      tags: [],
      encryption: { v: 1 },
      encryptedKey: encFk,
      encryptedName,
      memberIds: ['u1'],
      roles: { u1: 'owner' },
      access: 'restricted',
    }
    const note: Note = {
      id: 'n-exp',
      ownerId: 'u1',
      folderId: 'f-exp',
      aclSource: 'folder',
      kind: 'note',
      memberIds: ['u1'],
      roles: { u1: 'owner' },
      access: 'restricted',
      title: '',
      markdown: sealedBody,
      tags: [],
      order: 0,
      version: 1,
      encryption: { v: 1 },
      encryptedKey: encCk,
      encryptedMeta,
    }

    // Locked export omits encrypted note rather than leaking ciphertext.
    const locked = await decryptForExport([note], [folder], null)
    expect(locked.notes).toHaveLength(0)
    expect(locked.skippedEncrypted).toBe(1)

    // Unlocked export produces clean plaintext markdown files.
    const unlocked = await decryptForExport([note], [folder], umk)
    expect(unlocked.skippedEncrypted).toBe(0)
    const files = notesToFiles(unlocked.notes, unlocked.folders)
    expect(files).toHaveLength(1)
    expect(files[0].name).toBe('Journal/Monday.md')
    expect(files[0].content).toContain('# Monday')
    expect(files[0].content).toContain('Quiet morning.')
  })

  it('NoteKeyring opens envelopes from old and new epochs and seals with the latest', async () => {
    const ck1 = await aesKey(randomKey())
    const ck2 = await aesKey(randomKey())
    const c1 = createNoteCipher(ck1, 'n-ring', 1)

    const doc = new Y.Doc()
    doc.getText('body').insert(0, 'from epoch 1')
    const update1 = await c1.sealUpdate(Y.encodeStateAsUpdate(doc))

    const ring = new NoteKeyring({ epoch: 1, key: ck1 })
    ring.add(2, ck2)
    const cipher = createNoteCipher(ring, 'n-ring')

    // New writes are sealed with epoch 2
    const snap2 = await cipher.sealSnapshot(Y.encodeStateAsUpdate(doc))
    expect(peekKeyId(snap2)).toBe('n-ring:2')

    // Old epoch 1 update still opens via the keyring
    const opened1 = await cipher.openUpdate(update1)
    const docCheck = new Y.Doc()
    Y.applyUpdate(docCheck, opened1)
    expect(docCheck.getText('body').toString()).toBe('from epoch 1')

    // Old key alone cannot open epoch 2 snapshot
    await expect(c1.openSnapshot(snap2)).rejects.toThrow()

    // New snapshot opens via keyring
    const opened2 = await cipher.openSnapshot(snap2)
    const docCheck2 = new Y.Doc()
    Y.applyUpdate(docCheck2, opened2)
    expect(docCheck2.getText('body').toString()).toBe('from epoch 1')

    // noteEpochFromEnvelope parses epoch headers
    const meta2 = await sealNoteMeta(ck2, 'n-ring', { title: 't', tags: [] }, 2)
    expect(noteEpochFromEnvelope(meta2)).toBe(2)
  })

  it('needsNoteRekey triggers only when folder epoch advances past note keyEpoch', () => {
    const folder1 = { encryption: { v: 1 as const }, epoch: 1 }
    const folder2 = { encryption: { v: 1 as const }, epoch: 2 }
    const note1 = { encryption: { v: 1 as const }, aclSource: 'folder' as const, keyEpoch: 1 }
    const note2 = { encryption: { v: 1 as const }, aclSource: 'folder' as const, keyEpoch: 2 }
    const rootNote = { encryption: { v: 1 as const }, aclSource: 'own' as const, keyEpoch: 1 }

    expect(needsNoteRekey(note1, folder1)).toBe(false)
    expect(needsNoteRekey(note1, folder2)).toBe(true)
    expect(needsNoteRekey(note2, folder2)).toBe(false)
    expect(needsNoteRekey(rootNote, folder2)).toBe(false)
    expect(needsNoteRekey({ aclSource: 'folder' as const }, folder2)).toBe(false)
  })
})
