// The scheduled purge (ticket #23): every account's expired trash goes, whether or
// not its owner opens the app, and nothing else does.
import { describe, expect, it, vi } from 'vitest'
import { listNotesPage, resolveNote } from '../agent/core.mjs'
import { uploadAttachmentOperation } from '../server/src/attachments.mjs'
import { executeNoteOperation, purgeExpiredTrash, TRASH_RETENTION_MS } from '../server/src/core.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'
import { TRASH_RETENTION_MS as CLIENT_RETENTION_MS } from '../src/lib/notes'

const now = new Date('2026-12-22T06:00:00.000Z')
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000)
const note = (ownerId: string, deletedAt?: Date) => ({
  ownerId,
  title: 'n',
  ...(deletedAt ? { deletedAt } : {}),
})

describe('scheduled trash purge', () => {
  it('keeps the retention the app shows', () => {
    expect(TRASH_RETENTION_MS).toBe(CLIENT_RETENTION_MS)
  })

  it('purges expired notes of every owner and gives their bytes back', async () => {
    const store = createMemoryStore({
      'notes/a': note('ana', daysAgo(30)),
      'notes/a/body/main': { markdown: 'hola' },
      'notes/b': note('beto', daysAgo(400)),
      'notes/b/body/main': { markdown: 'chau!' },
      'notes/recent': note('ana', daysAgo(29)),
      'notes/active': note('ana'),
      'allowance/ana': { storageBytes: 10 },
      'allowance/beto': { storageBytes: 5 },
    })

    expect(await purgeExpiredTrash(store, { now })).toEqual({
      purged: 2,
      skipped: 0,
      failed: 0,
      freedBytes: 9,
    })
    expect([...store.docs.keys()].filter((path) => path.startsWith('notes/')).sort()).toEqual([
      'notes/active',
      'notes/recent',
    ])
    expect(store.docs.get('allowance/ana')).toEqual({ storageBytes: 6 })
    expect(store.docs.get('allowance/beto')).toEqual({ storageBytes: 0 })
  })

  it('takes the attachment blobs with the note, as the manual delete does', async () => {
    const store = createMemoryStore({
      'notes/a': note('ana', daysAgo(31)),
      'notes/a/body/main': { markdown: 'hola' },
      'notes/a/attachments/h1': { hash: 'h1', ownerUid: 'ana', bytes: 4 },
      'attachmentMeta/ana_h1': { hash: 'h1', ownerUid: 'ana', bytes: 4, refCount: 1 },
      'allowance/ana': { storageBytes: 8 },
    })
    const deleted: string[] = []
    const blobStore = { delete: async (path: string) => void deleted.push(path) }

    expect(await purgeExpiredTrash(store, { now, blobStore: blobStore as never })).toMatchObject({
      purged: 1,
      failed: 0,
      freedBytes: 8,
    })
    expect(deleted).toEqual(['attachments/ana/h1'])
    expect(store.docs.has('attachmentMeta/ana_h1')).toBe(false)
    expect(store.docs.get('allowance/ana')).toEqual({ storageBytes: 0 })
  })

  it('keeps a note restored after it was listed', async () => {
    const store = createMemoryStore({ 'notes/a': note('ana', daysAgo(31)) })
    const list = store.listTrashedBefore
    store.listTrashedBefore = async (...args: Parameters<typeof list>) => {
      const page = await list(...args)
      store.docs.set('notes/a', note('ana'))
      return page
    }

    expect(await purgeExpiredTrash(store, { now })).toMatchObject({ purged: 0, skipped: 1, failed: 0 })
    expect(store.docs.has('notes/a')).toBe(true)
  })

  it('goes on past a note that fails, across pages, and ends', async () => {
    const store = createMemoryStore({
      'notes/a': note('ana', daysAgo(33)),
      'notes/b': note('ana', daysAgo(32)),
      'notes/c': note('ana', daysAgo(31)),
    })
    const run = store.runTransaction
    let calls = 0
    store.runTransaction = async (fn: Parameters<typeof run>[0]) => {
      calls += 1
      if (calls === 1) throw new Error('unavailable')
      return run(fn)
    }
    const logger = { error: vi.fn() }

    expect(await purgeExpiredTrash(store, { now, pageSize: 1, logger })).toMatchObject({
      purged: 2,
      failed: 1,
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect([...store.docs.keys()].filter((path) => path.startsWith('notes/'))).toEqual(['notes/a'])
  })
})

// Trash is read-only: a client that does not know about it (an installed CLI or
// desktop app) must not write text the purge would later delete.
describe('writes to a note in Trash', () => {
  const docs = (deletedAt?: Date) => ({
    'notes/a': { ...note('ana', deletedAt), roles: { ana: 'owner' }, memberIds: ['ana'], version: 1 },
    'notes/a/body/main': { markdown: 'hola' },
  })
  const block = { v: 1, jid: 1, hash: 'abcdefabcdef', bytes: 3, data: 'AAAA', clientId: 1 }
  const manifest = { epoch: 1, snapshot: 'AAAA', stateVector: 'AAAA', jid: 1, bytes: 3, clientId: 1 }
  const run = (store: ReturnType<typeof createMemoryStore>, kind: string, payload: unknown) =>
    executeNoteOperation(store, {
      senderUid: 'ana',
      noteId: 'a',
      kind,
      opId: 'op-00000001',
      payload,
      now,
      emailVerified: true,
    } as never)

  it.each([
    ['body', { markdown: 'perdido', version: 2 }],
    ['block', block],
    ['compact', { blockIds: ['b1'], manifest }],
  ])('refuses %s without charging or writing', async (kind, payload) => {
    const store = createMemoryStore(docs(daysAgo(1)))
    const before = structuredClone([...store.docs])
    expect(await run(store, kind, payload)).toMatchObject({
      ok: false,
      status: 404,
      error: 'note-trashed',
    })
    expect([...store.docs]).toEqual(before)
  })

  it('accepts them again once restored', async () => {
    const store = createMemoryStore(docs())
    expect(await run(store, 'body', { markdown: 'vuelve', version: 2 })).toMatchObject({ ok: true })
  })

  it('still acknowledges a write applied before the note was trashed', async () => {
    const store = createMemoryStore(docs())
    await run(store, 'block', block)
    store.docs.set('notes/a', { ...store.docs.get('notes/a'), deletedAt: now })
    expect(await run(store, 'block', block)).toMatchObject({ ok: true, idempotent: true })
  })

  it('refuses an attachment', async () => {
    const store = createMemoryStore(docs(daysAgo(1)))
    const put = vi.fn()
    const result = await uploadAttachmentOperation(store, { put, exists: async () => false } as never, {
      senderUid: 'ana',
      noteId: 'a',
      name: 'x.png',
      contentType: 'image/png',
      bytes: Buffer.from('png'),
      now,
    } as never)
    expect(result).toMatchObject({ ok: false, status: 404, error: 'note-trashed' })
    expect(put).not.toHaveBeenCalled()
  })
})

// The CLI/MCP listing, against a stub that answers like Firestore's runQuery.
describe('agent listings leave Trash out', () => {
  const stub = (trashed: number, live: number) => {
    const all = Array.from({ length: trashed + live }, (_, i) => ({
      id: `n${String(i).padStart(6, '0')}`,
      data: { title: i < trashed ? 'trashed' : 'live', ...(i < trashed ? { deletedAt: 'x' } : {}) },
    }))
    return {
      uid: 'ana',
      query: async (collection: string, q: { limit: number }) =>
        collection === 'notes' ? all.slice(0, q.limit) : [],
      get: async (_: string, id: string) => all.find((doc) => doc.id === id) ?? null,
    } as never
  }

  it('finds live notes behind a full page of trashed ones', async () => {
    const page = await listNotesPage(stub(250, 3), { limit: 200 })
    expect(page.listing.split('\n')).toHaveLength(3)
    expect(page.listing).not.toContain('trashed')
    expect(page.complete).toBe(true)
  })

  it('never calls a cut listing complete, or --prune would delete live files', async () => {
    expect((await listNotesPage(stub(10, 260), { limit: 200 })).complete).toBe(false)
  })

  it('does not open a trashed note by id', async () => {
    await expect(resolveNote(stub(1, 1), 'n000000')).rejects.toMatchObject({ code: 'E_NOT_FOUND' })
    await expect(resolveNote(stub(1, 1), 'n000001')).resolves.toMatchObject({ id: 'n000001' })
  })
})
