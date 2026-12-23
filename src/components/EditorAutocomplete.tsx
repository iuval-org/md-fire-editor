import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { FileText, Hash, Plus } from 'lucide-react'
import { useT } from '../i18n/index.ts'
import type { TagNode } from '../lib/tags'
import { getAutocompleteTrigger, type AutocompleteTrigger } from '../lib/wikilinks'

export interface AutocompleteNote {
  id: string
  title: string
}

interface AutocompleteItem {
  id: string
  label: string
  insertText: string
  kind: 'note' | 'create-note' | 'tag'
  meta?: string
}

interface EditorAutocompleteProps {
  editor: Editor | null
  editable: boolean
  notes: AutocompleteNote[]
  tags: TagNode[]
  activeNoteId: string
}

interface TriggerState {
  trigger: AutocompleteTrigger
  from: number
  to: number
  top: number
  left: number
}

const MAX_ITEMS = 8

/**
 * The option selected when the popup opens. A `#` on its own may be the start of
 * a heading, so nothing is selected yet: Enter and Tab stay with the editor until
 * the user types a letter or picks an option with the arrows.
 */
function initialIndex(trigger: AutocompleteTrigger): number {
  return trigger.kind === 'tag' && trigger.query === '' ? -1 : 0
}

function computeTriggerState(editor: Editor): TriggerState | null {
  if (editor.isDestroyed || !editor.isEditable) return null
  const { selection } = editor.state
  if (!selection.empty) return null
  const { $from } = selection
  if ($from.parent.type.name === 'codeBlock') return null
  if ($from.marks().some((mark) => mark.type.name === 'code')) return null

  const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\n')
  const trigger = getAutocompleteTrigger(textBefore)
  if (!trigger) return null

  const to = selection.from
  const from = to - trigger.replaceLength

  let top = 28
  let left = 0
  try {
    const coords = editor.view.coordsAtPos(to)
    const parentRect = editor.view.dom.parentElement?.getBoundingClientRect()
    if (parentRect && (coords.bottom > 0 || coords.left > 0)) {
      top = coords.bottom - parentRect.top + 4
      left = Math.max(0, Math.min(coords.left - parentRect.left, Math.max(0, parentRect.width - 240)))
    }
  } catch {
    // jsdom / detached layout fallback
  }

  return { trigger, from, to, top, left }
}

/**
 * Inline autocomplete popup for `[[wikilinks]]` and `#tags`.
 *
 * View-only until the user picks an item: nothing enters the Yjs document
 * during browsing or filtering.
 */
