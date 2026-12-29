import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearGrants,
  decodePublicKeyParam,
  deviceKeyPath,
  encodePublicKeyParam,
  getOrCreateDeviceKeyPair,
  grantsPath,
  loadUnlockedFolderKey,
  loadUnlockedUmk,
  publicKeyFingerprint,
  saveFolderGrant,
  saveUmkGrant,
} from '../agent/device-keys.mjs'
import {
  appendNote,
  ciphertextOpId,
  createNote,
  listFolders,
  listNotes,
  moveNote,
  patchNote,
  readNote,
  renameNote,
  searchNotes,
} from '../agent/core.mjs'
import { fromB64, open as fmd1Open, randomKey, seal as fmd1Seal, toB64 } from '../agent/fmd1.mjs'
import { grantTo as webGrantTo } from '../src/lib/fmd1'
import { decodeDevicePublicKey, deviceKeyFingerprint, readDesktopLinkParams } from '../src/lib/desktopLink'

const utf8 = new TextEncoder()
const utf8Dec = new TextDecoder('utf-8', { fatal: true })

function makeMemoryDb(uid: string) {
  const cols = new Map<string, Map<string, { id: string; data: Record<string, any>; updateTime?: string }>>()
  let seq = 0
  const proxyCalls: Array<{ noteId: string; body: Record<string, any>; opId: string }> = []

  const ensureCol = (name: string) => {
    let map = cols.get(name)
    if (!map) {
      map = new Map()
      cols.set(name, map)
    }
    return map
  }

  const db: any = {
    uid,
    proxyCalls,
    proxy: {
      async postBody(noteId: string, body: Record<string, any>, opts: { opId: string }) {
        proxyCalls.push({ noteId, body, opId: opts.opId })
        const note = ensureCol('notes').get(noteId)!
        note.data.version = body.version
        note.data.markdownBytes = body.markdown.length
        note.data.tags = body.tags ?? []
        if (body.encryptedMeta) note.data.encryptedMeta = body.encryptedMeta
        ensureCol(`notes/${noteId}/body`).set('main', {
          id: 'main',
          data: { markdown: body.markdown, bytes: body.markdown.length, version: body.version },
        })
        return { id: opts.opId }
      },
    },
    newId: () => `gen-${++seq}`,
    async get(collection: string, id: string) {
      const found = cols.get(collection)?.get(id)
      if (!found) throw Object.assign(new Error('not found'), { status: 404 })
      return structuredClone(found)
    },
    async query(collection: string) {
      return Array.from(ensureCol(collection).values()).map((d) => structuredClone(d))
    },
    async create(collection: string, id: string, fields: Record<string, any>) {
      ensureCol(collection).set(id, { id, data: structuredClone(fields) })
    },
    async createMany(ops: Array<{ collection: string; id: string; fields: Record<string, any> }>) {
      for (const op of ops) {
        ensureCol(op.collection).set(op.id, { id: op.id, data: structuredClone(op.fields) })
      }
    },
    async patch(collection: string, id: string, fields: Record<string, any>) {
      const doc = ensureCol(collection).get(id)!
      Object.assign(doc.data, structuredClone(fields))
    },
    async patchMany(ops: Array<{ collection: string; id: string; fields: Record<string, any> }>) {
      for (const op of ops) {
        const doc = ensureCol(op.collection).get(op.id)!
        Object.assign(doc.data, structuredClone(op.fields))
      }
    },
  }
  return db
}

function seedEncryptedFolder(
  db: any,
  umk: Uint8Array,
  folderId: string,
  name: string,
  uid: string
) {
  const fk = randomKey()
  const encryptedKey = toB64(fmd1Seal(umk, fk, { keyId: 'umk', slot: `wrap/fk/${folderId}`, noteVersion: 0 }))
  const encryptedName = toB64(fmd1Seal(fk, utf8.encode(name), { keyId: `${folderId}:1`, slot: `${folderId}/name`, noteVersion: 0 }))
  db.create('folders', folderId, {
    ownerId: uid,
    name: '',
    parentId: null,
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
    encryption: { v: 1 },
    encryptedKey,
    encryptedName,
  })
  return fk
}

