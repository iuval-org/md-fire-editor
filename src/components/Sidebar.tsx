import { useEffect, useRef, useState } from 'react'
import {
  Bell,
  ChevronRight,
  FolderLock,
  FolderPlus,
  Inbox,
  Workflow,
  Link2,
  MoreHorizontal,
  PanelLeftClose,
  Plus,
  Search,
  Settings,
  Trash2,
  User,
  X,
} from 'lucide-react'
import type { ProviderStatus } from '../lib/collab/provider'
import type { Folder as FolderType, Note } from '../lib/notes'
import { buildFolderTree, type FolderNode } from '../lib/folders'
import {
  applyOrderOverride,
  orderKey,
  sortFolders,
  sortNotes,
  sortTreeRows,
  type SortMode,
} from '../lib/sorting'
import { syncDetail, syncText, syncTone } from '../lib/syncStatus'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STEP,
  TREE_CONTAINER_PAD,
  clampSidebarWidth,
  guideIndent,
  rowIndent,
} from '../lib/sidebarLayout'
import type { TagNode } from '../lib/tags'
import {
  beginTreeDrag,
  canDropOnFolder,
  currentTreeDrag,
  endTreeDrag,
  type TreeDragSource,
} from '../lib/treeDrag'
import { useT } from '../i18n/index.ts'

export interface SidebarProps {
  notes: Note[]
  folders: FolderType[]
  activeId: string | null
  onSelect: (id: string) => void
  /** No folder: which one a new note lands in is the panel's decision. */
  onNewNote: () => void
  onNewFolder: () => void
  /** Present when private encrypted folders are enabled and unlocked. */
  onNewEncryptedFolder?: () => void
  onNewCanvas: () => void
  /**
   * Opens the quick switcher. Absent in tests that only want the tree; the
   * entry point exists because a shortcut nobody can see is a shortcut nobody
   * uses.
   */
  onSearch?: () => void
  /** Per-note actions (share, order, export, move, delete) live on the row. */
  onNoteMenu: (note: Note, pos: { x: number; y: number }) => void
  /**
   * Space on a focused row: the note opens and its title becomes an editable
   * field. Absent when the pane cannot write (a visitor, a note being created),
   * which leaves Space as plain selection.
   */
  onEditNoteTitle?: (noteId: string) => void
  rootSort: SortMode
  /** Manual moves applied locally while the write is in flight. */
  orderOverrides?: Record<string, string[]>
  /** The folder that was just created: its row is an input until it is named. */
  editingFolderId?: string | null
  /** The folder the + buttons put new items in. */
  targetFolderId?: string | null
  /** Names typed locally while the rename is still in flight. */
  nameOverrides?: Record<string, string>
  onFolderNameCommit?: (folderId: string, name: string) => void
  onFolderNameCancel?: (folderId: string) => void
  onFolderMenu: (folder: FolderType, pos: { x: number; y: number }) => void
  /** A note or folder dropped on a folder row (or the root strip): the app
   *  owns the write. `null` is the root list. */
  onDropItem?: (source: TreeDragSource, targetFolderId: string | null) => void
  expanded: Set<string>
  onToggleFolder: (id: string) => void
  onClose: () => void
  onCollapse: () => void
  isMobile: boolean
  isOpen: boolean
  status: ProviderStatus
  loading: boolean
  tagTree: TagNode[]
  selectedTags: string[]
  onToggleTag: (tagKey: string) => void
  uid?: string
  userName?: string
  photoURL?: string | null
  onAccountClick: () => void
  /** Transient feedback (export, import, failed writes). Painted as a bell in
   *  the footer, never as a bar over the document. */
  notice?: string | null
  onDismissNotice?: () => void
  trashedCount?: number
  onOpenTrash?: () => void
}

const TAGS_KEY = 'firemd-tags-open'
const WIDTH_KEY = 'firemd-sidebar-width'

function initialWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY)
    return raw === null ? DEFAULT_SIDEBAR_WIDTH : clampSidebarWidth(Number(raw))
  } catch {
    return DEFAULT_SIDEBAR_WIDTH
  }
}