export function EditorAutocomplete({
  editor,
  editable,
  notes,
  tags,
  activeNoteId,
}: EditorAutocompleteProps) {
  const t = useT()
  const [state, setState] = useState<TriggerState | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  /**
   * The trigger the highlight belongs to, by identity — `kind` and `query`, not
   * the absolute position. A write from another device fires `update` and can
   * shift the offsets of the `#`/`[[` the caret sits in; that is no reason to
   * drop the row the arrow keys just picked. Only typing resets the selection.
   */
  const triggerRef = useRef<{ kind: string; query: string } | null>(null)

  const items = useMemo<AutocompleteItem[]>(() => {
    if (!state) return []
    const q = state.trigger.query.trim().toLowerCase()

    if (state.trigger.kind === 'wikilink') {
      const candidates = notes
        .filter((note) => note.id !== activeNoteId && note.title.trim().length > 0)
        .filter((note) => !q || note.title.toLowerCase().includes(q))
        .sort((a, b) => {
          const aStarts = q && a.title.toLowerCase().startsWith(q) ? 0 : 1
          const bStarts = q && b.title.toLowerCase().startsWith(q) ? 0 : 1
          return aStarts - bStarts || a.title.localeCompare(b.title)
        })
        .slice(0, MAX_ITEMS)
        .map<AutocompleteItem>((note) => ({
          id: `note:${note.id}`,
          label: note.title,
          insertText: `[[${note.title}]]`,
          kind: 'note',
        }))

      const hasExact =
        q.length > 0 && notes.some((note) => note.title.trim().toLowerCase() === q)
      if (state.trigger.query.trim().length > 0 && !hasExact) {
        const raw = state.trigger.query.trim()
        candidates.push({
          id: `create:${raw}`,
          label: raw,
          insertText: `[[${raw}]]`,
          kind: 'create-note',
          meta: t('autocomplete.createNote'),
        })
      }
      return candidates
    }

    return tags
      .filter((node) => !q || node.key.includes(q) || node.display.toLowerCase().includes(q))
      .sort((a, b) => {
        const aStarts = q && a.key.startsWith(q) ? 0 : 1
        const bStarts = q && b.key.startsWith(q) ? 0 : 1
        return aStarts - bStarts || b.count - a.count || a.key.localeCompare(b.key)
      })
      .slice(0, MAX_ITEMS)
      .map<AutocompleteItem>((node) => ({
        id: `tag:${node.key}`,
        label: `#${node.display}`,
        insertText: `#${node.display} `,
        kind: 'tag',
        meta: String(node.count),
      }))
  }, [state, notes, tags, activeNoteId, t])

  const applyItem = useCallback(
    (item: AutocompleteItem) => {
      if (!editor || editor.isDestroyed || !state) return
      editor
        .chain()
        .focus()
        // A text node, not a string: a string is parsed as markup, and a title
        // like `a *b* &amp; c` would come out changed.
        .insertContentAt({ from: state.from, to: state.to }, { type: 'text', text: item.insertText })
        .run()
      setState(null)
      setSelectedIndex(0)
      setDismissedAt(null)
      triggerRef.current = null
    },
    [editor, state]
  )

  useEffect(() => {
    if (!editor || editor.isDestroyed || !editable) {
      setState(null)
      return
    }

    const refresh = () => {
      const next = computeTriggerState(editor)
      if (!next) {
        setState(null)
        setDismissedAt(null)
        triggerRef.current = null
        return
      }
      if (dismissedAt !== null && next.from === dismissedAt) {
        setState(null)
        return
      }
      if (dismissedAt !== null && next.from !== dismissedAt) {
        setDismissedAt(null)
      }
      const last = triggerRef.current
      const same =
        last !== null && last.kind === next.trigger.kind && last.query === next.trigger.query
      triggerRef.current = { kind: next.trigger.kind, query: next.trigger.query }
      setState(next)
      if (!same) setSelectedIndex(initialIndex(next.trigger))
    }

    const handleBlur = () => {
      setState(null)
      triggerRef.current = null
    }

    editor.on('selectionUpdate', refresh)
    editor.on('update', refresh)
    editor.on('blur', handleBlur)
    return () => {
      editor.off('selectionUpdate', refresh)
      editor.off('update', refresh)
      editor.off('blur', handleBlur)
    }
  }, [editor, editable, dismissedAt])

  useEffect(() => {
    if (!editor || editor.isDestroyed || !state || items.length === 0) return

    const dom = editor.view.dom
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        setSelectedIndex((prev) => (prev + 1) % items.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        setSelectedIndex((prev) => (prev <= 0 ? items.length : prev) - 1)
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        if (selectedIndex < 0) return
        event.preventDefault()
        event.stopPropagation()
        const chosen = items[Math.min(selectedIndex, items.length - 1)]
        if (chosen) applyItem(chosen)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setDismissedAt(state.from)
        setState(null)
        triggerRef.current = null
      }
    }

    dom.addEventListener('keydown', onKeyDown, true)
    return () => dom.removeEventListener('keydown', onKeyDown, true)
  }, [editor, state, items, selectedIndex, applyItem])

  if (!state || items.length === 0) return null

  return (
    <div
      className="editor-autocomplete"
      role="listbox"
      aria-label={
        state.trigger.kind === 'wikilink'
          ? t('autocomplete.wikilinks')
          : t('autocomplete.tags')
      }
      style={{ top: state.top, left: state.left }}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={index === selectedIndex}
          className={`editor-autocomplete-item${index === selectedIndex ? ' is-active' : ''}`}
          onMouseDown={(event) => {
            event.preventDefault()
            applyItem(item)
          }}
          onMouseEnter={() => {
            // The popup can open under a resting pointer: that is not a choice.
            if (initialIndex(state.trigger) >= 0) setSelectedIndex(index)
          }}
        >
          <span className="editor-autocomplete-icon" aria-hidden="true">
            {item.kind === 'tag' ? (
              <Hash size={12} />
            ) : item.kind === 'create-note' ? (
              <Plus size={12} />
            ) : (
              <FileText size={12} />
            )}
          </span>
          <span className="editor-autocomplete-label">{item.label}</span>
          {item.meta && <span className="editor-autocomplete-meta">{item.meta}</span>}
        </button>
      ))}
    </div>
  )
}
