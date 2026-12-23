// The scheduled purge (ticket #23): every account's expired trash goes, whether or
// not its owner opens the app, and nothing else does.
import { describe, expect, it, vi } from 'vitest'
import { purgeExpiredTrash, TRASH_RETENTION_MS } from '../server/src/core.mjs'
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
