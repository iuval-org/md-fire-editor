import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CollaborativeEditor } from './CollaborativeEditor'
import { NotePanels, type PropertyChange } from './NotePanels'
import { TabStrip } from './TabStrip'
import { PaneDropTarget } from './PaneDropTarget'
import type { DropZone, TabDragSource } from '../lib/tabDrag'
import {
  isEncryptedNote,
  mergeDeferred,
  noteCanEdit,
  noteStamp,
  rekeyEncryptedNote,
  saveEncryptedNoteContent,
  saveNoteContent,
  MAX_MARKDOWN_BYTES,
  type DeferredWrite,
  type Folder,
  type Note,
} from '../lib/notes'
import { findBacklinks, type Backlink } from '../lib/wikilinks'
import { loadLinkIndex } from '../lib/backlinkIndex'
import { MAX_CANVAS_CHARS, canvasTagsOf } from '../lib/canvas/model'
import { isLocalMode } from '../lib/localStore'
import type { CanvasFileRef } from '../lib/canvas/files'
import { useT } from '../i18n/index.ts'
import { DocCrumbs } from './DocCrumbs'
import { joinFrontmatter, sameMarkdown, splitFrontmatter } from '../lib/markdown'
import { extractTags, type TagNode } from '../lib/tags'
import { parseProperties, setProperty } from '../lib/properties'
import type { AwarenessUser } from '../lib/collab/awareness'
import type { ProviderStatus, SyncStats } from '../lib/collab/provider'
import {
  encryptedFoldersEnabled,
  folderKeyId,
  needsNoteRekey,
  type NoteCipher,
} from '../lib/encryptedNotes'
import type { PaneLeaf } from '../lib/panes'

/**
 * The canvas surface, out of the boot path.
 *
 * `CanvasEditor` drags in the whole canvas model and its interaction layer — a
 * text note, which is what the first paint almost always is, needs none of it.
 * The `lazy()` boundary keeps that code in its own chunk so opening a note does
 * not pay for a surface it will not show. The fallback reserves the surface's
 * box so nothing moves when the chunk lands.
 */
const CanvasEditor = lazy(() =>
  import('./CanvasEditor').then((module) => ({ default: module.CanvasEditor }))
)

interface NoteDocumentProps {
  note: Note
  uid: string
  userName: string
  folders: Folder[]
  isMobile: boolean
  /** The note document is still being written: edits wait for it. */
  creating: boolean
  /** Every note as an Obsidian vault path: `file` cards resolve against it. */
  canvasFiles: CanvasFileRef[]
  /** Active workspace notes for `[[wikilink]]` autocomplete and backlinks. */
  allNotes?: Note[]
  /** Workspace tags for `#tag` autocomplete. */
  tagTree?: TagNode[]
  onOpenNote: (noteId: string) => void
  onOpenWikilink?: (target: string) => void
  onTagClick: (tag: string) => void
  onRenameTag: () => void
  onPresence: (users: AwarenessUser[]) => void
  onStatus: (status: ProviderStatus) => void
  onStats?: (stats: SyncStats) => void
  /** Note content key for saving encrypted notes when unlocked. */
  noteKey?: CryptoKey
  /** Note cipher passed to the collaborative editor for encrypted notes. */
  noteCipher?: NoteCipher
  /** Folder key for the note's folder (used to re-key the note on first save after rotation). */
  folderKey?: CryptoKey
  /** Called after an encrypted note is re-keyed so parent updates keyrings/ciphers. */
  onNoteRekeyed?: (noteId: string, result: { ck: CryptoKey; noteEpoch: number; keyEpoch: number }) => void
  /**
   * Bumped when the title is asked for from outside the pane (Space on the
   * tree row). A counter, not a boolean, so asking twice works twice.
   */
  focusTitle?: number
}

/**
 * One note: title, metadata and the collaborative editor, with its own debounced
 * save timers. It is keyed by note id, so switching tabs can never carry an
 * unsaved edit (or a stale frontmatter) into the next document.
 */
