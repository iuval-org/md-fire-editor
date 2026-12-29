import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { EditorContent, useEditor } from '@tiptap/react'
import { isChangeOrigin } from '@tiptap/extension-collaboration'
import { Loader2 } from 'lucide-react'
import { useT } from '../i18n/index.ts'
import type { ProviderStatus, SyncStats } from '../lib/collab/provider'
import type { NoteCipher } from '../lib/encryptedNotes'
import { acquireNoteSession } from '../lib/collab/noteSession'
import type { AwarenessUser, CollabUser } from '../lib/collab/awareness'
import { MAX_MARKDOWN_BYTES, type Note } from '../lib/notes'
import { colorForUid } from '../lib/collab/presenceColors'
import { buildEditorExtensions } from '../lib/editor/extensions'
import { setContentOutsideHistory } from '../lib/editor/content'
import { MarkdownEmitter } from '../lib/editor/markdownEmitter'
import {
  isImageFile,
  isProxyAttachmentUrl,
  isSupportedAttachmentFile,
  openProxyAttachment,
  uploadAttachment,
  uploadErrorMessage,
} from '../lib/attachments'
import { proxyEnabled } from '../lib/proxy'
import { EditorToolbar } from './EditorToolbar'
import { EditorAutocomplete, type AutocompleteNote } from './EditorAutocomplete'
import { UploadNotice } from './UploadNotice'
import type { TagNode } from '../lib/tags'

/** The editor's own markdown serialiser (tiptap-markdown). */
type MarkdownStorage = { markdown: { getMarkdown(): string } }

export function markdownOf(editor: Editor | null): string {
  // A destroyed editor keeps its object but loses its storage (`destroy()` resets
  // `extensionStorage` to `{}`), so `storage.markdown` is undefined and this used
  // to throw. Tiptap's React adapter destroys on a 1 ms timer, and a parent state
  // update landing inside that window re-runs the effects below with the dead
  // instance — which is exactly what a visitor's first frame does: the seed opens
  // two tabs, so the pane's editor unmounts while the body is still arriving.
  if (!editor || editor.isDestroyed) return ''
  const storage = (editor.storage as unknown as Partial<MarkdownStorage>).markdown
  if (!storage) return ''
  return storage.getMarkdown()
}

interface CollaborativeEditorProps {
  note: Note
  /** Markdown body without the frontmatter (the editor must not see it). */
  body: string
  uid: string
  userName: string
  editable: boolean
  onMarkdownChange: (markdown: string) => void
  onPresence: (users: AwarenessUser[]) => void
  onStatus: (status: ProviderStatus) => void
  onStats?: (stats: SyncStats) => void
  /** Phones get a formatting bar, since there are no markdown keys. */
  isMobile?: boolean
  /**
   * A visitor's draft: same editor, no Firestore document behind it. The
   * document lives in memory and the body is persisted by the caller.
   */
  local?: boolean
  /** Overrides the empty-document placeholder (the visitor's welcome text). */
  placeholder?: string
  /**
   * Bumped when the body has to take the caret — Enter on the title, the way
   * Obsidian moves from a note's name to its first line. Every other change of
   * this number is a fresh request; 0 means "never asked".
   */
  focusSignal?: number
  /** Active workspace notes for `[[wikilink]]` autocomplete. */
  autocompleteNotes?: AutocompleteNote[]
  /** Workspace tags for `#tag` autocomplete. */
  autocompleteTags?: TagNode[]
  /** Called when a user clicks a `[[wikilink]]` in the editor. */
  onOpenWikilink?: (target: string) => void
  /** Optional fmd1 cipher for end-to-end encrypted notes. */
  cipher?: NoteCipher
}

