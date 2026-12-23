// @vitest-environment jsdom
/** A file the note cannot take has to say why, where it was dropped. */
import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Note } from '../src/lib/notes'
import { t } from '../src/i18n/index.ts'

vi.mock('../src/lib/proxy', async (original) => ({
  ...(await original<typeof import('../src/lib/proxy')>()),
  proxyEnabled: true,
}))
const upload = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/attachments', async (original) => ({
  ...(await original<typeof import('../src/lib/attachments')>()),
  uploadAttachment: upload,
}))

import { CollaborativeEditor } from '../src/components/CollaborativeEditor'
import { ProxyRejection } from '../src/lib/quotaWall'

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  document.body.innerHTML = ''
})

it('shows the storage wall in the page when a pasted image is refused', async () => {
  upload.mockRejectedValue(new ProxyRejection(t('error.storageOver'), 'storage-over'))
  const note: Note = {
    id: 'upload-1',
    ownerId: 'u1',
    folderId: null,
    aclSource: 'own',
    memberIds: ['u1'],
    roles: { u1: 'owner' },
    access: 'restricted',
    title: 'Nota',
    markdown: 'hola',
    tags: [],
    version: 1,
  }
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() =>
    root!.render(
      <CollaborativeEditor
        note={note}
        body="hola"
        uid="u1"
        userName="Ana"
        editable
        onMarkdownChange={() => undefined}
        onPresence={() => undefined}
        onStatus={() => undefined}
      />
    )
  )
  expect(host.querySelector('[role="alert"]')).toBeNull()

  const paste = new Event('paste', { bubbles: true, cancelable: true })
  const file = new File(['x'], 'foto.png', { type: 'image/png' })
  Object.assign(paste, { clipboardData: { files: [file], getData: () => '', types: ['Files'] } })
  await act(async () => {
    host.querySelector('.md-editor-content')!.dispatchEvent(paste)
  })

  expect(upload).toHaveBeenCalledOnce()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(t('error.storageOver'))
  act(() => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click())
  expect(host.querySelector('[role="alert"]')).toBeNull()
})