function NoteDocument({
  note,
  uid,
  userName,
  folders,
  isMobile,
  creating,
  canvasFiles,
  allNotes = [],
  tagTree = [],
  onOpenNote,
  onOpenWikilink,
  onTagClick,
  onRenameTag,
  onPresence,
  onStatus,
  onStats,
  noteKey,
  noteCipher,
  folderKey,
  onNoteRekeyed,
  focusTitle = 0,
}: NoteDocumentProps) {
  const t = useT()
  const [title, setTitle] = useState(note.title)
  const titleFocused = useRef(false)
  const frontmatterRef = useRef('')
  const markdownRef = useRef('')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const titleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * Edits made between opening the tab and the note document landing. The
   * document does not exist yet, so writing would be rejected; they are merged
   * here and flushed the moment it exists.
   */
  const deferred = useRef<DeferredWrite | null>(null)
  /**
   * Read at write time, not captured: a debounce armed before the document
   * existed must still be able to write once it does (a closure would defer the
   * edit forever and lose it).
   */
  const creatingRef = useRef(creating)

  const editable = noteCanEdit(note, folders, uid)
  const isCanvas = note.kind === 'canvas'
  /**
   * Read once: `creating` turns false the moment the document lands, and the
   * caret still has to reach a field that mounted while it was true.
   */
  const [justCreated] = useState(creating)
  const titleRef = useRef<HTMLInputElement>(null)
  /** Bumped on Enter in the title: the body takes the caret from there. */
  const [bodyFocus, setBodyFocus] = useState(0)
  const [backlinks, setBacklinks] = useState<Backlink[] | null>(null)
  const [backlinksLoading, setBacklinksLoading] = useState(false)
  const [backlinksFailed, setBacklinksFailed] = useState(false)

  const handleToggleBacklinks = useCallback(
    (open: boolean) => {
      if (!open || isCanvas) return
      const others = allNotes.filter((candidate) => candidate.id !== note.id && !candidate.deletedAt)
      if (others.length === 0) {
        setBacklinks([])
        setBacklinksFailed(false)
        return
      }
      setBacklinksLoading(true)
      void loadLinkIndex(others)
        .then(({ links, failed }) => {
          setBacklinks(findBacklinks(title || note.title, others, links, note.id))
          setBacklinksFailed(failed.length > 0)
        })
        .catch(() => setBacklinksFailed(true))
        .finally(() => setBacklinksLoading(false))
    },
    [allNotes, isCanvas, note.id, note.title, title]
  )

  // A new note is created to be named: the caret starts in the title, so the
  // first keystroke after the + button is already the note's name.
  useEffect(() => {
    if (!justCreated || !editable) return
    titleRef.current?.focus()
  }, [justCreated, editable])

  // Space on the note's row in the tree: the title becomes a field with its
  // text selected, so the next keystroke replaces the name instead of adding
  // to it. `focusTitle` is bumped by the sidebar, never by this component.
  useEffect(() => {
    if (!focusTitle) return
    const input = titleRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [focusTitle])

  useEffect(() => {
    // Follow external renames (agent, another device) unless the user is typing.
    if (!titleFocused.current) setTitle(note.title)
  }, [note.id, note.title])

  // The editor never sees the frontmatter: it would turn `---` into a rule and
  // flatten `key: value` into a paragraph, destroying properties and tags. A
  // canvas body is JSON, so it travels whole.
  const body = useMemo(
    () => (isCanvas ? (note.markdown ?? '') : splitFrontmatter(note.markdown ?? '').body),
    [isCanvas, note.markdown]
  )

  useEffect(() => {
    const parts = splitFrontmatter(note.markdown ?? '')
    frontmatterRef.current = parts.frontmatter
    markdownRef.current = note.markdown ?? ''
  }, [note.markdown])

  useEffect(() => {
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current)
      if (titleTimer.current) clearTimeout(titleTimer.current)
    }
  }, [])

  const savePatch = useCallback(
    (patch: { title?: string; markdown?: string; tags?: string[] }, maxChars = MAX_MARKDOWN_BYTES) => {
      if (isEncryptedNote(note) && noteKey) {
        const folder = note.folderId ? folders.find((f) => f.id === note.folderId) : null
        if (needsNoteRekey(note, folder) && folder && folderKey) {
          return rekeyEncryptedNote({
            note,
            oldCk: noteKey,
            wrapperKey: folderKey,
            wrapperKeyId: folderKeyId(folder.id, folder.epoch ?? 1),
            keyEpoch: folder.epoch ?? 1,
            patch: {
              ...patch,
              version: note.version + 1,
              currentMeta: { title: title.trim(), tags: note.tags },
            },
          }).then((result) => {
            onNoteRekeyed?.(note.id, result)
          })
        }
        return saveEncryptedNoteContent(note.id, noteKey, {
          ...patch,
          version: note.version + 1,
          currentMeta: { title: title.trim(), tags: note.tags },
        })
      }
      return saveNoteContent(note.id, {
        ...patch,
        version: note.version + 1,
        maxChars,
      })
    },
    [folderKey, folders, note, noteKey, onNoteRekeyed, title]
  )

  const persist = useCallback(
    (patch: { title?: string; markdown?: string; tags?: string[] }, maxChars = MAX_MARKDOWN_BYTES) => {
      if (creatingRef.current) {
        deferred.current = mergeDeferred(deferred.current, patch, maxChars)
        return
      }
      void savePatch(patch, maxChars).catch(() => undefined)
    },
    [savePatch]
  )

  // The document exists now: send whatever was typed while it did not. The ref
  // is updated first, so a debounce that fires after this effect writes directly
  // instead of deferring again.
  useEffect(() => {
    creatingRef.current = creating
    if (creating) return
    const wait = deferred.current
    if (!wait) return
    deferred.current = null
    void savePatch(wait.patch, wait.maxChars).catch(() => undefined)
  }, [creating, savePatch])

  const handleMarkdownChange = useCallback(
    (nextBody: string) => {
      const full = joinFrontmatter(frontmatterRef.current, nextBody)
      // Nothing actually changed (echo of a seed or of a remote apply): do not
      // touch the document, or opening a note reorders it.
      if (sameMarkdown(full, markdownRef.current)) return
      if (saveTimer.current) clearTimeout(saveTimer.current)
      saveTimer.current = setTimeout(() => {
        persist({ markdown: full, tags: extractTags(full) })
      }, 1200)
    },
    [persist]
  )

  /**
   * A canvas writes the same body field as markdown, with its own size limit:
   * `bodyDocument` slices, and a sliced canvas is an unparseable file.
   */
  const handleCanvasChange = useCallback(
    (json: string) => {
      if (sameMarkdown(json, markdownRef.current)) return
      markdownRef.current = json
      if (saveTimer.current) clearTimeout(saveTimer.current)
      saveTimer.current = setTimeout(() => {
        persist({ markdown: json, tags: canvasTagsOf(json) }, MAX_CANVAS_CHARS)
      }, 1200)
    },
    [persist]
  )

  const handleTitleChange = useCallback(
    (next: string) => {
      setTitle(next)
      if (!editable) return
      if (titleTimer.current) clearTimeout(titleTimer.current)
      // An emptied title is a nameless note, not a note called "Untitled": the
      // field keeps `Untitled` only as its placeholder.
      titleTimer.current = setTimeout(() => persist({ title: next.trim() }), 600)
    },
    [editable, persist]
  )

  const handlePropertyChange = useCallback(
    async (change: PropertyChange) => {
      const next =
        change.value === null
          ? setProperty(note.markdown ?? '', { key: change.key, value: null })
          : setProperty(note.markdown ?? '', {
              key: change.key,
              type: change.type ?? 'text',
              value: change.value,
            })
      frontmatterRef.current = splitFrontmatter(next).frontmatter
      await savePatch({
        markdown: next,
        tags: extractTags(next),
      })
    },
    [note.markdown, savePatch]
  )

  const header = (
    <div className="doc-header">
      <DocCrumbs folderId={note.folderId} folders={folders} />
      <input
        ref={titleRef}
        // Chrome reports a form field without an id or a name, and password
        // managers key on the name: it is one attribute for both.
        id="note-title"
        name="note-title"
        className="inline-title"
        value={title}
        onChange={(event) => handleTitleChange(event.target.value)}
        readOnly={!editable}
        maxLength={300}
        placeholder={t('note.titlePlaceholder')}
        aria-label={t('note.titleLabel')}
        spellCheck={false}
        onKeyDown={(event) => {
          // Enter on the name writes the note: same hand-off as Obsidian, where
          // the title is the first line of the document.
          if (event.key !== 'Enter') return
          event.preventDefault()
          setBodyFocus((count) => count + 1)
        }}
        onFocus={() => {
          titleFocused.current = true
        }}
        onBlur={() => {
          titleFocused.current = false
        }}
      />
      <NotePanels
        tags={note.tags}
        // A canvas has no frontmatter: properties would be a lie, and its tags
        // are derived from the cards, not edited as a list.
        properties={isCanvas ? [] : parseProperties(note.markdown ?? '')}
        backlinks={backlinks}
        backlinksLoading={backlinksLoading}
        backlinksFailed={backlinksFailed}
        editable={editable && !isCanvas}
        onTagClick={onTagClick}
        onRenameTag={onRenameTag}
        onOpenNote={onOpenNote}
        onToggleBacklinks={isCanvas ? undefined : handleToggleBacklinks}
        onPropertyChange={(change) => void handlePropertyChange(change)}
      />
    </div>
  )

  if (isCanvas) {
    // A canvas owns the pane: no reading column, no page scroll, the surface
    // fills what is left. The title stays as the slim bar above it.
    return (
      <div className="doc doc--canvas">
        {header}
        <Suspense fallback={<div className="canvas-loading" aria-hidden="true" />}>
          <CanvasEditor
            key={note.id}
            note={note}
            body={body}
            uid={uid}
            userName={userName}
            editable={editable}
            isMobile={isMobile}
            files={canvasFiles}
            onOpenNote={onOpenNote}
            onJsonChange={handleCanvasChange}
            onPresence={onPresence}
            onStatus={onStatus}
            onStats={onStats}
          />
        </Suspense>
      </div>
    )
  }

  return (
    <div className="doc doc--text">
      <div className="doc-body">
        {header}
        <CollaborativeEditor
          key={note.id}
          note={note}
          body={body}
          uid={uid}
          userName={userName}
          editable={editable}
          onMarkdownChange={handleMarkdownChange}
          onPresence={onPresence}
          onStatus={onStatus}
          onStats={onStats}
          isMobile={isMobile}
          local={isLocalMode()}
          focusSignal={bodyFocus}
          autocompleteNotes={allNotes}
          autocompleteTags={tagTree}
          onOpenWikilink={onOpenWikilink}
          cipher={noteCipher}
        />
      </div>
      <NoteMargin note={note} />
    </div>
  )
}

