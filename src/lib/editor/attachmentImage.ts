import { Node, mergeAttributes } from '@tiptap/core'
import { isProxyAttachmentUrl, resolveAttachmentObjectUrl } from '../attachments'

/**
 * Inline image node for standard Markdown `![alt](src)` without pulling in an
 * extra `@tiptap/extension-image` package.
 *
 * Proxy attachment URLs require an `Authorization: Bearer` header, which a
 * plain `<img>` cannot send. The nodeView fetches those URLs once into a cached
 * `blob:` URL while keeping the canonical `src` attribute persisted in Yjs and
 * Markdown.
 */
export const AttachmentImage = Node.create({
  name: 'image',
  group: 'inline',
  inline: true,
  draggable: true,
  selectable: true,
  atom: true,

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
    }
  },

  parseHTML() {
    return [{ tag: 'img[src]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes({ class: 'md-image' }, HTMLAttributes)]
  },

  addNodeView() {
    return ({ node }) => {
      const img = document.createElement('img')
      img.className = 'md-image'
      const apply = (src: string | null, alt: string | null, title: string | null) => {
        if (alt != null) img.alt = alt
        if (title != null) img.title = title
        if (!src) return
        if (isProxyAttachmentUrl(src)) {
          img.dataset.attachmentSrc = src
          void resolveAttachmentObjectUrl(src).then((resolved) => {
            if (resolved && img.dataset.attachmentSrc === src) img.src = resolved
          })
        } else {
          delete img.dataset.attachmentSrc
          img.src = src
        }
      }
      apply(node.attrs.src ?? null, node.attrs.alt ?? null, node.attrs.title ?? null)
      return {
        dom: img,
        update(updated) {
          if (updated.type.name !== 'image') return false
          apply(updated.attrs.src ?? null, updated.attrs.alt ?? null, updated.attrs.title ?? null)
          return true
        },
      }
    }
  },

  addStorage() {
    return {
      markdown: {
        serialize(
          state: { write: (text: string) => void; esc: (text: string) => string },
          node: { attrs: { src?: string; alt?: string; title?: string } }
        ) {
          const alt = state.esc(node.attrs.alt ?? '')
          const src = node.attrs.src ?? ''
          const title = node.attrs.title ? ` "${node.attrs.title.replace(/"/g, '\\"')}"` : ''
          state.write(`![${alt}](${src}${title})`)
        },
        parse: {},
      },
    }
  },
})
