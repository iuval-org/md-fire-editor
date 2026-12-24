import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { t } from '../../i18n/index.ts'
import { WIKILINK_RE, parseWikilinkTarget } from '../../lib/wikilinks'

/** Test seam: lets a test assert that the wikilink decoration set is reused. */
export const wikilinkHighlightKey = new PluginKey<DecorationSet>('wikilinkHighlight')

function buildDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = []

  doc.descendants((node, pos, parent) => {
    if (!node.isText || !node.text) return
    if (node.marks.some((mark) => mark.type.name === 'code')) return
    if (parent?.type.name === 'codeBlock') return

    for (const match of node.text.matchAll(WIKILINK_RE)) {
      const start = pos + (match.index ?? 0)
      const end = start + match[0].length
      const parsed = parseWikilinkTarget(match[1])
      if (!parsed.target) continue
      decorations.push(
        Decoration.inline(start, end, {
          class: 'wikilink-pill',
          'data-wikilink-target': parsed.target,
          role: 'link',
          title: t('editor.openWikilinkHint', { target: parsed.target }),
        })
      )
    }
  })

  return DecorationSet.create(doc, decorations)
}

function linkTargetOf(event: Event): string | undefined {
  return (event.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-wikilink-target]')
    ?.dataset.wikilinkTarget
}

/**
 * The `[[wikilink]]` the caret sits inside, if any.
 *
 * A decoration is not an element that can take focus, so the keyboard path is
 * the caret: arrow into a link, then Cmd/Ctrl+Enter. One character per leaf node
 * keeps the offsets of `textBetween` equal to document positions.
 */
function linkTargetAtCaret(state: EditorState): string | undefined {
  const { selection } = state
  if (!selection.empty) return undefined
  const { $from } = selection
  if (!$from.parent.isTextblock) return undefined
  if ($from.parent.type.name === 'codeBlock') return undefined
  if ($from.marks().some((mark) => mark.type.name === 'code')) return undefined

  const text = $from.parent.textBetween(0, $from.parent.content.size, undefined, '\ufffc')
  const offset = $from.parentOffset
  for (const match of text.matchAll(WIKILINK_RE)) {
    const start = match.index ?? 0
    // Strictly inside: the caret at either end is before `[[` or after `]]`.
    if (offset <= start || offset >= start + match[0].length) continue
    return parseWikilinkTarget(match[1]).target || undefined
  }
  return undefined
}

/** What a click cannot say by itself: how the press that led to it began. */
interface Press {
  touch: boolean
  /** The editor already had the caret, so the press may be placing it. */
  editing: boolean
}

/**
 * Whether a click opens the link or belongs to the caret.
 *
 * Opening a link navigates away, and creates the note when it does not exist, so
 * a plain click in editable text only ever places the caret; Cmd/Ctrl+click
 * opens. Two cases have no caret to protect: a read-only note, and a finger
 * tapping a note that is being read. A phone has no modifier key, so without the
 * latter its links could not be opened at all; once editing, a tap is the caret's.
 */
function followsLink(event: MouseEvent, editable: boolean, press: Press): boolean {
  if (event.metaKey || event.ctrlKey || !editable) return true
  return press.touch && !press.editing
}

export interface WikilinkHighlightOptions {
  /** Called when a user follows a `[[wikilink]]` (see `followsLink`). */
  onOpen?: (target: string) => void
}

/**
 * Renders `[[wikilinks]]` as clickable links inside the editor, like Obsidian.
 *
 * Decorations are view-only, so they never enter the Yjs document and preserve
 * exact markdown round-tripping. The decoration set is cached in plugin state
 * and rebuilt only when `tr.docChanged`. A pointer is not the only way in: with
 * the caret inside a link, Cmd/Ctrl+Enter opens it.
 */
export const WikilinkHighlight = Extension.create<WikilinkHighlightOptions>({
  name: 'wikilinkHighlight',

  addOptions() {
    return {
      onOpen: undefined,
    }
  },

  addProseMirrorPlugins() {
    const extension = this
    let press: Press = { touch: false, editing: false }
    return [
      new Plugin<DecorationSet>({
        key: wikilinkHighlightKey,
        state: {
          init: (_config, state: EditorState) => buildDecorations(state.doc),
          apply: (tr: Transaction, previous: DecorationSet) =>
            tr.docChanged ? buildDecorations(tr.doc) : previous,
        },
        props: {
          decorations(state: EditorState) {
            return wikilinkHighlightKey.getState(state) ?? null
          },
          handleKeyDown(view, event) {
            const onOpen = extension.options.onOpen
            if (!onOpen || event.key !== 'Enter') return false
            // The click's own modifier: a bare Enter is still the line break.
            // (ProseMirror only offers this hook to an editable note, and the
            // read-only body is not reachable by keyboard at all.)
            if (!(event.metaKey || event.ctrlKey)) return false
            const target = linkTargetAtCaret(view.state)
            if (!target) return false
            event.preventDefault()
            onOpen(target)
            return true
          },
          handleDOMEvents: {
            pointerdown(view, event) {
              // Read here: by the time `click` fires the press has moved focus.
              press = { touch: event.pointerType === 'touch', editing: view.hasFocus() }
              return false
            },
            mousedown(_view, event) {
              // ProseMirror turns Cmd+click into selecting the whole paragraph,
              // which would leave it selected behind the note that just opened.
              if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false
              if (!extension.options.onOpen || !linkTargetOf(event)) return false
              event.preventDefault()
              return true
            },
            click(view, event) {
              const onOpen = extension.options.onOpen
              const linkTarget = linkTargetOf(event)
              if (!onOpen || !linkTarget) return false
              if (!followsLink(event, view.editable, press)) return false
              event.preventDefault()
              onOpen(linkTarget)
              return true
            },
          },
        },
      }),
    ]
  },
})
