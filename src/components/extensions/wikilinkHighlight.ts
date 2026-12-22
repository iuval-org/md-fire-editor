import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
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
          title: parsed.alias ? `${parsed.alias} → ${parsed.target}` : parsed.target,
        })
      )
    }
  })

  return DecorationSet.create(doc, decorations)
}

export interface WikilinkHighlightOptions {
  /** Called when a user clicks (or Cmd/Ctrl+Clicks) a `[[wikilink]]`. */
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
            click(_view, event) {
              const onOpen = extension.options.onOpen
              if (!onOpen) return false
              const target = (event.target as HTMLElement | null)?.closest?.<HTMLElement>(
                '[data-wikilink-target]'
              )
              const linkTarget = target?.dataset.wikilinkTarget
              if (!linkTarget) return false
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