function seedEncryptedNote(
  db: any,
  fk: Uint8Array,
  folderId: string,
  noteId: string,
  title: string,
  body: string,
  uid: string,
  tags: string[] = []
) {
  const ck = randomKey()
  const encryptedKey = toB64(fmd1Seal(fk, ck, { keyId: `${folderId}:1`, slot: `wrap/ck/${noteId}`, noteVersion: 0 }))
  const encryptedMeta = toB64(
    fmd1Seal(ck, utf8.encode(JSON.stringify({ title, tags })), {
      keyId: `${noteId}:1`,
      slot: `${noteId}/meta`,
      noteVersion: 0,
    })
  )
  const sealedBody = toB64(
    fmd1Seal(ck, utf8.encode(body), { keyId: `${noteId}:1`, slot: `${noteId}/body`, noteVersion: 0 })
  )
  db.create('notes', noteId, {
    ownerId: uid,
    folderId,
    aclSource: 'folder',
    memberIds: [uid],
    roles: { [uid]: 'owner' },
    access: 'restricted',
    title: '',
    tags: [],
    version: 1,
    markdownBytes: sealedBody.length,
    encryption: { v: 1 },
    encryptedKey,
    encryptedMeta,
  })
  db.create(`notes/${noteId}/body`, 'main', {
    markdown: sealedBody,
    bytes: sealedBody.length,
    version: 1,
  })
  return ck
}

