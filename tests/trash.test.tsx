// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import {
  daysUntilPurge,
  isExpiredTrash,
  isTrashed,
  purgeExpiredTrash,
  TRASH_RETENTION_DAYS,
  type Note,
} from '../src/lib/notes'
import {
  createLocalNote,
  getLocalNote,
  LOCAL_STORE_KEY,
  resetLocalStoreForTests,
  restoreLocalNote,
  trashLocalNote,
} from '../src/lib/localStore'
import { TrashDialog } from '../src/components/TrashDialog'

const baseNote = (overrides: Partial<Note> = {}): Note => ({
  id: 'n1',
  ownerId: 'u1',
  folderId: null,
  aclSource: 'own',
  kind: 'note',
  memberIds: ['u1'],
  roles: { u1: 'owner' },
  access: 'restricted',
  title: 'Old note',
  markdown: '',
  tags: [],
  order: 0,
  version: 1,
  ...overrides,
})

let roots: Root[] = []

afterEach(() => {
  roots.forEach((root) => act(() => root.unmount()))
  roots = []
  document.body.innerHTML = ''
  localStorage.removeItem(LOCAL_STORE_KEY)
  resetLocalStoreForTests()
})

describe('trash helpers', () => {
  it('detects trashed, expired, and remaining days accurately', () => {
    const nowMs = Date.UTC(2026, 11, 22)
    const tenDaysAgo = Math.floor((nowMs - 10 * 24 * 60 * 60 * 1000) / 1000)
    const thirtyOneDaysAgo = Math.floor((nowMs - 31 * 24 * 60 * 60 * 1000) / 1000)

    const active = baseNote()
    const recentTrash = baseNote({ deletedAt: { seconds: tenDaysAgo } })
    const expiredTrash = baseNote({ deletedAt: { seconds: thirtyOneDaysAgo } })

    expect(isTrashed(active)).toBe(false)
    expect(isTrashed(recentTrash)).toBe(true)
    expect(isExpiredTrash(recentTrash, nowMs)).toBe(false)
    expect(isExpiredTrash(expiredTrash, nowMs)).toBe(true)
    expect(daysUntilPurge(recentTrash, nowMs)).toBe(TRASH_RETENTION_DAYS - 10)
    expect(daysUntilPurge(expiredTrash, nowMs)).toBe(0)
  })

  it('purges only expired notes using the provided remover', async () => {
    const nowMs = Date.UTC(2026, 11, 22)
    const recent = baseNote({
      id: 'recent',
      deletedAt: { seconds: Math.floor((nowMs - 5 * 24 * 60 * 60 * 1000) / 1000) },
    })
    const expired = baseNote({
      id: 'expired',
      deletedAt: { seconds: Math.floor((nowMs - 31 * 24 * 60 * 60 * 1000) / 1000) },
    })
    const remove = vi.fn(async () => undefined)

    const purged = await purgeExpiredTrash([recent, expired], remove, nowMs)
    expect(purged).toEqual(['expired'])
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('expired')
  })

  it('soft-deletes and restores notes in localStore', async () => {
    const note = await createLocalNote('local', undefined, 'trash-test')
    await trashLocalNote(note.id)
    expect(isTrashed(getLocalNote(note.id)!)).toBe(true)

    await restoreLocalNote(note.id)
    expect(isTrashed(getLocalNote(note.id)!)).toBe(false)
  })
})

describe('TrashDialog', () => {
  it('renders trashed notes and triggers restore and permanent delete', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const note = baseNote({ id: 'n-trash', title: 'Draft', deletedAt: { seconds: nowSec } })
    const onRestore = vi.fn(async () => undefined)
    const onDeletePermanent = vi.fn(async () => undefined)
    const onEmptyTrash = vi.fn(async () => undefined)
    const onClose = vi.fn()

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)

    act(() => {
      root.render(
        <TrashDialog
          notes={[note]}
          onRestore={onRestore}
          onDeletePermanent={onDeletePermanent}
          onEmptyTrash={onEmptyTrash}
          onClose={onClose}
        />
      )
    })

    expect(document.body.textContent).toContain('Draft')
    expect(document.body.textContent).toContain('Deletes in 30 days')

    const restoreBtn = document.body.querySelector<HTMLButtonElement>('[aria-label="Restore \\"Draft\\""]')!
    const deleteBtn = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Permanently delete \\"Draft\\""]'
    )!

    await act(async () => {
      restoreBtn.click()
      await Promise.resolve()
    })
    expect(onRestore).toHaveBeenCalledWith('n-trash')

    await act(async () => {
      deleteBtn.click()
      await Promise.resolve()
    })
    expect(onDeletePermanent).toHaveBeenCalledWith('n-trash')
  })
})