/**
 * The document's own record, in the margin the measure left empty.
 *
 * This is the design's one gesture: the page is generous, the edge is typed.
 * Two facts, mono, muted, no labels — `v12` reads as a version everywhere, and
 * the date is shaped like one. It disappears below a pane width where the text
 * column would rather have the room; the facts are still in Settings.
 */
function NoteMargin({ note }: { note: Note }) {
  const t = useT()
  const stamp = noteStamp(note)
  return (
    <div
      className="doc-margin"
      // `role="note"`, not `<aside>`: complementary content has to sit outside the
      // page's main landmark, and this sits inside the note pane (axe:
      // landmark-complementary-is-top-level). A note is ancillary, not a landmark.
      role="note"
      aria-label={t('note.marginLabel', { version: String(stamp.version), date: stamp.date ?? '' })}
    >
      <span className="doc-margin-fact">{`v${stamp.version}`}</span>
      {stamp.date && <span className="doc-margin-fact">{stamp.date}</span>}
      <span className="doc-margin-rule" aria-hidden="true" />
    </div>
  )
}

interface NotePaneProps {
  pane: PaneLeaf
  /** Titles come from the workspace list: inactive tabs cost no subscription. */
  titles: Map<string, string>
  note: Note | null
  noteError: string | null
  focused: boolean
  uid: string
  userName: string
  folders: Folder[]
  isMobile: boolean
  canvasFiles: CanvasFileRef[]
  allNotes?: Note[]
  tagTree?: TagNode[]
  onOpenNote: (noteId: string) => void
  onOpenWikilink?: (target: string) => void
  onFocus: () => void
  onActivateTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onNewNote: () => void
  /** Renames a note from a double click on its tab; absent when it cannot be written. */
  onRenameNote?: (noteId: string, title: string) => void
  /** Absent when this is the only pane. */
  onClosePane?: () => void
  /** Its tabs are rendered by the top bar (single-pane layout). */
  hideTabs?: boolean
  /** Present when tabs can be dragged: absent on a phone, where they cannot. */
  tabDrop?: PaneTabDrop
  /** The note document is still being written: its tab already exists. */
  creating?: boolean
  onImport: () => void
  /** No notes at all yet: the empty pane carries the onboarding actions. */
  emptyWorkspace: boolean
  /** Bumped by the tree's Space: the title takes the caret and selects itself. */
  titleFocus?: number
  /** Splits are plain buttons in the strip; absent on a phone. */
  onSplitRight?: () => void
  onSplitDown?: () => void
  splitLimitLabel?: string
  onTagClick: (tag: string) => void
  onRenameTag: () => void
  onPresence: (users: AwarenessUser[]) => void
  onStatus: (status: ProviderStatus) => void
  onStats?: (stats: SyncStats) => void
  /** Note content key for encrypted notes when unlocked. */
  noteKey?: CryptoKey
  /** Note cipher for encrypted collaborative editing when unlocked. */
  noteCipher?: NoteCipher
  /** Folder key for the note's folder (used to re-key after rotation). */
  folderKey?: CryptoKey
  /** Called after an encrypted note is re-keyed so parent updates keyrings/ciphers. */
  onNoteRekeyed?: (noteId: string, result: { ck: CryptoKey; noteEpoch: number; keyEpoch: number }) => void
}

