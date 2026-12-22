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
 * and rebuilt only when `tr.docChanged`.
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
