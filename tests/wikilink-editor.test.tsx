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
})