/** Tags start collapsed: the file tree is what the sidebar is for. */
function initialTagsOpen(): boolean {
  try {
    return localStorage.getItem(TAGS_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * The name of a folder that was just created, typed where the folder lives.
 *
 * The row exists before the name does, so the input starts empty, takes the
 * focus on its own first frame, and is brought into view first: a folder created
 * at the bottom of a long tree has to be reachable without scrolling by hand.
 */
function FolderNameInput({
  onCommit,
  onCancel,
  label,
  placeholder,
}: {
  onCommit: (name: string) => void
  onCancel: () => void
  label: string
  placeholder: string
}) {
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  // Enter blurs, blur commits: one decision per row.
  const settled = useRef(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    // `block: 'center'` because "nearest" leaves the row glued to the edge of
    // the panel, where the tree's own chrome crowds it.
    input.scrollIntoView?.({ block: 'center' })
    input.focus()
  }, [])

  const settle = (commit: boolean) => {
    if (settled.current) return
    settled.current = true
    if (commit) onCommit(value.trim())
    else onCancel()
  }

  return (
    <input
      ref={inputRef}
      className="folder-name-input"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => settle(true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          settle(true)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          settle(false)
        }
      }}
      aria-label={label}
      placeholder={placeholder}
      maxLength={120}
      spellCheck={false}
    />
  )
}