describe('device P-256 keys and encrypted grants', () => {
  const originalXdg = process.env.XDG_CONFIG_HOME
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'firemd-grants-test-'))
    process.env.XDG_CONFIG_HOME = tempDir
  })

  afterEach(() => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalXdg
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('generates P-256 key pair locally with 0600 permissions and matching web fingerprint', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    expect(pair.publicKey.length).toBe(65)
    expect(pair.publicKey[0]).toBe(0x04)
    expect(pair.privateKey.length).toBe(32)

    const mode = statSync(deviceKeyPath()).mode & 0o777
    expect(mode).toBe(0o600)

    const pkParam = encodePublicKeyParam(pair.publicKey)
    const parsed = readDesktopLinkParams(`?desktop=12345&state=abc123&client=cli&pk=${pkParam}`)
    expect(parsed).toEqual({ port: 12345, state: 'abc123', pk: pkParam })

    const nodeDecoded = decodePublicKeyParam(pkParam)
    const webDecoded = decodeDevicePublicKey(pkParam)
    expect(nodeDecoded).toEqual(pair.publicKey)
    expect(webDecoded).toEqual(pair.publicKey)

    expect(await deviceKeyFingerprint(webDecoded)).toBe(publicKeyFingerprint(pair.publicKey))
  })

  it('unwraps a web-created UMK grant with no passphrase on the device', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    const umk = randomKey()
    const grant = await webGrantTo(pair.publicKey, umk, { keyId: 'umk', slot: 'grant/umk' })

    await saveUmkGrant(grant)
    expect(statSync(grantsPath()).mode & 0o777).toBe(0o600)

    const unlocked = await loadUnlockedUmk()
    expect(unlocked).toEqual(umk)

    await clearGrants()
    expect(await loadUnlockedUmk()).toBeNull()
  })

  it('reads and edits an encrypted note with a folder grant and isolates other folders', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    const umk = randomKey()
    const db = makeMemoryDb('agent-1')

    const fkA = seedEncryptedFolder(db, umk, 'folder-a', 'Private A', 'agent-1')
    const fkB = seedEncryptedFolder(db, umk, 'folder-b', 'Private B', 'agent-1')

    seedEncryptedNote(db, fkA, 'folder-a', 'note-a111', 'Secret Plan', 'alpha beta\n', 'agent-1', ['alpha'])
    seedEncryptedNote(db, fkB, 'folder-b', 'note-b222', 'Other Secret', 'do not read\n', 'agent-1', ['secret'])

    // Grant ONLY folder-a to this agent (no UMK, no passphrase on the machine).
    const grantA = await webGrantTo(pair.publicKey, fkA, { keyId: 'folder-a:1', slot: 'grant/fk/folder-a' })
    await saveFolderGrant('folder-a', grantA)

    expect(await loadUnlockedUmk()).toBeNull()
    expect(await loadUnlockedFolderKey('folder-a')).toEqual(fkA)
    expect(await loadUnlockedFolderKey('folder-b')).toBeNull()

    // Folder listing decrypts A and keeps B locked.
    const foldersOut = await listFolders(db)
    expect(foldersOut).toContain('Private A')
    expect(foldersOut).not.toContain('Private B')
    expect(foldersOut).toContain('[encrypted]')

    // Note listing decrypts A's title and keeps B's title locked.
    const notesOut = await listNotes(db)
    expect(notesOut).toContain('Secret Plan')
    expect(notesOut).not.toContain('Other Secret')

    // Read & edit note in granted folder A without any passphrase.
    const readA = await readNote(db, 'note-a111')
    expect(readA.title).toBe('Secret Plan')
    expect(readA.body).toBe('alpha beta\n')

    const patched = await patchNote(db, 'note-a111', [{ find: 'beta', replace: 'gamma #updated' }])
    expect(patched.edits).toBe(1)

    // Verify ciphertext sent to proxy has no plaintext and opId derives from ciphertext.
    expect(db.proxyCalls).toHaveLength(1)
    const call = db.proxyCalls[0]
    expect(call.body.markdown).not.toContain('gamma')
    expect(call.body.tags).toEqual([])
    expect(call.body.encryptedMeta).toBeTruthy()
    expect(call.opId).toBe(ciphertextOpId('note-a111', 2, call.body.markdown))

    // Append works too.
    await appendNote(db, 'note-a111', 'third line\n')
    const afterAppend = await readNote(db, 'note-a111')
    expect(afterAppend.body).toContain('gamma #updated')
    expect(afterAppend.body).toContain('third line')

    // Create a new encrypted note inside folder A.
    const created = await createNote(db, { title: 'Agent Note', folder: 'folder-a', body: 'hello encrypted' })
    const rawCreated = await db.get('notes', created.id)
    expect(rawCreated.data.title).toBe('')
    expect(rawCreated.data.encryption).toEqual({ v: 1 })
    const readCreated = await readNote(db, created.id)
    expect(readCreated.title).toBe('Agent Note')
    expect(readCreated.body).toBe('hello encrypted')

    // Verify stored ciphertext in folder B cannot be decrypted with this agent's grant.
    await expect(readNote(db, 'note-b222')).rejects.toMatchObject({ code: 'E_LOCKED' })
    await expect(createNote(db, { title: 'Forbidden', folder: 'folder-b', body: 'nope' })).rejects.toMatchObject({
      code: 'E_LOCKED',
    })

    // Search finds encrypted note in folder A and silently skips locked folder B.
    const hitsA = await searchNotes(db, 'gamma')
    expect(hitsA).toContain('note-a11')
    const hitsB = await searchNotes(db, 'do not read')
    expect(hitsB).toBe('')

    // Sanity check: encrypted note body on disk opens directly with its note key (never plaintext).
    const rawBody = await db.get('notes/note-a111/body', 'main')
    expect(rawBody.data.markdown).not.toContain('third line')
    const rawNote = await db.get('notes', 'note-a111')
    const ck = fmd1Open(fkA, fromB64(rawNote.data.encryptedKey), { slot: 'wrap/ck/note-a111', noteVersion: 0 }).plaintext
    const opened = fmd1Open(ck, fromB64(rawBody.data.markdown), { slot: 'note-a111/body', noteVersion: 0 }).plaintext
    expect(utf8Dec.decode(opened)).toContain('third line')
  })

  it('rejects a grant wrapped for the wrong slot', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    const fk = randomKey()
    const wrongGrant = await webGrantTo(pair.publicKey, fk, { keyId: 'folder-a:1', slot: 'grant/fk/other' })
    await expect(saveFolderGrant('folder-a', wrongGrant)).rejects.toThrow()
  })

  it('renames an encrypted note without writing plaintext title', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    const umk = randomKey()
    const db = makeMemoryDb('agent-1')

    const fkA = seedEncryptedFolder(db, umk, 'folder-a', 'Private A', 'agent-1')
    seedEncryptedNote(db, fkA, 'folder-a', 'note-a111', 'Old Title', 'secret body\n', 'agent-1', ['keep'])

    const grantA = await webGrantTo(pair.publicKey, fkA, { keyId: 'folder-a:1', slot: 'grant/fk/folder-a' })
    await saveFolderGrant('folder-a', grantA)

    const result = await renameNote(db, 'note-a111', 'New Secret Title')
    expect(result).toEqual({ id: 'note-a111', title: 'New Secret Title' })

    const raw = await db.get('notes', 'note-a111')
    expect(raw.data.title).toBe('')

    const read = await readNote(db, 'note-a111')
    expect(read.title).toBe('New Secret Title')

    // Undecryptable metadata: refuse instead of resealing it with the tags lost.
    await db.patch('notes', 'note-a111', { encryptedMeta: 'AQACcorrupt' })
    await expect(renameNote(db, 'note-a111', 'Again')).rejects.toMatchObject({ code: 'E_LOCKED' })
    expect((await db.get('notes', 'note-a111')).data.encryptedMeta).toBe('AQACcorrupt')
  })

  it('re-wraps encrypted note key when moving between granted encrypted folders and rejects unsafe moves', async () => {
    const pair = await getOrCreateDeviceKeyPair()
    const umk = randomKey()
    const db = makeMemoryDb('agent-1')

    const fkA = seedEncryptedFolder(db, umk, 'folder-a', 'Private A', 'agent-1')
    const fkB = seedEncryptedFolder(db, umk, 'folder-b', 'Private B', 'agent-1')
    seedEncryptedFolder(db, umk, 'folder-c', 'Locked C', 'agent-1')
    await db.create('folders', 'folder-plain', {
      ownerId: 'agent-1',
      name: 'Plain',
      parentId: null,
      memberIds: ['agent-1'],
      roles: { 'agent-1': 'owner' },
      access: 'restricted',
    })

    seedEncryptedNote(db, fkA, 'folder-a', 'note-a111', 'Movable', 'payload\n', 'agent-1', ['t1'])

    const grantA = await webGrantTo(pair.publicKey, fkA, { keyId: 'folder-a:1', slot: 'grant/fk/folder-a' })
    const grantB = await webGrantTo(pair.publicKey, fkB, { keyId: 'folder-b:1', slot: 'grant/fk/folder-b' })
    await saveFolderGrant('folder-a', grantA)
    await saveFolderGrant('folder-b', grantB)

    // Root and unencrypted destinations are rejected without mutating the note.
    await expect(moveNote(db, 'note-a111', 'root')).rejects.toMatchObject({ code: 'E_USAGE' })
    await expect(moveNote(db, 'note-a111', 'folder-plain')).rejects.toMatchObject({ code: 'E_USAGE' })
    // Ungranted encrypted destination is rejected with E_LOCKED.
    await expect(moveNote(db, 'note-a111', 'folder-c')).rejects.toMatchObject({ code: 'E_LOCKED' })

    // A plaintext note cannot land in an encrypted folder.
    await db.create('notes', 'note-p333', {
      ownerId: 'agent-1',
      title: 'Plain note',
      folderId: 'folder-plain',
      memberIds: ['agent-1'],
      roles: { 'agent-1': 'owner' },
      access: 'restricted',
    })
    await expect(moveNote(db, 'note-p333', 'folder-a')).rejects.toMatchObject({ code: 'E_USAGE' })
    expect((await db.get('notes', 'note-p333')).data.folderId).toBe('folder-plain')

    const before = await db.get('notes', 'note-a111')
    await moveNote(db, 'note-a111', 'folder-b')
    const after = await db.get('notes', 'note-a111')
    expect(after.data.folderId).toBe('folder-b')
    expect(after.data.encryptedKey).not.toBe(before.data.encryptedKey)

    // Note remains readable after the move under folder-b's key.
    const read = await readNote(db, 'note-a111')
    expect(read.title).toBe('Movable')
    expect(read.body).toBe('payload\n')
  })
})