export function CollaborativeEditor({
  note,
  body,
  uid,
  userName,
  editable,
  onMarkdownChange,
  onPresence,
  onStatus,
  onStats,
  isMobile = false,
  local = false,
  placeholder,
  focusSignal = 0,
  autocompleteNotes = [],
  autocompleteTags = [],
  onOpenWikilink,
  cipher,
}: CollaborativeEditorProps) {
  const t = useT()
  const [focused, setFocused] = useState(false)
  const changeRef = useRef(onMarkdownChange)
  const wikilinkRef = useRef(onOpenWikilink)
  useEffect(() => {
    changeRef.current = onMarkdownChange
  }, [onMarkdownChange])
  useEffect(() => {
    wikilinkRef.current = onOpenWikilink
  }, [onOpenWikilink])

  // Serialising the editor back to markdown costs a copy of the body (0,55 ms for
  // 100 KB), so it happens once per burst of typing instead of once per
  // keystroke. The emitter also remembers what this editor already said: anything
  // else arriving on the note document is an external edit (the agent CLI,
  // another device) and must be applied to the shared Y document so every client
  // converges on it.
  const [emitter] = useState(() => new MarkdownEmitter({ initial: body }))

  useEffect(() => () => emitter.dispose(), [emitter])

  const userInfo: CollabUser = useMemo(
    () => ({ name: userName, color: colorForUid(uid) }),
    [userName, uid]
  )

  // The Yjs document, its Firestore transport and the presence channel come
  // from the shared per-note session, so two panes showing the same note share
  // one document instead of syncing against each other. They exist on the first
  // render because the editor extensions need real instances.
  const owner = useId()
  const [session] = useState(() =>
    acquireNoteSession(note.id, uid, userInfo, owner, local, undefined, cipher)
  )

  useEffect(() => () => session.release(owner), [session, owner])

  /**
   * A durable draft (unsent edits from the last session) is applied after the
   * first render. Until it lands, neither the seed nor the external-write
   * reconcile may run: both write the note body over the document, and the
   * recovered text is newer than that body.
   */
  const [localReady, setLocalReady] = useState(!session.pendingOnDisk)
  useEffect(() => {
    if (localReady) return
    let alive = true
    void session.whenLocalStateReady.then(() => {
      if (alive) setLocalReady(true)
    })
    return () => {
      alive = false
    }
  }, [session, localReady])

  // Report provider counters periodically so the usage page stays cheap (one
  // write every 30 s at most, never per keystroke).
  useEffect(() => {
    if (!onStats) return
    const tick = () => onStats({ ...session.stats })
    tick()
    const timer = setInterval(tick, 30_000)
    return () => {
      clearInterval(timer)
      tick()
    }
  }, [session, onStats])

  useEffect(() => {
    const offStatus = session.provider.onStatus(onStatus)
    const offUsers = session.awareness.onUserChange(onPresence)
    return () => {
      offUsers()
      offStatus()
    }
  }, [session, onPresence, onStatus])

  const extensions = useMemo(
    () =>
      buildEditorExtensions({
        doc: session.doc,
        awareness: session.awareness,
        user: userInfo,
        placeholder,
        onOpenWikilink: (target) => wikilinkRef.current?.(target),
      }),
    [session, userInfo, placeholder]
  )

  const [uploadErrors, setUploadErrors] = useState<string[]>([])
  const editableRef = useRef(editable)
  const localRef = useRef(local)
  const noteIdRef = useRef(note.id)
  useEffect(() => {
    editableRef.current = editable
    localRef.current = local
    noteIdRef.current = note.id
  }, [editable, local, note.id])

  const uploadAndInsertFiles = useMemo(
    () => (instance: Editor, files: File[]) => {
      if (!editableRef.current || localRef.current || !proxyEnabled) return false
      const supported = files.filter(isSupportedAttachmentFile)
      if (supported.length === 0) return false
      setUploadErrors([])
      for (const file of supported) {
        void uploadAttachment(noteIdRef.current, file)
          .then((att) => {
            if (instance.isDestroyed) return
            if (isImageFile(file)) {
              instance.chain().focus().insertContent({
                type: 'image',
                attrs: { src: att.url, alt: att.name },
              }).run()
            } else {
              instance.chain().focus().insertContent({
                type: 'text',
                text: att.name,
                marks: [{ type: 'link', attrs: { href: att.url } }],
              }).run()
            }
          })
          .catch((error: unknown) => {
            // The note is untouched; what the person needs is the reason.
            const message = uploadErrorMessage(error, file.name)
            setUploadErrors((prev) => (prev.includes(message) ? prev : [...prev, message]))
          })
      }
      return true
    },
    []
  )

  const editor = useEditor(
    {
      extensions,
      editorProps: {
        // The body is a textbox to a screen reader: without a name it is
        // announced as "textbox" and nothing else.
        attributes: {
          class: 'md-editor-content',
          spellcheck: 'true',
          'aria-label': t('note.bodyLabel'),
        },
        handlePaste: (view, event) => {
          const files = Array.from(event.clipboardData?.files ?? [])
          if (files.length === 0) return false
          const instance = (view as unknown as { editor?: Editor }).editor
          if (!instance) return false
          return uploadAndInsertFiles(instance, files)
        },
        handleDrop: (view, event, _slice, moved) => {
          if (moved) return false
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (files.length === 0) return false
          const instance = (view as unknown as { editor?: Editor }).editor
          if (!instance) return false
          return uploadAndInsertFiles(instance, files)
        },
        handleClick: (_view, _pos, event) => {
          const target = event.target as HTMLElement | null
          const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
          if (!anchor) return false
          const href = anchor.getAttribute('href') ?? ''
          if (!isProxyAttachmentUrl(href)) return false
          event.preventDefault()
          void openProxyAttachment(href)
          return true
        },
      },
      onCreate: ({ editor: instance }) => {
        emitter.configure({
          serialize: () => markdownOf(instance),
          emit: (markdown) => {
            if (markdown.length <= MAX_MARKDOWN_BYTES) changeRef.current(markdown)
          },
        })
        const seed = () => {
          if (instance.isDestroyed) return
          const fragment = session.doc.getXmlFragment('content')
          // Only the first view of a note may seed it: the second one renders
          // what the shared document already holds.
          if (session.claimSeed(owner) && fragment.length === 0 && body.trim()) {
            setContentOutsideHistory(instance, body)
          }
          // Seeding fires `update` too. Emitting that echo made every *open* bump
          // `updatedAt`, reordering the note inside its folder.
          const markdown = markdownOf(instance)
          emitter.adopt(markdown)
          // A recovered draft is newer than the body the note carries: publish
          // it so the note — and the reconcile below — agree with what is on
          // screen instead of replacing it with the older text. Only the
          // recovery path does this, and it always runs after the render.
          if (session.pendingOnDisk && markdown !== body) changeRef.current(markdown)
        }
        // A recovered draft is applied asynchronously. Seeding before it lands
        // would insert the body a second time, on top of the recovered text.
        if (session.pendingOnDisk) void session.whenLocalStateReady.then(seed)
        else seed()
      },
      onUpdate: ({ transaction }) => {
        // A Yjs-originated change comes from another view (a split showing the
        // same note) or another device. Writing it back would duplicate the save
        // and, between two views, ping-pong the same content forever.
        if (isChangeOrigin(transaction)) return
        emitter.markDirty()
      },
    },
    [session, userInfo]
  )

  // `useEditor` builds the instance in a `useState` initialiser, so `onCreate`
  // fires during render — setting state from there warns ("update on a component
  // that hasn't mounted yet"). "Ready" is just "the instance exists", so derive
  // it: no render-phase update, no extra commit.
  const ready = Boolean(editor)

  // Reconcile external writes (agent CLI, another device, an import). The
  // shared document has one writer: if every view applied the note's markdown,
  // two panes showing the same note would insert it twice.
  /** The body the note carried before a recovered draft was applied. */
  const staleBodyRef = useRef<string | null>(session.pendingOnDisk ? (body ?? '') : null)
  useEffect(() => {
    if (!editor || editor.isDestroyed || !session.isPrimary(owner) || !localReady) return
    const incoming = body ?? ''
    // The note has not caught up with the recovered draft yet: applying its old
    // body would delete the text that was just recovered.
    if (staleBodyRef.current !== null && incoming === staleBodyRef.current) return
    staleBodyRef.current = null
    const current = markdownOf(editor)
    if (!incoming || incoming === current) return
    // Adopt before applying: the `update` this triggers must not look like a
    // local edit (it would be written straight back).
    emitter.adopt(incoming)
    setContentOutsideHistory(editor, incoming)
  }, [editor, body, emitter, session, owner, localReady])

  useEffect(() => {
    if (!focusSignal || !ready || !editor || editor.isDestroyed || !editable) return
    // `start`: the caret lands at the top of the body, not after the last word.
    editor.commands.focus('start', { scrollIntoView: false })
  }, [editor, editable, focusSignal, ready])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.setEditable(editable)
    editor.setOptions({
      editorProps: {
        attributes: {
          class: 'md-editor-content',
          spellcheck: 'true',
          'aria-readonly': editable ? 'false' : 'true',
          'aria-label': t('note.bodyLabel'),
        },
        handlePaste: (_view, event) => {
          const files = Array.from(event.clipboardData?.files ?? [])
          if (files.length === 0) return false
          return uploadAndInsertFiles(editor, files)
        },
        handleDrop: (_view, event, _slice, moved) => {
          if (moved) return false
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (files.length === 0) return false
          return uploadAndInsertFiles(editor, files)
        },
        // Tiptap's setOptions replaces editorProps wholesale, so the click
        // handler from useEditor must be repeated here or it is silently lost.
        handleClick: (_view, _pos, event) => {
          const target = event.target as HTMLElement | null
          const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
          if (!anchor) return false
          const href = anchor.getAttribute('href') ?? ''
          if (!isProxyAttachmentUrl(href)) return false
          event.preventDefault()
          void openProxyAttachment(href)
          return true
        },
      },
    })
  }, [editor, editable, t])

  return (
    // React's onFocus/onBlur are focusin/focusout, so they still fire when
    // Tiptap recreates the editable node after a `setOptions` call.
    <div
      style={{ position: 'relative' }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {!ready && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            color: 'light-dark(var(--color-muted), var(--color-muted-dark))',
            fontSize: 12.5,
            pointerEvents: 'none',
          }}
        >
          <Loader2 size={14} className="spin" /> {t('editor.connecting')}
        </div>
      )}
      {!editable && (
        <p className="readonly-note">{t('editor.readOnly')}</p>
      )}
      <UploadNotice messages={uploadErrors} onDismiss={() => setUploadErrors([])} />
      <EditorContent editor={editor} />
      {editable && editor && (
        <EditorAutocomplete
          editor={editor}
          editable={editable}
          notes={autocompleteNotes}
          tags={autocompleteTags}
          activeNoteId={note.id}
        />
      )}
      {isMobile && editable && editor && <EditorToolbar editor={editor} visible={focused} />}
    </div>
  )
}