export function Sidebar({
  notes,
  folders,
  activeId,
  onSelect,
  onNewNote,
  onNewFolder,
  onNewEncryptedFolder,
  onNewCanvas,
  onSearch,
  onNoteMenu,
  onEditNoteTitle,
  rootSort,
  orderOverrides,
  editingFolderId,
  targetFolderId,
  nameOverrides,
  onFolderNameCommit,
  onFolderNameCancel,
  onFolderMenu,
  onDropItem,
  expanded,
  onToggleFolder,
  onClose,
  onCollapse,
  isMobile,
  isOpen,
  status,
  loading,
  tagTree,
  selectedTags,
  onToggleTag,
  uid,
  userName,
  photoURL,
  onAccountClick,
  notice,
  onDismissNotice,
  trashedCount = 0,
  onOpenTrash,
}: SidebarProps) {
  const t = useT()
  const [width, setWidth] = useState(initialWidth)
  const [tagsOpen, setTagsOpen] = useState(initialTagsOpen)
  const [statusOpen, setStatusOpen] = useState(false)
  // Keyed by the message, so a new notice never inherits the previous one's
  // open bubble.
  const [openNotice, setOpenNotice] = useState<string | null>(null)
  /** The folder row a dragged row is over, painted as the landing place. */
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** The root strip is the landing place instead. */
  const [rootOver, setRootOver] = useState(false)
  /**
   * The tree's single tab stop (roving tabindex). Before this, every row cost
   * two stops — itself and its "Actions" button — so a 26-note workspace put
   * the note body 79 Tab presses away. `null` means "not chosen yet": the
   * active note's row holds the stop, and the effect below falls back to the
   * first row when the active note is not in the tree at all.
   */
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const identityRef = useRef<HTMLDivElement>(null)

  // The status word and the notice are popovers in the footer: tap to read,
  // tap outside or press Escape to put them away.
  useEffect(() => {
    if (!statusOpen && openNotice === null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setStatusOpen(false)
        setOpenNotice(null)
      }
    }
    const onPointer = (e: PointerEvent) => {
      if (!identityRef.current?.contains(e.target as Node)) {
        setStatusOpen(false)
        setOpenNotice(null)
      }
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointer)
    }
  }, [statusOpen, openNotice])

  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(width))
    } catch {
      /* ignore */
    }
  }, [width])

  const toggleTags = () => {
    const next = !tagsOpen
    setTagsOpen(next)
    try {
      localStorage.setItem(TAGS_KEY, next ? '1' : '0')
    } catch {
      /* ignore */
    }
  }

  /**
   * Drag the right edge. The listeners live on `window` so the pointer may
   * leave the 6px strip (or the panel) without dropping the resize.
   */
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = width
    const handle = event.currentTarget
    if (event.pointerId != null) handle.setPointerCapture?.(event.pointerId)

    const onMove = (move: PointerEvent) => setWidth(clampSidebarWidth(startWidth + move.clientX - startX))
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const onResizerKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const delta =
      event.key === 'ArrowLeft'
        ? -SIDEBAR_WIDTH_STEP
        : event.key === 'ArrowRight'
          ? SIDEBAR_WIDTH_STEP
          : 0
    if (delta) {
      event.preventDefault()
      setWidth(clampSidebarWidth(width + delta))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setWidth(MIN_SIDEBAR_WIDTH)
    } else if (event.key === 'End') {
      event.preventDefault()
      setWidth(MAX_SIDEBAR_WIDTH)
    }
  }

  const overrideOf = (kind: 'notes' | 'folders', parentId: string | null) =>
    applyOrderOverrideItems(kind, parentId)
  const applyOrderOverrideItems = (kind: 'notes' | 'folders', parentId: string | null) =>
    orderOverrides?.[orderKey(kind, parentId)]

  const rootNotes = applyOrderOverride(
    sortNotes(notes.filter((n) => !n.folderId), rootSort),
    overrideOf('notes', null)
  )
  const byId = new Map(folders.map((f) => [f.id, f]))
  const sortOf = (folderId: string | null): SortMode => {
    let current = folderId
    let guard = 0
    while (current && guard++ < 32) {
      const folder = byId.get(current)
      if (!folder) break
      if (folder.sort) return folder.sort
      current = folder.parentId
    }
    return rootSort
  }
  const notesOf = (folderId: string) =>
    applyOrderOverride(
      sortNotes(notes.filter((n) => n.folderId === folderId), sortOf(folderId)),
      overrideOf('notes', folderId)
    )
  const tree = buildFolderTree(folders)
  const sortTree = (nodes: FolderNode[]): FolderNode[] => {
    const parentId = nodes[0]?.folder.parentId ?? null
    const ordered = applyOrderOverride(
      sortFolders(nodes.map((n) => n.folder), sortOf(parentId)),
      overrideOf('folders', parentId)
    )
      .map((folder) => nodes.find((n) => n.folder.id === folder.id)!)
      .filter(Boolean)
    return ordered
  }

  /* ---------------------------------------------------------------- tree keys */

  /** Rows in paint order: the same order arrow keys travel. */
  const rowElements = () =>
    Array.from(treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])

  const focusRow = (row: HTMLElement | null | undefined) => {
    if (!row) return
    setFocusKey(row.dataset.treeKey ?? null)
    row.focus()
  }

  /**
   * The tree's keyboard model, on the container rather than on 2N handlers.
   *
   * Arrows move, Right/Left open, close and step between levels, Enter opens,
   * Space opens *and* starts editing the title, Shift+F10 / the context-menu key
   * reaches the row's own menu — which is what makes it affordable to take the
   * "Actions" buttons out of the tab order.
   */
  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    // A row can hold an input (naming a new folder): typing is not navigation.
    if (target.closest('input, textarea, [contenteditable="true"]')) return
    const row = target.closest<HTMLElement>('[role="treeitem"]')
    if (!row) return

    const all = rowElements()
    const index = all.indexOf(row)
    if (index < 0) return

    const kind = row.dataset.treeKind
    const id = row.dataset.treeId ?? ''
    const expanded = row.getAttribute('aria-expanded') === 'true'
    const menuAt = (rect: DOMRect) => ({ x: Math.round(rect.left + 12), y: Math.round(rect.bottom) })

    switch (event.key) {
      case 'ArrowDown':
        focusRow(all[index + 1])
        break
      case 'ArrowUp':
        focusRow(all[index - 1])
        break
      case 'Home':
        focusRow(all[0])
        break
      case 'End':
        focusRow(all[all.length - 1])
        break
      case 'ArrowRight':
        if (kind !== 'folder') break
        if (!expanded) onToggleFolder(id)
        else {
          const child = all[index + 1]
          // Only a row that is actually this folder's child counts as "inside".
          if (child && child.dataset.treeParent === `f:${id}`) focusRow(child)
        }
        break
      case 'ArrowLeft': {
        if (kind === 'folder' && expanded) {
          onToggleFolder(id)
          break
        }
        const parent = row.dataset.treeParent
        if (parent) focusRow(all.find((candidate) => candidate.dataset.treeKey === parent))
        break
      }
      case 'Enter':
        if (kind === 'folder') onToggleFolder(id)
        else onSelect(id)
        break
      case ' ':
      case 'Spacebar':
        if (kind === 'folder') onToggleFolder(id)
        else {
          onSelect(id)
          onEditNoteTitle?.(id)
        }
        break
      case 'ContextMenu':
        if (kind === 'folder') {
          const folder = byId.get(id)
          if (folder) onFolderMenu(folder, menuAt(row.getBoundingClientRect()))
        } else {
          const target2 = notes.find((candidate) => candidate.id === id)
          if (target2) onNoteMenu(target2, menuAt(row.getBoundingClientRect()))
        }
        break
      case 'F10': {
        if (!event.shiftKey) return
        if (kind === 'folder') {
          const folder = byId.get(id)
          if (folder) onFolderMenu(folder, menuAt(row.getBoundingClientRect()))
        } else {
          const target2 = notes.find((candidate) => candidate.id === id)
          if (target2) onNoteMenu(target2, menuAt(row.getBoundingClientRect()))
        }
        break
      }
      default:
        return
    }
    // Space would scroll the panel, Tab would leave the tree, Home/End would
    // jump the scroller: every handled key owns the event.
    event.preventDefault()
  }

  /**
   * Keep one row tabbable even when the chosen one is gone (its folder was
   * collapsed) or was never chosen and the active note is filtered out. Without
   * this the tree would drop out of the tab order entirely.
   */
  useEffect(() => {
    const tree = treeRef.current
    if (!tree) return
    if (tree.querySelector('[role="treeitem"][tabindex="0"]')) return
    const first = tree.querySelector<HTMLElement>('[role="treeitem"]')
    setFocusKey(first?.dataset.treeKey ?? null)
    // Re-checked when the rows themselves change; the query is the condition,
    // so there is nothing else to depend on.
  }, [focusKey, activeId, notes, folders, expanded, rootSort])

  const activeKey = activeId ? `n:${activeId}` : null
  const tabbableKey = focusKey ?? activeKey
  const rowTabIndex = (key: string) => (key === tabbableKey ? 0 : -1)

  /**
   * The folder being named goes first among its siblings, whatever the sort:
   * it is the row the user is looking at, not one to hunt for in a long list.
   */
  function pinFirst<T>(rows: T[], idOf: (row: T) => string | null): T[] {
    if (!editingFolderId) return rows
    const index = rows.findIndex((row) => idOf(row) === editingFolderId)
    if (index <= 0) return rows
    return [rows[index], ...rows.slice(0, index), ...rows.slice(index + 1)]
  }

  /**
   * The root's children as one list: its notes sit among its folders, sorted by
   * the same mode. The root is a folder whose row is never painted, so it must
   * not split its children into two lists either.
   */
  const rootRows = pinFirst(
    sortTreeRows(
      [
        ...sortTree(tree).map((node) => ({
          kind: 'folder' as const,
          node,
          name: node.folder.name,
          createdAt: node.folder.createdAt,
          updatedAt: node.folder.updatedAt,
          order: node.folder.order,
        })),
        ...rootNotes.map((note) => ({
          kind: 'note' as const,
          note,
          name: note.title || t('app.untitled'),
          createdAt: note.createdAt,
          updatedAt: note.updatedAt,
          order: note.order,
        })),
      ],
      rootSort
    ),
    (row) => (row.kind === 'folder' ? row.node.folder.id : null)
  )

  /** Pointer position for a row menu, anchored under the button that opened it. */
  const menuPos = (target: HTMLElement) => {
    const rect = target.getBoundingClientRect()
    return { x: rect.left - 150, y: rect.bottom + 4 }
  }

  /**
   * Shared by note and folder rows: the row carries its identity into the drag.
   * `text/plain` is not read back — it is what Firefox needs to start a drag.
   */
  const dragProps = (source: TreeDragSource) => ({
    draggable: true,
    onDragStart: (event: React.DragEvent) => {
      beginTreeDrag(source)
      event.dataTransfer?.setData('text/plain', source.id)
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: () => {
      setDropTarget(null)
      setRootOver(false)
      endTreeDrag()
    },
  })

  /**
   * The root list as a landing place: dropping here takes the row out of its
   * folder. It refuses a note or folder that already lives at the root.
   */
  const rootDropProps = {
    onDragOver: (event: React.DragEvent) => {
      const source = currentTreeDrag()
      if (!source || !onDropItem || !canDropOnFolder(source, null, folders)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      if (dropTarget !== null) setDropTarget(null)
      if (!rootOver) setRootOver(true)
    },
    onDragLeave: (event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      setRootOver(false)
    },
    onDrop: (event: React.DragEvent) => {
      const source = currentTreeDrag()
      if (!source || !onDropItem) return
      event.preventDefault()
      event.stopPropagation()
      setRootOver(false)
      setDropTarget(null)
      endTreeDrag()
      if (!canDropOnFolder(source, null, folders)) return
      onDropItem(source, null)
    },
  }

  /** A folder row as a landing place. Only the folder itself takes the drop. */
  const dropProps = (folderId: string) => ({
    onDragOver: (event: React.DragEvent) => {
      const source = currentTreeDrag()
      if (!source || !onDropItem || !canDropOnFolder(source, folderId, folders)) return
      // Without preventDefault the browser refuses the drop outright.
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      if (rootOver) setRootOver(false)
      if (dropTarget !== folderId) setDropTarget(folderId)
    },
    onDragLeave: (event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      setDropTarget((current) => (current === folderId ? null : current))
    },
    onDrop: (event: React.DragEvent) => {
      const source = currentTreeDrag()
      if (!source || !onDropItem) return
      event.preventDefault()
      event.stopPropagation()
      setDropTarget(null)
      endTreeDrag()
      if (!canDropOnFolder(source, folderId, folders)) return
      onDropItem(source, folderId)
    },
  })

  const noteButton = (note: Note, depth: number, parentKey: string | null) => {
    const shared = note.memberIds.length > 1 || note.access !== 'restricted'
    const title = note.title || t('app.untitled')
    const key = `n:${note.id}`
    return (
      <div
        key={note.id}
        className="file-row"
        role="treeitem"
        aria-level={depth + 1}
        aria-selected={note.id === activeId}
        tabIndex={rowTabIndex(key)}
        data-tree-key={key}
        data-tree-kind="note"
        data-tree-id={note.id}
        data-tree-parent={parentKey ?? undefined}
        data-note-id={note.id}
        onFocus={() => setFocusKey(key)}
        {...dragProps({ kind: 'note', id: note.id, folderId: note.folderId ?? null })}
        // Same menu as the ⋯: right-clicking the row is the shortcut.
        onContextMenu={(event) => {
          event.preventDefault()
          onNoteMenu(note, { x: event.clientX, y: event.clientY })
        }}
      >
        <button
          className={`file-item${note.id === activeId ? ' active' : ''}`}
          // The row owns the tab stop and the keys; the button stays the mouse
          // target and is reached from the row's own menu and shortcuts.
          tabIndex={-1}
          onClick={() => onSelect(note.id)}
          aria-current={note.id === activeId ? 'true' : undefined}
          // The row is the panel's width now, so a long name truncates: the
          // tooltip is what keeps the whole name reachable.
          title={title}
          style={{ paddingLeft: rowIndent(depth) }}
        >
          {/* The mark slot is the width of a folder's chevron, so every name at
              one depth starts on the same column whatever kind of row it is. A
              canvas or a shared note hangs its glyph there instead of pushing its
              title right. */}
          <span className="file-mark" aria-hidden="true">
            {note.kind === 'canvas' ? <Workflow size={12} /> : shared ? <Link2 size={12} /> : null}
          </span>
          <span className="file-name">
            {shared && note.kind === 'canvas' && (
              <Link2 size={12} style={{ marginRight: 4, opacity: 0.55, verticalAlign: 'middle' }} />
            )}
            {title}
          </span>
        </button>
        <button
          className="icon-btn icon-btn--sm"
          tabIndex={-1}
          aria-label={t('sidebar.noteActions', { title })}
          title={t('sidebar.noteActions', { title })}
          aria-haspopup="menu"
          onClick={(event) => onNoteMenu(note, menuPos(event.currentTarget))}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
    )
  }

  return (
    <aside
      className={`sidebar${isOpen ? ' open' : ''}${!isOpen && !isMobile ? ' collapsed' : ''}`}
      style={{ '--sidebar-w': `${width}px` } as React.CSSProperties}
      aria-label={t('sidebar.label')}
      aria-hidden={isOpen ? undefined : true}
    >
      <div className="sidebar-head">
        <span className="sidebar-title">FireMD</span>
        <button className="icon-btn" onClick={() => onNewNote()} aria-label={t('sidebar.newNote')} title={t('sidebar.newNote')}>
          <Plus size={16} />
        </button>
        <button className="icon-btn" onClick={onNewFolder} aria-label={t('sidebar.newFolder')} title={t('sidebar.newFolder')}>
          <FolderPlus size={16} />
        </button>
        {onNewEncryptedFolder && (
          <button
            className="icon-btn"
            onClick={onNewEncryptedFolder}
            aria-label={t('sidebar.newEncryptedFolder')}
            title={t('sidebar.newEncryptedFolder')}
          >
            <FolderLock size={16} />
          </button>
        )}
        <button className="icon-btn" onClick={onNewCanvas} aria-label={t('sidebar.newCanvas')} title={t('sidebar.newCanvas')}>
          <Workflow size={16} />
        </button>
        <button
          className="icon-btn"
          onClick={isMobile ? onClose : onCollapse}
          aria-label={isMobile ? t('sidebar.closePanel') : t('sidebar.hidePanel')}
          title={isMobile ? t('sidebar.closePanel') : t('sidebar.hidePanel')}
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      {onSearch && (
        <button
          className="sidebar-search"
          onClick={onSearch}
          title={t('sidebar.searchHint')}
        >
          <Search size={14} aria-hidden="true" />
          <span className="sidebar-search-label">{t('sidebar.search')}</span>
        </button>
      )}

      {tagTree.length > 0 && (
        <div className="tag-panel" aria-label={t('sidebar.filterByTag')}>
          <div className="tag-panel-head">
            <button
              className="tag-panel-toggle"
              onClick={toggleTags}
              aria-expanded={tagsOpen}
              aria-controls="tag-tree"
              title={tagsOpen ? t('sidebar.hideTags') : t('sidebar.showTags')}
            >
              <ChevronRight size={12} className={`chev${tagsOpen ? ' open' : ''}`} />
              <span className="sidebar-section-label">{t('sidebar.tags')}</span>
              <span className="tag-panel-count">{tagTree.length}</span>
            </button>
            {selectedTags.length > 0 && (
              <button
                className="icon-btn icon-btn--sm"
                onClick={() => selectedTags.forEach((tag) => onToggleTag(tag))}
                aria-label={t('sidebar.clearTagFilter')}
                title={t('sidebar.clearTagFilterShort')}
              >
                ✕
              </button>
            )}
          </div>
          {tagsOpen && (
            <div className="tag-tree" id="tag-tree">
              <div className="tag-tree-rows">
                {tagTree.map((node) => (
                  <button
                    key={node.key}
                    className={`tag-tree-row${selectedTags.includes(node.key) ? ' active' : ''}`}
                    style={{ paddingLeft: rowIndent(node.depth) }}
                    aria-pressed={selectedTags.includes(node.key)}
                    onClick={() => onToggleTag(node.key)}
                  >
                    <span className="tag-tree-name">#{node.display}</span>
                    <span className="tag-tree-count">{node.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="file-list">
        <div
          className="file-tree"
          role="tree"
          aria-label={t('sidebar.label')}
          ref={treeRef}
          onKeyDown={onTreeKeyDown}
        >
          {loading && <p className="hint" style={{ padding: '10px 8px' }}>{t('sidebar.loading')}</p>}

          {!loading && notes.length === 0 && folders.length === 0 && (
            <p className="hint" style={{ padding: '10px 8px' }}>{t('sidebar.noNotes')}</p>
          )}

          {(() => {
            const renderNode = (node: FolderNode): React.ReactNode => {
              const folder = node.folder
              const children = notesOf(folder.id)
              const isOpenFolder = expanded.has(folder.id)
              const shared = folder.memberIds.length > 1 || folder.access !== 'restricted'
              const name = nameOverrides?.[folder.id] ?? folder.name
              const isTarget = folder.id === targetFolderId
              // The visible text of the row, spelled out for its accessible name:
              // the name is already part of `node.path`; the tag chip and the
              // count are not, and a name that omits visible text reads as a
              // different row to a screen reader.
              const tagChip =
                folder.tags[0] === undefined
                  ? ''
                  : `#${folder.tags[0]}${folder.tags.length > 1 ? `+${folder.tags.length - 1}` : ''}`
              const visibleFacts = `${tagChip ? ` ${tagChip}` : ''}${isOpenFolder ? '' : ` ${children.length}`}`
              const folderAction = isOpenFolder ? t('sidebar.collapseFolder') : t('sidebar.expandFolder')

              // The folder that was just created: no name yet, so the row is an
              // input. No chevron target and no ⋯ until it has one.
              if (folder.id === editingFolderId) {
                return (
                  <div key={folder.id}>
                    <div className="folder-row folder-row--naming">
                      <div className="folder-toggle" style={{ paddingLeft: rowIndent(node.depth) }}>
                        <ChevronRight size={12} className={`chev${isOpenFolder ? ' open' : ''}`} />
                        <FolderNameInput
                          label={t('sidebar.newFolder')}
                          placeholder={t('app.folderName')}
                          onCommit={(next) => onFolderNameCommit?.(folder.id, next)}
                          onCancel={() => onFolderNameCancel?.(folder.id)}
                        />
                      </div>
                    </div>
                  </div>
                )
              }

              return (
                <div key={folder.id} role="none">
                  <div
                    className={`folder-row${isTarget ? ' folder-row--target' : ''}${dropTarget === folder.id ? ' folder-row--drop' : ''}`}
                    role="treeitem"
                    aria-level={node.depth + 1}
                    aria-expanded={isOpenFolder}
                    tabIndex={rowTabIndex(`f:${folder.id}`)}
                    data-tree-key={`f:${folder.id}`}
                    data-tree-kind="folder"
                    data-tree-id={folder.id}
                    data-tree-parent={folder.parentId ? `f:${folder.parentId}` : undefined}
                    data-folder-id={folder.id}
                    onFocus={() => setFocusKey(`f:${folder.id}`)}
                    {...dragProps({ kind: 'folder', id: folder.id })}
                    {...dropProps(folder.id)}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      onFolderMenu(folder, { x: event.clientX, y: event.clientY })
                    }}
                  >
                    <button
                      className="folder-toggle"
                      tabIndex={-1}
                      onClick={() => onToggleFolder(folder.id)}
                      aria-expanded={isOpenFolder}
                      /* The count is visible text, so it has to be in the name
                         too: a screen reader that hears "Project 1" while the
                         row shows "Project 1  9" is hearing a different row
                         (label-content-name-mismatch). Same for the tag chip. */
                      aria-label={`${node.path}${visibleFacts}: ${folderAction}${isTarget ? `. ${t('sidebar.dropTarget')}` : ''}`}
                      style={{ paddingLeft: rowIndent(node.depth) }}
                    >
                      {/* No folder glyph: the chevron already says "this opens", and a
                          second icon pushed folder names 19px right of the notes beside
                          them (DESIGN §4: identity, one fact, one action). */}
                      <ChevronRight size={12} className={`chev${isOpenFolder ? ' open' : ''}`} />
                      <span className="folder-name" title={node.path}>
                        {name}
                      </span>
                      {shared && <Link2 size={12} style={{ opacity: 0.55, flexShrink: 0 }} />}
                      {/* The separator is a text node, not a CSS gap: axe compares
                          the row's *visible text* with its accessible name, and
                          "Project 19" against "Project 1 9" is the mismatch
                          Lighthouse reported. A whitespace-only node in a flex
                          row paints nothing and puts the space back. */}
                      {folder.tags.length > 0 && (
                        <>
                          {' '}
                          <span className="folder-tag" title={folder.tags.map((t) => `#${t}`).join(' ')}>
                            #{folder.tags[0]}
                            {folder.tags.length > 1 ? `+${folder.tags.length - 1}` : ''}
                          </span>
                        </>
                      )}
                      {/* The count is only useful while the children are hidden; when the
                          folder is open it repeats what you can already see. */}
                      {!isOpenFolder && (
                        <>
                          {' '}
                          <span className="folder-count">{children.length}</span>
                        </>
                      )}
                    </button>
                    <button
                      className="icon-btn icon-btn--sm"
                      tabIndex={-1}
                      aria-label={t('sidebar.folderActions', { name: folder.name })}
                      aria-haspopup="menu"
                      onClick={(e) => onFolderMenu(folder, menuPos(e.currentTarget))}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  </div>

                  {isOpenFolder && (
                    <div
                      className="tree-notes"
                      role="group"
                      style={
                        {
                          paddingLeft: TREE_CONTAINER_PAD,
                          '--guide-x': `${guideIndent(node.depth)}px`,
                        } as React.CSSProperties
                      }
                    >
                      {node.children.length === 0 && children.length === 0 && (
                        <p className="tree-empty">{t('sidebar.empty')}</p>
                      )}
                      {pinFirst(sortTree(node.children), (child) => child.folder.id).map((child) =>
                        renderNode(child)
                      )}
                      {children.map((note) =>
                        noteButton(note, node.depth + 1, `f:${folder.id}`)
                      )}
                    </div>
                  )}
                </div>
              )
            }

            return rootRows.map((row) =>
              row.kind === 'folder' ? renderNode(row.node) : noteButton(row.note, 0, null)
            )
          })()}
        </div>
      </div>

      {onOpenTrash && trashedCount > 0 && (
        <button
          type="button"
          className="sidebar-trash-btn"
          onClick={onOpenTrash}
          aria-label={t('trash.openAria', { count: trashedCount })}
        >
          <Trash2 size={14} aria-hidden="true" />
          <span>{t('trash.title')}</span>
          <span className="tag-panel-count">{trashedCount}</span>
        </button>
      )}

      {/* Root as a landing place. It lives outside the scroller so a long tree
          cannot hide it, and CSS paints it only while a row is in flight
          (`body.tree-dragging`), so the panel gains no chrome at rest. */}
      {folders.length > 0 && (
        <div className={`root-drop${rootOver ? ' root-drop--over' : ''}`} {...rootDropProps}>
          <Inbox size={14} aria-hidden="true" />
          <span>{t('sidebar.dropRoot')}</span>
        </div>
      )}

      {/* Identity only: the name lives in the menu button's label, not as a
          second line competing with the tree. */}
      <div className="sidebar-foot">
        <div className="sidebar-identity" ref={identityRef}>
          {photoURL ? (
            <img className="avatar" src={photoURL} alt="" referrerPolicy="no-referrer" />
          ) : (
            <span className="avatar" aria-hidden="true">
              {uid ? <User size={12} /> : null}
            </span>
          )}
          <button
            className={`sync-dot-btn sync--${syncTone(status)}`}
            onClick={() => setStatusOpen((open) => !open)}
            aria-label={t('sidebar.syncStatus', {
              status: syncDetail(status)
                ? `${syncText(status)}. ${syncDetail(status)}`
                : syncText(status),
            })}
            aria-expanded={statusOpen}
            title={syncText(status)}
          >
            <span className="sync-dot" aria-hidden="true" />
          </button>
          {statusOpen && (
            <span className="sync-bubble">
              {syncText(status)}
              {syncDetail(status) && <small className="sync-detail">{syncDetail(status)}</small>}
            </span>
          )}
          {notice && (
            <button
              className="notice-btn"
              onClick={() => setOpenNotice(openNotice === notice ? null : notice)}
              aria-label={t('notice.bell', { text: notice })}
              aria-expanded={openNotice === notice}
              title={notice}
            >
              <Bell size={14} aria-hidden="true" />
            </button>
          )}
          {notice && openNotice === notice && (
            <div className="notice-bubble">
              <span style={{ flex: 1 }}>{notice}</span>
              <button
                className="icon-btn icon-btn--sm"
                onClick={() => {
                  setOpenNotice(null)
                  onDismissNotice?.()
                }}
                aria-label={t('notice.dismiss')}
                title={t('notice.dismiss')}
              >
                <X size={14} />
              </button>
            </div>
          )}
        </div>
        <button
          className="icon-btn icon-btn--sm"
          onClick={onAccountClick}
          aria-label={userName ? t('sidebar.accountOf', { name: userName }) : t('sidebar.account')}
          title={userName ? t('sidebar.accountOf', { name: userName }) : t('sidebar.account')}
          aria-haspopup="dialog"
        >
          {/* The same gear the collapsed rail uses: this is the preferences
              entry, not a row's "more" menu. */}
          <Settings size={14} />
        </button>
      </div>

      {/* Splitter: mouse/touch drag on the edge, arrows/Home/End from the keyboard. */}
      {!isMobile && (
        <div
          className="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resize')}
          aria-valuenow={width}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          tabIndex={0}
          title={t('sidebar.resizeHint')}
          onPointerDown={startResize}
          onKeyDown={onResizerKey}
          onDoubleClick={() => setWidth(DEFAULT_SIDEBAR_WIDTH)}
        />
      )}
    </aside>
  )
}
