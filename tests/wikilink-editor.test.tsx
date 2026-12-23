// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import * as Y from 'yjs'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Collaboration from '@tiptap/extension-collaboration'
import { Markdown } from 'tiptap-markdown'
import {
  WikilinkHighlight,
  wikilinkHighlightKey,
} from '../src/components/extensions/wikilinkHighlight'
import { EditorAutocomplete } from '../src/components/EditorAutocomplete'

let roots: Root[] = []

afterEach(() => {
  roots.forEach((root) => act(() => root.unmount()))
  roots = []
  document.body.innerHTML = ''
})

describe('WikilinkHighlight extension', () => {
  it('decorates [[wikilinks]] outside code, caches decorations, and opens on Cmd/Ctrl+click only', () => {
    const ydoc = new Y.Doc()
    const onOpen = vi.fn()
    const element = document.createElement('div')
    document.body.appendChild(element)

    const editor = new Editor({
      element,
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'content' }),
        WikilinkHighlight.configure({ onOpen }),
        Markdown.configure({ html: false }),
      ],
    })

    editor.commands.setContent('Open [[Project Plan]] or [[Spec|the spec]]\n\n```\n[[Ignored]]\n```')

    const links = Array.from(element.querySelectorAll<HTMLElement>('.wikilink-pill'))
    expect(links.map((el) => el.dataset.wikilinkTarget)).toEqual(['Project Plan', 'Spec'])

    const before = wikilinkHighlightKey.getState(editor.state)
    editor.commands.setTextSelection(1)
    expect(wikilinkHighlightKey.getState(editor.state)).toBe(before)

    const press = (init: MouseEventInit = {}, pointerType = 'mouse') => {
      const event = (type: string) => {
        const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
        if (type === 'pointerdown') Object.defineProperty(e, 'pointerType', { value: pointerType })
        links[0].dispatchEvent(e)
        return e
      }
      event('pointerdown')
      // Unmodified, it goes on to ProseMirror, which needs a layout jsdom lacks.
      const down = init.metaKey || init.ctrlKey ? event('mousedown') : null
      event('click')
      return down
    }

    // A plain click belongs to the caret, focused or not.
    press()
    expect(onOpen).not.toHaveBeenCalled()

    // The press is taken from ProseMirror, which would select the whole paragraph.
    expect(press({ metaKey: true })?.defaultPrevented).toBe(true)
    expect(editor.state.selection.empty).toBe(true)
    press({ ctrlKey: true })
    expect(onOpen.mock.calls).toEqual([['Project Plan'], ['Project Plan']])
    onOpen.mockClear()

    // A phone has no modifier: a tap opens while reading, places the caret while editing.
    const focus = vi.spyOn(editor.view, 'hasFocus').mockReturnValue(true)
    press({}, 'touch')
    expect(onOpen).not.toHaveBeenCalled()
    focus.mockReturnValue(false)
    press({}, 'touch')
    expect(onOpen).toHaveBeenCalledTimes(1)
    onOpen.mockClear()

    // Read-only text has no caret to place.
    editor.setEditable(false)
    press()
    expect(onOpen).toHaveBeenCalledTimes(1)

    editor.destroy()
    ydoc.destroy()
  })

  // The pill is a decoration, so it cannot take focus: the keyboard reaches the
  // link with the caret and opens it with the same modifier the click takes.
  it('opens the wikilink under the caret with Cmd/Ctrl+Enter', () => {
    const ydoc = new Y.Doc()
    const onOpen = vi.fn()
    const element = document.createElement('div')
    document.body.appendChild(element)

    const editor = new Editor({
      element,
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'content' }),
        WikilinkHighlight.configure({ onOpen }),
        Markdown.configure({ html: false }),
      ],
    })

    // Doc positions 6..21 are `[[Project Plan]]`: 10 is strictly inside.
    const caretInLink = () => {
      editor.commands.setContent('Open [[Project Plan]] here')
      editor.commands.setTextSelection(10)
    }
    const press = (init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...init,
      })
      editor.view.dom.dispatchEvent(event)
      return event
    }

    caretInLink()
    expect(press({ metaKey: true }).defaultPrevented).toBe(true)
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(true)
    expect(onOpen.mock.calls).toEqual([['Project Plan'], ['Project Plan']])
    onOpen.mockClear()

    // A bare Enter is the line break it always was, inside a pill too.
    caretInLink()
    press()
    expect(onOpen).not.toHaveBeenCalled()
    expect(editor.getJSON().content?.map((block) => block.type)).toEqual(['paragraph', 'paragraph'])

    // The caret just outside the pill, and a note that is only being read,
    // have no link to open.
    editor.commands.setTextSelection(1)
    press({ metaKey: true })
    expect(onOpen).not.toHaveBeenCalled()

    caretInLink()
    editor.setEditable(false)
    press({ metaKey: true })
    expect(onOpen).not.toHaveBeenCalled()

    editor.destroy()
    ydoc.destroy()
  })
})

