// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Note } from '../src/lib/notes'

vi.mock('../src/firebase', () => ({ auth: null, db: {} }))
vi.mock('firebase/firestore', async (original) => ({
  ...(await original<typeof import('firebase/firestore')>()),
  doc: vi.fn((_db: unknown, ...path: string[]) => path.join('/')),
  getDoc: vi.fn(),
}))
vi.mock('../src/components/CollaborativeEditor', () => ({
  CollaborativeEditor: () => <div />,
}))

const { getDoc } = await import('firebase/firestore')
const { NotePane } = await import('../src/components/NotePane')
const { resetLinkIndexForTests } = await import('../src/lib/backlinkIndex')
const { en } = await import('../src/i18n/en')

const read = vi.mocked(getDoc) as unknown as ReturnType<typeof vi.fn>
let bodies: Record<string, string | Error>
let roots: Root[] = []

const note = (id: string, title: string, version = 1): Note => ({
  id,
  ownerId: 'u1',
  folderId: null,
  aclSource: 'own',
  kind: 'note',
  title,
  markdown: '',
  tags: [],
  order: 0,
  version,
  memberIds: ['u1'],
  roles: { u1: 'owner' },
  access: 'restricted',
  updatedAt: { seconds: version },
})

beforeEach(() => {
  resetLinkIndexForTests()
  bodies = { b: 'See [[Target]]', c: 'Nothing here' }
  read.mockReset()
  read.mockImplementation(async (path: string) => {
    const body = bodies[path.split('/')[1]]
    if (body instanceof Error) throw body
    return { exists: () => true, data: () => ({ markdown: body }) }
  })
})

afterEach(() => {
  roots.forEach((root) => act(() => root.unmount()))
  roots = []
  document.body.innerHTML = ''
})

function mount() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  const target = note('a', 'Target')
  const render = (others: Note[]) =>
    act(() =>
      root.render(
        <NotePane
          pane={{ kind: 'pane', id: 'p1', tabs: [{ id: 't1', noteId: 'a' }], activeTabId: 't1' }}
          titles={new Map([['a', 'Target']])}
          note={target}
          noteError={null}
          focused
          uid="u1"
          userName="Yo"
          folders={[]}
          isMobile={false}
          canvasFiles={[]}
          creating={false}
          allNotes={[target, ...others]}
          onOpenNote={() => {}}
          onFocus={() => {}}
          onActivateTab={() => {}}
          onCloseTab={() => {}}
          onNewNote={() => {}}
          onImport={() => {}}
          emptyWorkspace={false}
          onTagClick={() => {}}
          onRenameTag={() => {}}
          onPresence={() => {}}
          onStatus={() => {}}
        />
      )
    )
  render([note('b', 'Source'), note('c', 'Other')])
  // The backlinks row is the last toggle of the header, under tags and properties.
  const toggle = () => host.querySelectorAll<HTMLButtonElement>('.panel-row > .panel-toggle')[2]
  const click = async (button: HTMLElement) => {
    await act(async () => {
      button.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  const found = () => Array.from(host.querySelectorAll('.backlink-item')).map((el) => el.textContent)
  const retry = () => host.querySelector<HTMLButtonElement>('.backlink-retry')
  return { host, render, toggle, click, found, retry }
}

describe('the backlinks panel', () => {
  it('reads each body once, however often it is opened', async () => {
    const { toggle, click, found } = mount()
    await click(toggle())
    expect(found()).toEqual(['Source'])
    expect(read).toHaveBeenCalledTimes(2)

    await click(toggle())
    await click(toggle())
    expect(found()).toEqual(['Source'])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not read twice when reopened before the first read lands', async () => {
    const { toggle, click, found } = mount()
    act(() => toggle().click())
    act(() => toggle().click())
    await click(toggle())
    expect(found()).toEqual(['Source'])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reads again only the note that was written since', async () => {
    const { render, toggle, click, found } = mount()
    await click(toggle())
    await click(toggle())
    read.mockClear()

    bodies.c = 'Now it does: [[Target]]'
    render([note('b', 'Source'), note('c', 'Other', 2)])
    await click(toggle())
    expect(read.mock.calls).toEqual([['notes/c/body/main']])
    expect(found()).toEqual(['Other', 'Source'])
  })

  it('says so when the notes could not be read, and retries only those', async () => {
    bodies.b = new Error('offline')
    const { host, toggle, click, found, retry } = mount()
    await click(toggle())
    expect(host.textContent).toContain(en.note.backlinksFailed)
    expect(host.textContent).not.toContain(en.note.backlinksEmpty)
    // Not "0 backlinks" either: nobody knows how many there are.
    expect(toggle().textContent).toBe(en.note.backlinksLabel)

    read.mockClear()
    bodies.b = 'See [[Target]]'
    await click(retry()!)
    expect(read.mock.calls).toEqual([['notes/b/body/main']])
    expect(found()).toEqual(['Source'])
    expect(retry()).toBeNull()
    expect(toggle().textContent).toBe('1 backlink')
  })

  it('keeps what it found and says the list may be incomplete', async () => {
    bodies.c = new Error('permission-denied')
    const { host, toggle, click, found, retry } = mount()
    await click(toggle())
    expect(found()).toEqual(['Source'])
    expect(host.textContent).toContain(en.note.backlinksPartial)
    expect(retry()).not.toBeNull()
  })

  it('shows the empty hint when every note was read and none links here', async () => {
    bodies.b = 'No links'
    const { host, toggle, click, retry } = mount()
    await click(toggle())
    expect(host.textContent).toContain(en.note.backlinksEmpty)
    expect(retry()).toBeNull()
  })
})