/**
 * Where a dragged tab lands: the pane's strip inserts it between two tabs, its
 * body moves it in (centre) or splits the pane (the four sides).
 */
export interface PaneTabDrop {
  onDropAt: (source: TabDragSource, index: number) => void
  onDropZone: (source: TabDragSource, zone: DropZone) => void
  /** False once the pane budget is spent: only the centre still accepts a drop. */
  canSplit: boolean
}

const ignorePresence = () => undefined
const ignoreStatus = () => undefined
const ignoreStats = () => undefined

export function NotePane({
  pane,
  titles,
  note,
  noteError,
  focused,
  uid,
  userName,
  folders,
  isMobile,
  canvasFiles,
  allNotes = [],
  tagTree = [],
  onOpenNote,
  onOpenWikilink,
  onFocus,
  onActivateTab,
  onCloseTab,
  onNewNote,
  onRenameNote,
  onClosePane,
  titleFocus = 0,
  hideTabs = false,
  tabDrop,
  creating = false,
  onImport,
  emptyWorkspace,
  onSplitRight,
  onSplitDown,
  splitLimitLabel,
  onTagClick,
  onRenameTag,
  onPresence,
  onStatus,
  onStats,
  noteKey,
  noteCipher,
  folderKey,
  onNoteRekeyed,
}: NotePaneProps) {
  const t = useT()
  const activeTabId = pane.activeTabId
  const hasTab = pane.tabs.some((tab) => tab.id === activeTabId)

  return (
    <section
      className={`workspace-pane${focused ? ' focused' : ''}`}
      aria-label={t('pane.label')}
      onPointerDownCapture={onFocus}
    >
      {!hideTabs && (
        <TabStrip
          paneId={pane.id}
          tabs={pane.tabs.map((tab) => ({ id: tab.id, title: titles.get(tab.noteId) ?? '' }))}
          onDropTab={tabDrop?.onDropAt}
          activeTabId={activeTabId}
          onActivate={onActivateTab}
          onClose={onCloseTab}
          onNewNote={onNewNote}
          onRename={
            onRenameNote
              ? (tabId, title) => {
                  const tab = pane.tabs.find((candidate) => candidate.id === tabId)
                  if (tab) onRenameNote(tab.noteId, title)
                }
              : undefined
          }
          onSplitRight={onSplitRight}
          onSplitDown={onSplitDown}
          splitLimitLabel={splitLimitLabel}
          onClosePane={onClosePane}
        />
      )}

      {tabDrop && (
        <PaneDropTarget
          paneId={pane.id}
          tabCount={pane.tabs.length}
          canSplit={tabDrop.canSplit}
          belowTabs={!hideTabs}
          onDrop={tabDrop.onDropZone}
        />
      )}

      <div className={note?.kind === 'canvas' ? 'scroll scroll--canvas' : 'scroll'}>
        {noteError && (
          <p className="hint tone-danger" style={{ padding: '16px 24px' }}>
            {noteError}
          </p>
        )}

        {!hasTab && (
          <div className="empty" style={{ minHeight: '50vh' }}>
            <p className="empty-title">
              {emptyWorkspace ? t('pane.emptyTitle') : t('pane.emptyPaneTitle')}
            </p>
            <p className="hint" style={{ maxWidth: 340, textAlign: 'center' }}>
              {emptyWorkspace ? t('pane.emptyHint') : t('pane.emptyPaneHint')}
            </p>
            <div className="row">
              <button className="btn" onClick={onNewNote}>
                {t('pane.createNote')}
              </button>
              {emptyWorkspace && (
                <button className="btn ghost" onClick={onImport}>
                  {t('pane.importVault')}
                </button>
              )}
            </div>
          </div>
        )}

        {hasTab && !note && !noteError && (
          <p className="hint" style={{ padding: '16px 24px' }}>
            {creating ? t('pane.creating') : t('pane.loading')}
          </p>
        )}

        {/* Clients without decryption support or an unlocked key must not mount the editor on ciphertext. */}
        {hasTab && note && isEncryptedNote(note) && (!encryptedFoldersEnabled() || !noteKey || !noteCipher) && (
          <div className="empty" style={{ minHeight: '50vh' }}>
            <p className="empty-title">{t('note.encryptedTitle')}</p>
            <p className="hint" style={{ maxWidth: 340, textAlign: 'center' }}>
              {t('note.encryptedUnavailable')}
            </p>
          </div>
        )}

        {/* Only the focused pane owns the sync indicator in the top bar. */}
        {hasTab && note && (!isEncryptedNote(note) || (encryptedFoldersEnabled() && noteKey && noteCipher)) && (
          <NoteDocument
            key={note.id}
            note={note}
            uid={uid}
            userName={userName}
            folders={folders}
            isMobile={isMobile}
            creating={creating}
            canvasFiles={canvasFiles}
            allNotes={allNotes}
            tagTree={tagTree}
            onOpenNote={onOpenNote}
            onOpenWikilink={onOpenWikilink}
            onTagClick={onTagClick}
            onRenameTag={onRenameTag}
            onPresence={focused ? onPresence : ignorePresence}
            onStatus={focused ? onStatus : ignoreStatus}
            onStats={focused ? onStats : ignoreStats}
            noteKey={noteKey}
            noteCipher={noteCipher}
            folderKey={folderKey}
            onNoteRekeyed={onNoteRekeyed}
            focusTitle={focused ? titleFocus : 0}
          />
        )}
      </div>
    </section>
  )
}