describe('EditorAutocomplete popup', () => {
  it('suggests workspace #tags when typing # and inserts the selected tag', () => {
    const ydoc = new Y.Doc()
    const host = document.createElement('div')
    const editorEl = document.createElement('div')
    const popupEl = document.createElement('div')
    host.appendChild(editorEl)
    host.appendChild(popupEl)
    document.body.appendChild(host)

    const editor = new Editor({
      element: editorEl,
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'content' }),
        Markdown.configure({ html: false }),
      ],
    })

    const root = createRoot(popupEl)
    roots.push(root)
    act(() => {
      root.render(
        <EditorAutocomplete
          editor={editor}
          editable
          notes={[{ id: 'n2', title: 'Roadmap' }]}
          tags={[
            { key: 'work', display: 'work', count: 3, depth: 0 },
            { key: 'work/clients', display: 'work/clients', count: 2, depth: 1 },
          ]}
          activeNoteId="n1"
        />
      )
    })

    act(() => {
      editor.commands.insertContent('Note #wo')
    })

    const options = Array.from(popupEl.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options.map((el) => el.textContent)).toEqual(['#work3', '#work/clients2'])

    act(() => {
      options[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })

    expect(editor.getText()).toContain('#work ')

    editor.destroy()
    ydoc.destroy()
  })

  it('suggests notes when typing [[ and inserts the selected wikilink', () => {
    const ydoc = new Y.Doc()
    const host = document.createElement('div')
    const editorEl = document.createElement('div')
    const popupEl = document.createElement('div')
    host.appendChild(editorEl)
    host.appendChild(popupEl)
    document.body.appendChild(host)

    const editor = new Editor({
      element: editorEl,
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'content' }),
        Markdown.configure({ html: false }),
      ],
    })

    const root = createRoot(popupEl)
    roots.push(root)
    act(() => {
      root.render(
        <EditorAutocomplete
          editor={editor}
          editable
          notes={[
            { id: 'n2', title: 'Roadmap' },
            { id: 'n3', title: 'Architecture' },
          ]}
          tags={[]}
          activeNoteId="n1"
        />
      )
    })

    act(() => {
      editor.commands.insertContent('See [[Ro')
    })

    const options = Array.from(popupEl.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options.some((el) => el.textContent?.includes('Roadmap'))).toBe(true)

    act(() => {
      options[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })

    expect(editor.getText()).toContain('[[Roadmap]]')

    editor.destroy()
    ydoc.destroy()
  })

  function mountPopup(content: string, notes: { id: string; title: string }[] = []) {
    const ydoc = new Y.Doc()
    const host = document.createElement('div')
    const editorEl = document.createElement('div')
    const popupEl = document.createElement('div')
    host.append(editorEl, popupEl)
    document.body.appendChild(host)
    const editor = new Editor({
      element: editorEl,
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'content' }),
        Markdown.configure({ html: false }),
      ],
    })
    const root = createRoot(popupEl)
    roots.push(root)
    act(() => {
      root.render(
        <EditorAutocomplete
          editor={editor}
          editable
          notes={notes}
          tags={[
            { key: 'work', display: 'work', count: 3, depth: 0 },
            { key: 'home', display: 'home', count: 2, depth: 0 },
          ]}
          activeNoteId="n1"
        />
      )
    })
    act(() => {
      // As typed: a string would be parsed as markdown, and `#` is a heading.
      editor.commands.insertContent({ type: 'text', text: content })
    })
    const press = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      act(() => {
        editor.view.dom.dispatchEvent(event)
      })
      return event
    }
    const options = () => Array.from(popupEl.querySelectorAll<HTMLElement>('[role="option"]'))
    const selected = () =>
      options().findIndex((option) => option.getAttribute('aria-selected') === 'true')
    const destroy = () => {
      editor.destroy()
      ydoc.destroy()
    }
    return { editor, press, options, selected, destroy }
  }

  it('leaves Enter and Tab to the editor after a bare #', () => {
    const { editor, press, options, selected, destroy } = mountPopup('#')
    expect(options()).toHaveLength(2)
    expect(selected()).toBe(-1)

    // A popup that opens under a resting pointer has not been chosen from.
    act(() => {
      options()[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(selected()).toBe(-1)

    expect(press('Tab').defaultPrevented).toBe(false)
    expect(editor.getText()).toBe('#')

    // The editor's own Enter: its heading rule turns `#` into the heading it was
    // the start of. The paragraph after it is the editor's trailing line.
    press('Enter')
    expect(editor.getJSON().content?.map((block) => block.type)).toEqual(['heading', 'paragraph'])
    expect(editor.getText().trim()).toBe('')
    expect(options()).toHaveLength(0)
    destroy()
  })

  it('breaks the line on Enter after a # that ends some text', () => {
    const { editor, press, options, destroy } = mountPopup('Item #')
    expect(options()).toHaveLength(2)
    press('Enter')
    expect(editor.getJSON().content?.map((block) => block.type)).toEqual(['paragraph', 'paragraph'])
    expect(editor.state.selection.$from.index(0)).toBe(1)
    expect(editor.getText().trim()).toBe('Item #')
    destroy()
  })

  it('still lets the arrows and Escape drive the list after a bare #', () => {
    const picked = mountPopup('#')
    picked.press('ArrowUp')
    expect(picked.selected()).toBe(1)
    picked.press('ArrowDown')
    expect(picked.selected()).toBe(0)
    picked.press('Enter')
    expect(picked.editor.getText()).toBe('#work ')
    picked.destroy()

    const dismissed = mountPopup('#')
    dismissed.press('Escape')
    expect(dismissed.options()).toHaveLength(0)
    expect(dismissed.editor.getText()).toBe('#')
    dismissed.destroy()
  })

  it('keeps the highlighted row when a remote edit lands, the trigger unchanged', () => {
    const { editor, press, selected, destroy } = mountPopup('#')
    press('ArrowUp')
    expect(selected()).toBe(1)

    // Another device's write fires `update` without moving this caret: the
    // trigger is the same `#`, so the arrow key's choice has to survive. A raw
    // transaction (not `insertContentAt`, which moves the selection) is the
    // closest the suite gets to a remote doc change.
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('x', 0))
    })
    expect(selected()).toBe(1)
    destroy()
  })

  it('accepts the first tag on Enter once a letter is typed', () => {
    const { editor, press, destroy } = mountPopup('#w')
    press('Enter')
    expect(editor.getText()).toBe('#work ')
    destroy()
  })

  it('inserts a title as text, whatever markup it looks like', () => {
    const title = 'A &amp; *B* <b>C</b>'
    const { editor, press, destroy } = mountPopup('[[A', [{ id: 'n2', title }])
    press('Enter')
    expect(editor.getText()).toBe(`[[${title}]]`)
    destroy()
  })
})
