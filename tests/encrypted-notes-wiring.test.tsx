// @vitest-environment jsdom
import { act, type ReactElement } from 'react'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from '../src/components/Sidebar'
import { NotePane } from '../src/components/NotePane'
import { createNoteCipher } from '../src/lib/encryptedNotes'
import { aesKey, randomKey } from '../src/lib/fmd1'
import type { Note } from '../src/lib/notes'
import type { PaneLeaf } from '../src/lib/panes'

vi.mock('../src/components/CollaborativeEditor', () => ({
  CollaborativeEditor: ({ note, cipher }: { note: Note; cipher?: unknown }) => (
    <div
      data-testid="collab-editor"
      data-note-id={note.id}
      data-has-cipher={cipher ? 'yes' : 'no'}
    />
  ),
}))

let roots: Root[] = []
let host: HTMLDivElement | null = null

function renderInto(element: ReactElement): HTMLDivElement {
  if (!host) {
    host = document.createElement('div')
    document.body.appendChild(host)
  }
  const root = createRoot(host)
  roots.push(root)
  act(() => {
    root.render(element)
  })
  return host
}

function rerenderInto(root: Root, element: ReactElement): void {
  act(() => {
    root.render(element)
  })
}

afterEach(() => {
  act(() => {
    for (const root of roots) root.unmount()
  })
  roots = []
  host?.remove()
  host = null
  vi.unstubAllEnvs()
})

const ENCRYPTED_NOTE: Note = {
  id: 'enc-n1',
  ownerId: 'alice',
  folderId: 'enc-f1',
  aclSource: 'folder',
  memberIds: ['alice'],
  roles: { alice: 'owner' },
  access: 'restricted',
  title: 'Secret title',
  markdown: 'Secret body',
  tags: ['private'],
  version: 1,
  encryption: { v: 1 },
  encryptedKey: 'AQABBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  encryptedMeta: 'AQACCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
}

const PANE: PaneLeaf = {
  kind: 'pane',
  id: 'p1',
  tabs: [{ id: 't1', noteId: ENCRYPTED_NOTE.id }],
  activeTabId: 't1',
}

const baseSidebarProps = {
  notes: [],
  folders: [],
  activeId: null,
  onSelect: () => undefined,
  onNewNote: () => undefined,
  onNewFolder: () => undefined,
  onNewCanvas: () => undefined,
  onNoteMenu: () => undefined,
  rootSort: 'name' as const,
  expanded: new Set<string>(),
  onToggleFolder: () => undefined,
  onClose: () => undefined,
  onCollapse: () => undefined,
  isMobile: false,
  isOpen: true,
  status: {
    connected: true,
    offline: false,
    pendingWrites: 0,
    updateCount: 0,
    error: null,
  },
  loading: false,
  tagTree: [],
  selectedTags: [],
  onToggleTag: () => undefined,
  uid: 'alice',
  userName: 'Alice',
  photoURL: null,
  onAccountClick: () => undefined,
}

describe('encrypted folders UI wiring (#70)', () => {
  it('renders New encrypted folder button only when onNewEncryptedFolder is supplied', () => {
    const el = renderInto(<Sidebar {...baseSidebarProps} />)
    expect(el.querySelector('button[aria-label="New encrypted folder"]')).toBeNull()

    rerenderInto(roots[0], <Sidebar {...baseSidebarProps} onNewEncryptedFolder={() => undefined} />)
    expect(el.querySelector('button[aria-label="New encrypted folder"]')).not.toBeNull()
  })

  it('keeps an encrypted note locked when the feature flag is off', async () => {
    vi.stubEnv('VITE_ENCRYPTED_FOLDERS', 'false')
    const ck = await aesKey(randomKey())
    const cipher = createNoteCipher(ck, ENCRYPTED_NOTE.id)

    const el = renderInto(
      <NotePane
        pane={PANE}
        titles={new Map([[ENCRYPTED_NOTE.id, 'Secret title']])}
        note={ENCRYPTED_NOTE}
        noteError={null}
        focused
        uid="alice"
        userName="Alice"
        folders={[]}
        isMobile={false}
        canvasFiles={[]}
        onOpenNote={() => undefined}
        onFocus={() => undefined}
        onActivateTab={() => undefined}
        onCloseTab={() => undefined}
        onNewNote={() => undefined}
        onImport={() => undefined}
        emptyWorkspace={false}
        onTagClick={() => undefined}
        onRenameTag={() => undefined}
        onPresence={() => undefined}
        onStatus={() => undefined}
        noteKey={ck}
        noteCipher={cipher}
      />
    )

    expect(el.querySelector('[data-testid="collab-editor"]')).toBeNull()
    expect(el.textContent).toContain('Encrypted note')
  })

  it('keeps an encrypted note locked when unlocked key or cipher is absent', () => {
    vi.stubEnv('VITE_ENCRYPTED_FOLDERS', 'true')

    const el = renderInto(
      <NotePane
        pane={PANE}
        titles={new Map([[ENCRYPTED_NOTE.id, 'Secret title']])}
        note={ENCRYPTED_NOTE}
        noteError={null}
        focused
        uid="alice"
        userName="Alice"
        folders={[]}
        isMobile={false}
        canvasFiles={[]}
        onOpenNote={() => undefined}
        onFocus={() => undefined}
        onActivateTab={() => undefined}
        onCloseTab={() => undefined}
        onNewNote={() => undefined}
        onImport={() => undefined}
        emptyWorkspace={false}
        onTagClick={() => undefined}
        onRenameTag={() => undefined}
        onPresence={() => undefined}
        onStatus={() => undefined}
      />
    )

    expect(el.querySelector('[data-testid="collab-editor"]')).toBeNull()
    expect(el.textContent).toContain('Encrypted note')
  })

  it('mounts CollaborativeEditor with cipher when flag is enabled and note is unlocked', async () => {
    vi.stubEnv('VITE_ENCRYPTED_FOLDERS', 'true')
    const ck = await aesKey(randomKey())
    const cipher = createNoteCipher(ck, ENCRYPTED_NOTE.id)

    const el = renderInto(
      <NotePane
        pane={PANE}
        titles={new Map([[ENCRYPTED_NOTE.id, 'Secret title']])}
        note={ENCRYPTED_NOTE}
        noteError={null}
        focused
        uid="alice"
        userName="Alice"
        folders={[]}
        isMobile={false}
        canvasFiles={[]}
        onOpenNote={() => undefined}
        onFocus={() => undefined}
        onActivateTab={() => undefined}
        onCloseTab={() => undefined}
        onNewNote={() => undefined}
        onImport={() => undefined}
        emptyWorkspace={false}
        onTagClick={() => undefined}
        onRenameTag={() => undefined}
        onPresence={() => undefined}
        onStatus={() => undefined}
        noteKey={ck}
        noteCipher={cipher}
      />
    )

    const editor = el.querySelector('[data-testid="collab-editor"]')
    expect(editor).not.toBeNull()
    expect(editor?.getAttribute('data-note-id')).toBe(ENCRYPTED_NOTE.id)
    expect(editor?.getAttribute('data-has-cipher')).toBe('yes')
  })
})
