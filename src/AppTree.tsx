import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowDown, ArrowDownWideNarrow, ArrowUp, Bot, Download, FileDown, FilePlus, FolderLock, FolderOpen, FolderPlus, HardDrive, Hash, Languages, Link2, LogIn, LogOut, Move, Palette, Pencil, Trash2, Upload, User } from 'lucide-react'
import { Sidebar } from './components/Sidebar'
import { SidebarRail } from './components/SidebarRail'
import { PaneBar } from './components/PaneBar'
import { SyncAnnouncer } from './components/SyncAnnouncer'
import { FirstVisitBand } from './components/FirstVisitBand'
import { QuotaBand } from './components/QuotaBand'
import { paneBarNeeded } from './lib/paneBar'
import { TabStrip } from './components/TabStrip'
import { MobileBar } from './components/MobileBar'
import { QuickSwitcher } from './components/QuickSwitcher'
import { isQuickSwitchShortcut } from './lib/quickSwitch'
import type { PaneTabDrop } from './components/NotePane'
import type { DropZone, TabDragSource } from './lib/tabDrag'
import { Menu, type MenuItem } from './components/Menu'
import { Workspace } from './components/Workspace'

/**
 * The editor stack (Tiptap + ProseMirror + Yjs + the markdown serializer) is
 * half the bundle and is useless until a note is open, so it loads as its own
 * chunk instead of being parsed on the login screen.
 */
const NotePane = lazy(() =>
  import('./components/NotePane').then((module) => ({ default: module.NotePane }))
)
import { ShareDialog } from './components/ShareDialog'
import { MoveDialog } from './components/MoveDialog'
import { ImportProgress } from './components/ImportProgress'
import { ConfirmDialog } from './components/ConfirmDialog'
import { TrashDialog } from './components/TrashDialog'
import { InputDialog } from './components/InputDialog'
import { AgentsPanel } from './components/AgentsPanel'
import { EncryptionPanel } from './components/EncryptionPanel'
import { ConvertFolderDialog } from './components/ConvertFolderDialog'
import {
  convertFolderToEncrypted,
  convertFolderToPlaintext,
  type ConversionDirection,
} from './lib/folderConversion'
import { UsagePanel } from './components/UsagePanel'
import { ThemePanel } from './components/ThemePanel'
import { LanguagePanel } from './components/LanguagePanel'
import { SettingsDialog, type SettingsTab } from './components/SettingsDialog'
import { PrivateText } from './components/PrivateText'
import { useAgents, useAuth, useIsAdmin, useWorkspace } from './hooks/useFirebase'
import { ensureAccountKeyPair, loadCachedDeviceKey } from './lib/encryption'
import {
  createNoteCipher,
  decryptFolder,
  decryptNoteMeta,
  encryptedFoldersEnabled,
  isEncryptedFolder,
  noteEpochFromEnvelope,
  NoteKeyring,
  openFolderKey,
  openFolderName,
  openNoteBody,
  openNoteKey,
  openRawNoteKey,
  type NoteCipher,
} from './lib/encryptedNotes'
import { openFolderGrant } from './lib/encryptedSharing'
import type { P256KeyPair } from './lib/fmd1'
import type { AwarenessUser } from './lib/collab/awareness'
import { decryptForExport, download, noteToMarkdown, safeFileName } from './lib/export'
import {
  buildVault,
  planVault,
  rewriteAttachmentLinks,
  streamVaultAttachments,
  streamVaultNotes,
} from './lib/vault'
import {
  collectExportAttachments,
  findReferencedAttachments,
  importNoteAttachments,
  isAttachmentPath,
} from './lib/attachments'
import {
  EMPTY_CANVAS_JSON,
  MAX_CANVAS_CHARS,
  canvasTagsOf,
  looksLikeCanvas,
} from './lib/canvas/model'
import type { CanvasFileRef } from './lib/canvas/files'
import { planStateForAnalytics, track } from './lib/analytics'
import { reportPlanState } from './lib/planMetrics'
import { currentBrowser, embeddedBrowserHint } from './lib/browser'
import {
  memoryReport,
  pendingBodies,
  storageEstimate,
  type MemoryReport,
  type StorageReport,
} from './lib/diagnostics'
import { isPermissionError } from './lib/errors'
import { buildTagTree, extractTags, matchesTagFilter, parseTagInput } from './lib/tags'
import { parseWikilinkTarget, resolveWikilink } from './lib/wikilinks'
import { flattenFolders, folderPath, sharedFolderOf } from './lib/folders'
import { applyOrder, isTrashed, setFolderSort, setRootSort, subscribeUserSettings } from './lib/notes'
import {
  DEFAULT_SORT,
  moveOrder,
  nextOrder,
  orderKey,
  resolveSort,
  sortFolders,
  sortNotes,
  type SortMode,
} from './lib/sorting'
import { SortDialog } from './components/SortDialog'
import { SortPanel } from './components/SortPanel'
import { MAX_FOLDER_DEPTH } from './lib/folders'
import { canDropOnFolder, type TreeDragSource } from './lib/treeDrag'
import {
  activeNoteId,
  activeNoteIds,
  activeTab,
  closeNote,
  closePane,
  canSplit,
  closeTab,
  findNote,
  findPane,
  listPanes,
  MAX_PANES,
  mergeIntoPane,
  moveTabToNewPane,
  moveTabToPane,
  openTab,
  pruneUnknownNotes,
  replaceActiveTab,
  sanitizeLayout,
  setActiveTab,
  setRatio,
  singlePane,
  splitPaneWithActiveTab,
  type PaneTree,
  type SplitDirection,
} from './lib/panes'
import { RenameTagDialog } from './components/RenameTagDialog'
import { renameAgent } from './lib/agents'
import {
  formatBytes,
  recordUsage,
  setStorageUsage,
  subscribeCredits,
  subscribeUsage,
  type Credits,
  type UsageTotals,
} from './lib/usage'
import { FREE_TIER } from './lib/quota'
import { requestTopUp } from './lib/credits'
import { subscribeAllowance, type ServerAllowance } from './lib/allowance'
import {
  fetchAccount,
  proxyEnabled,
  startCheckout,
  startPortal,
} from './lib/proxy'
import {
  subscribeSubscription,
  subscriptionActiveAt,
  type Subscription,
} from './lib/subscription'
import { auth, db } from './firebase'
import { retryAllSessions, setAllSessionsMode } from './lib/collab/noteSession'
import { createModeSync } from './lib/collab/modeSync'
import { GuestDraftDialog } from './components/GuestDraftDialog'
import { SignInRequiredDialog } from './components/SignInRequiredDialog'
import { clearGuestDraft, readGuestDraft, isMigratable, guestDraftTitle, type GuestDraft } from './lib/guestDraft'
import { migrateGuestDraft } from './lib/guestMigration'
import { gatedAction, shouldShowGuestView, type GatedAction } from './lib/guestMode'
import { flushGuestEvents } from './lib/guestAnalytics'
import { dismissFirstVisit, firstVisitDismissed, shouldShowFirstVisit } from './lib/firstVisit'
import {
  LOCAL_UID,
  WELCOME_NOTE_ID,
  localStoreSummary,
  migrateLocalStore,
  seedLocalNote,
  setLocalMode,
} from './lib/localStore'
import { localeTag, plural, useT } from './i18n/index.ts'
import type { ProviderStatus, SyncStats } from './lib/collab/provider'
import {
  createEncryptedFolder,
  createFolder,
  createNote,
  fetchNoteBodies,
  grantEncryptedFolderMember,
  importNotes,
  loadMyFolderKeyGrants,
  migrateNoteBodies,
  isAclOwner,
  isEncryptedNote,
  optimisticFolder,
  moveEncryptedNote,
  moveFolder,
  moveNoteTo,
  noteCanEdit,
  renameEncryptedFolder,
  renameFolder,
  reserveNoteId,
  rotateAndRemoveEncryptedFolderMember,
  saveEncryptedNoteContent,
  saveNoteContent,
  subscribeNote,
  newNoteDraft,
  subscribeNoteBody,
  updateFolderSharing,
  updateFolderTags,
  updateNoteSharing,
  type Access,
  type Folder,
  type NewNoteInput,
  type Note,
  type NoteKind,
  type Role,
} from './lib/notes'

const ACTIVE_KEY = 'firemd-active'
const SIDEBAR_KEY = 'firemd-sidebar'
const EXPANDED_KEY = 'firemd-folders'
const PANES_KEY = 'firemd-panes'

/** Tabs and panes as one tree: a pane is a split node's first child. */
interface WorkspaceState {
  layout: PaneTree
  focusedPaneId: string
}

/** The pane a layout change left focused: the one asked for, else the first. */
function focusedOrFirst(layout: PaneTree, preferred: string): string {
  return findPane(layout, preferred)?.id ?? listPanes(layout)[0].id
}

function newId(prefix: string): string {
  const suffix =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
  return `${prefix}-${suffix}`
}

/** Drops cached documents whose tab was closed (unsubscribed) or note removed. */
function keepIds<T>(map: Record<string, T>, ids: string[]): Record<string, T> {
  const keys = Object.keys(map)
  if (keys.length === ids.length && ids.every((id) => id in map)) return map
  const next: Record<string, T> = {}
  for (const id of ids) {
    if (id in map) next[id] = map[id]
  }
  return next
}

type Dialog =
  | { kind: 'none' }
  | { kind: 'settings'; tab: string }
  | { kind: 'share-note'; noteId: string }
  | { kind: 'share-folder'; folderId: string }
  | { kind: 'move'; noteId: string }
  | { kind: 'delete-note'; noteId: string }
  | { kind: 'delete-folder'; folderId: string }
  | { kind: 'convert-folder'; folderId: string; direction: ConversionDirection }
  | { kind: 'rename-folder'; folderId: string }
  | { kind: 'folder-tags'; folderId: string }
  | { kind: 'sort'; folderId: string }
  | { kind: 'rename-tag' }
  | { kind: 'trash' }
  | { kind: 'sign-in-required'; action: GatedAction }

function noteFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get('note')
}

function initialNoteId(): string | null {
  return noteFromUrl() ?? storedActiveNote()
}

function storedActiveNote(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY)
  } catch {
    return null
  }
}

function initialCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === 'collapsed'
  } catch {
    return false
  }
}

function initialExpanded(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY)
    return new Set<string>(raw ? (JSON.parse(raw) as string[]) : [])
  } catch {
    return new Set<string>()
  }
}

/** Restores tabs and splits, falling back to one pane with the last note. */
function initialWorkspace(): WorkspaceState {
  try {
    const raw = localStorage.getItem(PANES_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as { layout?: unknown; focusedPaneId?: unknown }
      const layout = sanitizeLayout(saved.layout)
      if (layout) {
        const panes = listPanes(layout)
        const focused =
          panes.find((pane) => pane.id === saved.focusedPaneId)?.id ?? panes[0].id
        // A `?note=` deep link still wins over whatever was open last time.
        const linked = noteFromUrl()
        if (!linked) return { layout, focusedPaneId: focused }
        const where = findNote(layout, linked)
        if (where) {
          return {
            layout: setActiveTab(layout, where.paneId, where.tabId),
            focusedPaneId: where.paneId,
          }
        }
        return {
          layout: replaceActiveTab(layout, focused, linked, newId('tab')),
          focusedPaneId: focused,
        }
      }
    }
  } catch {
    /* ignore: a corrupt layout is the same as none */
  }
  const paneId = newId('pane')
  return { layout: singlePane(paneId, initialNoteId(), newId('tab')), focusedPaneId: paneId }
}

function AppTree() {
  const t = useT()
  const { user, loading: authLoading, error: authError, doGoogleSignIn, doSignOut } = useAuth()
  const isAdmin = useIsAdmin(user)

  /**
   * The visitor's workspace: the same shell and the same editor as a signed-in
   * session, with localStorage instead of Firestore. A shared-note link still
   * needs a session, so the auth wall stays for that case only.
   */
  const guest = !user &&
    shouldShowGuestView({
      hasUser: false,
      hasSharedNote: noteFromUrl() !== null,
      // `user` is null until the persisted session resolves; that frame is not
      // a visitor (see GuestViewContext.authLoading).
      authLoading,
    })
  const uid = user?.uid ?? LOCAL_UID
  /** The uid the workspace subscribes to: local store for a visitor. */
  const workspaceUid = guest ? LOCAL_UID : user?.uid
  /**
   * Who to subscribe as, or `null` while the session is still being read.
   * Without the null, mount-time effects ran one frame as the visitor's
   * `settings/local` document — a Firestore read the rules then refused — and
   * paid twice for the open notes once the real uid arrived.
   */
  const sessionUid = guest ? LOCAL_UID : (user?.uid ?? null)
  /**
   * Who the tree renders for. A visitor is a real session as far as the shell is
   * concerned: same sidebar, same tabs, same panes — only the transport differs.
   * The fallback keeps the signed-in branches from reading `null`.
   */
  const viewer = user ?? { uid: LOCAL_UID, displayName: null, email: null, photoURL: null }
  const encEnabled = encryptedFoldersEnabled()
  const [encryptionKey, setEncryptionKey] = useState<CryptoKey | null>(null)
  const [accountKeyPair, setAccountKeyPair] = useState<P256KeyPair | null>(null)
  const [folderKeys, setFolderKeys] = useState<Record<string, CryptoKey>>({})
  const [decryptedFolderNames, setDecryptedFolderNames] = useState<Record<string, string>>({})
  const [noteKeys, setNoteKeys] = useState<Record<string, CryptoKey>>({})
  const [noteCiphers, setNoteCiphers] = useState<Record<string, NoteCipher>>({})
  const noteKeyringsRef = useRef<Map<string, NoteKeyring>>(new Map())
  const lastEncryptedKeyRef = useRef<Map<string, string>>(new Map())
  const [decryptedNotesMeta, setDecryptedNotesMeta] = useState<
    Record<string, { title: string; tags: string[] }>
  >({})
  const [decryptedBodies, setDecryptedBodies] = useState<Record<string, string>>({})
  const [shareNoteKey, setShareNoteKey] = useState<Uint8Array | null>(null)
  const registerNoteKey = useCallback((noteId: string, epoch: number, ck: CryptoKey, encryptedKey?: string) => {
    let ring = noteKeyringsRef.current.get(noteId)
    if (!ring) {
      ring = new NoteKeyring()
      noteKeyringsRef.current.set(noteId, ring)
    }
    ring.add(epoch, ck)
    if (encryptedKey) lastEncryptedKeyRef.current.set(noteId, encryptedKey)
    setNoteKeys((prev) => ({ ...prev, [noteId]: ck }))
    setNoteCiphers((prev) => ({ ...prev, [noteId]: createNoteCipher(ring!, noteId) }))
  }, [])
  useEffect(() => {
    if (!user?.uid) {
      noteKeyringsRef.current.clear()
      lastEncryptedKeyRef.current.clear()
      setEncryptionKey(null)
      setAccountKeyPair(null)
      setFolderKeys({})
      setDecryptedFolderNames({})
      setNoteKeys({})
      setNoteCiphers({})
      setDecryptedNotesMeta({})
      setDecryptedBodies({})
      return
    }
    let active = true
    void loadCachedDeviceKey(user.uid).then((key) => {
      if (active) setEncryptionKey(key)
    })
    return () => {
      active = false
    }
  }, [user?.uid])
  useEffect(() => {
    if (!encEnabled || !user?.uid || !encryptionKey) {
      setAccountKeyPair(null)
      return
    }
    let active = true
    void ensureAccountKeyPair(user.uid, encryptionKey)
      .then((pair) => {
        if (active) setAccountKeyPair(pair)
      })
      .catch(() => {
        // Offline or keyring not initialized yet; sharing will retry once unlocked.
      })
    return () => {
      active = false
    }
  }, [encEnabled, encryptionKey, user?.uid])
  const {
    notes: allNotes,
    folders: rawFolders,
    loading: dataLoading,
    listed: listLoaded,
    addNote,
    addFolder,
    addOptimisticFolder,
    dropOptimisticFolder,
    reserveFolderId,
    moveNoteToTrash,
    restoreNoteFromTrash,
    removeNote,
    removeFolder,
  } = useWorkspace(workspaceUid)
  useEffect(() => {
    if (!encEnabled || !encryptionKey) return
    const encrypted = rawFolders.filter(
      (f) => isEncryptedFolder(f) && f.encryptedKey && f.encryptedName
    )
    if (encrypted.length === 0) return
    let active = true
    void (async () => {
      const nextKeys: Record<string, CryptoKey> = {}
      const nextNames: Record<string, string> = {}
      for (const folder of encrypted) {
        try {
          if (folder.ownerId === user?.uid) {
            const fk = await openFolderKey(encryptionKey, folder.id, folder.encryptedKey!)
            const dec = await decryptFolder(folder, encryptionKey)
            nextKeys[folder.id] = fk
            nextNames[folder.id] = dec.name
          } else if (accountKeyPair && user?.uid) {
            const grants = await loadMyFolderKeyGrants(folder.id, user.uid)
            if (grants.length === 0) continue
            const latest = grants.reduce((best, g) => (g.epoch > best.epoch ? g : best))
            const opened = await openFolderGrant(accountKeyPair, folder.id, latest)
            opened.fkRaw.fill(0)
            const name = await openFolderName(opened.fk, folder.id, folder.encryptedName!)
            nextKeys[folder.id] = opened.fk
            nextNames[folder.id] = name
          }
        } catch {
          // Locked or wrong-key folder keeps its empty/placeholder name.
        }
      }
      if (!active) return
      if (Object.keys(nextKeys).length > 0) {
        setFolderKeys((prev) => ({ ...prev, ...nextKeys }))
      }
      if (Object.keys(nextNames).length > 0) {
        setDecryptedFolderNames((prev) => ({ ...prev, ...nextNames }))
      }
    })()
    return () => {
      active = false
    }
  }, [accountKeyPair, encEnabled, encryptionKey, rawFolders, user?.uid])
  const folders = useMemo(
    () =>
      rawFolders.map((folder) =>
        isEncryptedFolder(folder) && folder.id in decryptedFolderNames
          ? { ...folder, name: decryptedFolderNames[folder.id] }
          : folder
      ),
    [rawFolders, decryptedFolderNames]
  )
  const notes = useMemo(() => allNotes.filter((note) => !isTrashed(note)), [allNotes])
  // Trash is the owner's own: a shared note trashed by its owner leaves every
  // member's list, but only the owner may restore or delete it (firestore.rules).
  const trashedNotes = useMemo(
    () => allNotes.filter((note) => isTrashed(note) && note.ownerId === viewer.uid),
    [allNotes, viewer.uid]
  )
  const { agents, error: agentsError } = useAgents(user?.uid)

  /** The local workspace is migrated once per sign-in, not on every auth tick. */
  const guestMigrated = useRef(false)
  // Layout effects run before the data effects below, so the store dispatch is
  // already in place when the first subscription mounts.
  useLayoutEffect(() => setLocalMode(guest), [guest])

  const [workspace, setWorkspace] = useState<WorkspaceState>(initialWorkspace)
  const { layout, focusedPaneId } = workspace
  const focusedPane = findPane(layout, focusedPaneId)
  /** The focused pane's current tab is what every menu and dialog acts on. */
  const activeId = focusedPane ? (activeTab(focusedPane)?.noteId ?? null) : null
  /** Metadata of the open notes; the body arrives through `bodies`. */
  const [notesById, setNotesById] = useState<Record<string, Note>>({})
  /** Bodies of the open notes only: the list never downloads them. */
  const [bodies, setBodies] = useState<Record<string, string>>({})
  const [noteErrors, setNoteErrors] = useState<Record<string, string>>({})
  /**
   * A note read can fail because the note is gone (the rules refuse reads on a
   * missing document). Showing Firestore's own sentence about permissions
   * there told the person nothing they could act on.
   */
  const noteErrorMessage = useCallback(
    (message: string) => (isPermissionError(message) ? t('app.noAccess') : message),
    [t]
  )
  /**
   * Manual moves shown before the server confirms them. A reorder is a write plus
   * a round trip; the row used to sit still until the snapshot came back.
   */
  const [orderOverrides, setOrderOverrides] = useState<Record<string, string[]>>({})
  /**
   * Notes whose document is still being created. Their tab is already open, but
   * subscribing to the doc before it exists would hit "permission denied".
   */
  const [pendingNotes, setPendingNotes] = useState<Set<string>>(new Set())
  const notesByIdFromList = useMemo(
    () => new Map(notes.map((note) => [note.id, note])),
    [notes]
  )
  /**
   * One note, assembled from three cheap places: metadata from the workspace
   * list (already live), the body from its own document, and — for a note the
   * list has never seen, like a `?note=` deep link — its document.
   */
  /**
   * A note ready to render: metadata from the list plus its body document.
   * Null while the body is in flight, which shows "Cargando…" for one frame
   * instead of seeding the editor with an empty document and replacing it.
   */
  const noteFor = useCallback(
    (noteId: string | null): Note | null => {
      if (!noteId) return null
      const rawMeta = notesByIdFromList.get(noteId) ?? notesById[noteId]
      if (!rawMeta) return null
      if (isEncryptedNote(rawMeta)) {
        const decMeta = decryptedNotesMeta[noteId]
        const decBody = decryptedBodies[noteId]
        if (!decMeta || decBody === undefined) return rawMeta
        return {
          ...rawMeta,
          title: decMeta.title,
          tags: decMeta.tags,
          markdown: decBody,
        }
      }
      const body = bodies[noteId]
      const inline = rawMeta.markdown ?? ''
      // A note from before the split still carries its text on the document, so
      // it renders without waiting for (or being able to read) its body.
      if (body === undefined) return inline ? rawMeta : null
      // An empty body document never wins over inline text: that is a note whose
      // migration has not run yet, or whose body read was rejected. Showing it
      // empty would look like the note lost its content.
      if (body === '' && inline) return rawMeta
      return body === inline ? rawMeta : { ...rawMeta, markdown: body }
    },
    [bodies, decryptedBodies, decryptedNotesMeta, notesById, notesByIdFromList]
  )
  const foldersById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders])
  /**
   * Every note as the vault path Obsidian would use. `file` cards store that
   * path, so this is what turns `GUIONES/Acto 1.md` into a note id.
   */
  const canvasFiles = useMemo<CanvasFileRef[]>(
    () =>
      notes.map((note) => ({
        id: note.id,
        title: note.title,
        path: `${
          note.folderId ? `${folderPath(note.folderId, foldersById)}/` : ''
        }${safeFileName(note.title || t('app.untitled'))}.md`,
      })),
    [notes, foldersById, t]
  )

  const [collapsed, setCollapsed] = useState(initialCollapsed)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [isMobile, setIsMobile] = useState(false)
  const [dialog, setDialog] = useState<Dialog>({ kind: 'none' })
  /** The quick switcher: one overlay, opened by Cmd/Ctrl+K or the sidebar. */
  const [switcherOpen, setSwitcherOpen] = useState(false)
  /** The folder that was just created: its row names it in place. */
  const [newFolderId, setNewFolderId] = useState<string | null>(null)
  /**
   * Where the panel's + buttons put new items: the folder you were last working
   * in. Creating a folder makes it the target, so the note you create next
   * lands inside it instead of at the root.
   */
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null)
  /** Names typed while their rename is still in flight, so the row never
   *  falls back to the placeholder name it was created with. */
  const [typedFolderNames, setTypedFolderNames] = useState<Record<string, string>>({})
  const [folderMenu, setFolderMenu] = useState<{ folder: Folder; x: number; y: number } | null>(null)
  /** The row's own menu: the tree is where a file's actions live. */
  const [noteMenu, setNoteMenu] = useState<{ note: Note; x: number; y: number } | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(initialExpanded)
  const [presence, setPresence] = useState<AwarenessUser[]>([])
  /**
   * Space on a tree row asks the pane for the title. A counter rather than a
   * flag: the same request has to work on the same note twice in a row.
   */
  const [titleFocus, setTitleFocus] = useState(0)
  const [status, setStatus] = useState<ProviderStatus>({
    connected: false,
    offline: false,
    pendingWrites: 0,
    updateCount: 0,
    error: null as string | null,
  })
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [rootSort, setRootSortState] = useState<SortMode>(DEFAULT_SORT)
  const [notice, setNotice] = useState<string | null>(null)
  /** Notes written so far in the running import, and how many it plans to write. */
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null)
  const [usage, setUsage] = useState<UsageTotals | null>(null)
  const [credits, setCredits] = useState<Credits | null>(null)
  /** Cuota medida por el proxy; null hasta que el proxy escriba la del día. */
  const [serverAllowance, setServerAllowance] = useState<ServerAllowance | null>(null)
  /** Suscripción individual $5/mes (D15): la escribe el webhook del MoR. */
  const [subscription, setSubscription] = useState<Subscription | null>(null)
  /** A guest draft waiting to be offered after sign-in. */
  const [guestDraft, setGuestDraft] = useState<GuestDraft | null>(null)
  const [guestSaving, setGuestSaving] = useState(false)
  const [guestSaveError, setGuestSaveError] = useState<string | null>(null)
  /** The offer is one-shot per session, even if the auth token refreshes. */
  const guestOffered = useRef(false)
  /** The first-visit band: shown to a visitor until this browser dismisses it. */
  const [firstVisitDismissedState, setFirstVisitDismissedState] = useState(firstVisitDismissed)
  /** Read from inside the tab, so "the app uses 1 GB" can be checked. */
  const [memory, setMemory] = useState<MemoryReport | null>(null)
  const [storage, setStorage] = useState<StorageReport | null>(null)
  const lastStats = useRef<SyncStats | null>(null)
  const importRef = useRef<HTMLInputElement>(null)

  // Once the server order matches what the move asked for, the override is done.
  useEffect(() => {
    const keys = Object.keys(orderOverrides)
    if (keys.length === 0) return
    const serverOrder = (kind: 'notes' | 'folders', parentId: string | null): string[] => {
      const mode = resolveSort(parentId, foldersById, rootSort)
      return kind === 'notes'
        ? sortNotes(notes.filter((note) => (note.folderId ?? null) === parentId), mode).map((n) => n.id)
        : sortFolders(folders.filter((folder) => (folder.parentId ?? null) === parentId), mode).map((f) => f.id)
    }
    const pending = keys.filter((key) => {
      const separator = key.indexOf(':')
      const kind = key.slice(0, separator) as 'notes' | 'folders'
      const raw = key.slice(separator + 1)
      const parentId = raw === 'root' ? null : raw
      const current = serverOrder(kind, parentId)
      return current.join('|') !== orderOverrides[key].join('|')
    })
    if (pending.length !== keys.length) {
      const next: Record<string, string[]> = {}
      pending.forEach((key) => {
        next[key] = orderOverrides[key]
      })
      setOrderOverrides(next)
    }
  }, [folders, foldersById, notes, orderOverrides, rootSort])

  /**
   * Where a new item lands: the folder you picked (created, or clicked), else
   * the folder of the note on screen — you are already working there. Null means
   * the root, and also covers a folder that was deleted in the meantime.
   */
  const targetFolder = useMemo(() => {
    const noteFolderId = activeId
      ? (notes.find((note) => note.id === activeId)?.folderId ?? null)
      : null
    const id = targetFolderId ?? noteFolderId
    return id ? (folders.find((folder) => folder.id === id) ?? null) : null
  }, [activeId, folders, notes, targetFolderId])

  /**
   * With a single pane there is no reason for a second bar: its tabs move into
   * the top bar and the panel actions join that bar's menu. Splits keep a slim
   * strip per pane, because each pane owns its tabs.
   */
  const panes = listPanes(layout)
  const inlinePane = panes.length === 1 ? panes[0] : null
  /** Splitting is what costs memory (one editor per pane), so it is budgeted. */
  const splitAllowed = canSplit(layout)

  /**
   * A note click opens in the focused pane's current tab — the tab model. When
   * the note is already open elsewhere, the pane that has it is focused instead
   * of opening it a second time in a third place.
   */
  const selectNote = useCallback((id: string | null) => {
    setWorkspace((ws) => {
      if (!id) {
        const pane = findPane(ws.layout, ws.focusedPaneId)
        const tab = pane ? activeTab(pane) : null
        if (!pane || !tab) return ws
        return { ...ws, layout: closeTab(ws.layout, pane.id, tab.id) }
      }
      // Already here (both panes can show the same note): just activate it.
      const here = findPane(ws.layout, ws.focusedPaneId)
      const mine = here?.tabs.find((tab) => tab.noteId === id)
      if (here && mine) {
        const next = setActiveTab(ws.layout, here.id, mine.id)
        return next === ws.layout ? ws : { ...ws, layout: next }
      }
      const where = findNote(ws.layout, id)
      if (where) {
        const next = setActiveTab(ws.layout, where.paneId, where.tabId)
        if (next === ws.layout && where.paneId === ws.focusedPaneId) return ws
        return { layout: next, focusedPaneId: where.paneId }
      }
      return { ...ws, layout: replaceActiveTab(ws.layout, ws.focusedPaneId, id, newId('tab')) }
    })
  }, [])

  /**
   * Opening a note also says where you are working: its folder is where the +
   * buttons will put the next note, canvas or folder.
   */
  const openNote = useCallback(
    (id: string) => {
      selectNote(id)
      setTargetFolderId(notes.find((note) => note.id === id)?.folderId ?? null)
    },
    [notes, selectNote]
  )

  /**
   * Cmd+K (Ctrl+K elsewhere, plus the Cmd/Ctrl+P alias) opens the quick
   * switcher from anywhere, including inside the editor, where no note-level
   * binding owns that chord. A dialog on screen owns the keyboard, so the
   * switcher waits: two modals at once is one too many.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isQuickSwitchShortcut(event)) return
      if (dialog.kind !== 'none') return
      event.preventDefault()
      // A menu open behind the overlay would keep its own Escape handler.
      setNoteMenu(null)
      setFolderMenu(null)
      setSwitcherOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog.kind])

  /**
   * Opening from the switcher: plain Enter takes the focused pane's current
   * tab, like clicking a row. Cmd/Ctrl+Enter gives the note its own tab, so the
   * page you were reading stays where it was.
   */
  const openFromSwitcher = useCallback(
    (id: string, options: { newTab: boolean }) => {
      if (options.newTab) {
        setWorkspace((ws) => ({
          layout: openTab(ws.layout, ws.focusedPaneId, id, newId('tab')),
          focusedPaneId: ws.focusedPaneId,
        }))
        setTargetFolderId(notes.find((note) => note.id === id)?.folderId ?? null)
      } else {
        openNote(id)
      }
      setSwitcherOpen(false)
      if (isMobile) setSidebarOpen(false)
    },
    [isMobile, notes, openNote]
  )

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (!sessionUid) return
    return subscribeUserSettings(sessionUid, (settings) => setRootSortState(settings.rootSort))
  }, [sessionUid])

  // Usage and credits are only read by the usage dialog: subscribe when it
  // opens instead of using two of the startup listeners.
  /** The settings section on screen, or null when the dialog is closed. */
  const settingsTab = dialog.kind === 'settings' ? dialog.tab : null
  const [modeSync] = useState(() => createModeSync(fetchAccount, setAllSessionsMode))
  const syncCollabMode = useCallback(async () => {
    if (proxyEnabled) await modeSync.sync()
  }, [modeSync])

  // Decide collab mode from `/v1/account` (D1): start in lightweight free mode
  // so free sessions make zero presence writes before the server responds. A
  // failed request is retried with backoff and, after that, whenever the person
  // comes back to the tab, so a paid session never stays in free mode.
  useEffect(() => {
    if (!proxyEnabled) {
      setAllSessionsMode('live')
      return
    }
    setAllSessionsMode('free')
    if (!user) return
    void modeSync.sync()
    const resume = () => {
      if (document.visibilityState === 'visible') modeSync.resume()
    }
    window.addEventListener('focus', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
      modeSync.stop()
    }
  }, [user, modeSync])

  const usageOpen = settingsTab === 'usage'
  useEffect(() => {
    if (!user) {
      setUsage(null)
      setCredits(null)
      setServerAllowance(null)
      setSubscription(null)
      return
    }
    if (!usageOpen) return
    const offUsage = subscribeUsage(user.uid, setUsage)
    const offCredits = subscribeCredits(user.uid, setCredits)
    const offAllowance = subscribeAllowance(user.uid, setServerAllowance)
    return () => {
      offUsage()
      offCredits()
      offAllowance()
    }
  }, [user, usageOpen])

  // El plan (D15) se lee en cuanto se abre el panel: la pestaña de cuenta lo
  // nombra y la de uso lo muestra y lo gestiona. Es un solo documento, y no se
  // reabre al cambiar de pestaña.
  const settingsOpen = settingsTab !== null
  useEffect(() => {
    if (!user || !settingsOpen) return
    return subscribeSubscription(user.uid, setSubscription)
  }, [user, settingsOpen])

  const handleStats = useCallback(
    (stats: SyncStats) => {
      if (!user) return
      const previous = lastStats.current
      lastStats.current = stats
      if (!previous) return
      const delta = (next: number, before: number) => Math.max(0, next - before)
      const writes =
        delta(stats.blocksWritten, previous.blocksWritten) +
        delta(stats.manifestWrites, previous.manifestWrites) +
        delta(stats.presenceWrites ?? 0, previous.presenceWrites ?? 0)
      const deletes =
        delta(stats.blocksDeleted, previous.blocksDeleted) +
        delta(stats.presenceDeletes ?? 0, previous.presenceDeletes ?? 0)
      void recordUsage(user.uid, {
        writes,
        reads: delta(stats.blocksApplied, previous.blocksApplied),
        deletes,
        bytesWritten: delta(stats.bytesWritten, previous.bytesWritten),
        bytesRead: delta(stats.bytesApplied, previous.bytesApplied),
        // La cuota humana cuenta acciones del editor, no escrituras de
        // Firestore: el mismo delta que produjo esta sesión.
        humanOps: writes + deletes,
      }).catch(() => undefined)
    },
    [user]
  )

  // `notes` changes on every save (typing included). Writing the storage total
  // on each one was a Firestore write per second; the number is only read by the
  // account panel, so settle first.
  useEffect(() => {
    if (!user) return
    // Bodies are not in the list any more, so the size travels with the note.
    const storage = notes.reduce((sum, note) => sum + (note.markdownBytes ?? 0), 0)
    const timer = setTimeout(() => {
      void setStorageUsage(user.uid, storage).catch(() => undefined)
    }, 5000)
    return () => clearTimeout(timer)
  }, [user, notes])

  useEffect(() => {
    if (!user) return
    track('app_open', user.uid, { platform: isMobile ? 'mobile' : 'desktop' })
  }, [user, isMobile])

  useEffect(() => {
    if (!user || presence.length === 0) return
    track('collab_session', user.uid, { peers: presence.length })
  }, [user, presence.length])

  useEffect(() => {
    if (!user) return
    const state = planStateForAnalytics({
      subscribed: subscription?.status === 'active' || subscription?.status === 'grace' || subscription?.status === 'cancelled',
      quotaState: status.quotaState ?? null,
    })
    reportPlanState(user.uid, state)
  }, [user, subscription?.status, status.quotaState])

  // A visitor who signs in brings the workspace with them: the local notes and
  // folders are copied into Firestore once, and the local copy is cleared only
  // after the whole copy succeeds. The single-draft path stays as a fallback for
  // a draft saved before the workspace existed.
  useEffect(() => {
    if (!user) {
      setGuestDraft(null)
      guestOffered.current = false
      guestMigrated.current = false
      return
    }
    flushGuestEvents(user.uid)
    const summary = localStoreSummary()
    if (summary.notes > 0 && !guestMigrated.current) {
      guestMigrated.current = true
      void migrateLocalStore(user.uid, { createFolder, createNote, saveNoteContent })
        .then(({ notes: migratedNotes, folders: migratedFolders }) =>
          setNotice(
            t('guest.storeSaved', { notes: migratedNotes, folders: migratedFolders })
          )
        )
        .catch(() => setNotice(t('guest.storeSaveFailed')))
      return
    }
    if (guestOffered.current) return
    guestOffered.current = true
    const draft = readGuestDraft()
    if (isMigratable(draft)) setGuestDraft(draft)
  }, [user, t])

  // Only *visible* notes cost a subscription, and it is a body subscription: the
  // metadata already arrives with the workspace list, so a tab no longer holds a
  // second copy of the note document.
  const openIdsKey = activeNoteIds(layout)
    .filter((id) => !pendingNotes.has(id))
    .join('|')
  /** Every open note id, including the ones still being created. */
  const allOpenIdsKey = activeNoteIds(layout).join('|')
  useEffect(() => {
    if (!sessionUid) {
      setBodies({})
      setNotesById({})
      setNoteErrors({})
      return
    }
    const ids = openIdsKey ? openIdsKey.split('|') : []
    // Keep the optimistic body of a note that is still being created: dropping
    // it would put the pane back to "Cargando…" right after it opened.
    const keep = allOpenIdsKey ? allOpenIdsKey.split('|') : []
    setBodies((prev) => keepIds(prev, keep))
    const offs = ids.map((id) =>
      subscribeNoteBody(
        id,
        (body) => {
          // A note created moments ago may not have its body document yet.
          setBodies((prev) => ({ ...prev, [id]: body ?? '' }))
          setNoteErrors((prev) => {
            if (!(id in prev)) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
        },
        (message) => setNoteErrors((prev) => ({ ...prev, [id]: noteErrorMessage(message) }))
      )
    )
    return () => offs.forEach((off) => off())
  }, [openIdsKey, allOpenIdsKey, sessionUid, noteErrorMessage])

  useEffect(() => {
    if (!encEnabled || !encryptionKey) return
    const ids = openIdsKey ? openIdsKey.split('|') : []
    if (ids.length === 0) return
    let active = true
    void (async () => {
      for (const id of ids) {
        const meta = notesByIdFromList.get(id) ?? notesById[id]
        if (!meta || !isEncryptedNote(meta) || !meta.encryptedKey) continue
        try {
          let wrapperKey: CryptoKey
          if (meta.folderId) {
            let fk = folderKeys[meta.folderId]
            if (!fk) {
              const folder = rawFolders.find((f) => f.id === meta.folderId)
              if (!folder?.encryptedKey) continue
              fk = await openFolderKey(encryptionKey, folder.id, folder.encryptedKey)
              if (active) setFolderKeys((prev) => ({ ...prev, [folder.id]: fk }))
            }
            wrapperKey = fk
          } else {
            // Encrypted notes moved to root (or detached on folder delete) are wrapped under UMK.
            wrapperKey = encryptionKey
          }
          const keyChanged = lastEncryptedKeyRef.current.get(id) !== meta.encryptedKey
          const noteEpoch = meta.encryptedMeta ? noteEpochFromEnvelope(meta.encryptedMeta) : 1
          const ck =
            !keyChanged && noteKeys[id]
              ? noteKeys[id]
              : await openNoteKey(wrapperKey, id, meta.encryptedKey)
          const decrypted = await decryptNoteMeta(meta, ck)
          const rawBody = bodies[id]
          const plainBody = rawBody ? await openNoteBody(ck, id, rawBody) : ''
          if (!active) return
          if (keyChanged || !noteKeys[id] || !noteCiphers[id]) {
            registerNoteKey(id, noteEpoch, ck, meta.encryptedKey)
          }
          setDecryptedNotesMeta((prev) => ({
            ...prev,
            [id]: { title: decrypted.title, tags: decrypted.tags },
          }))
          if (rawBody !== undefined) {
            setDecryptedBodies((prev) => ({ ...prev, [id]: plainBody }))
          }
        } catch {
          // Locked or corrupt note stays behind the unavailable placeholder.
        }
      }
    })()
    return () => {
      active = false
    }
  }, [
    bodies,
    encEnabled,
    encryptionKey,
    folderKeys,
    noteCiphers,
    noteKeys,
    notesById,
    notesByIdFromList,
    openIdsKey,
    rawFolders,
    registerNoteKey,
  ])

  /**
   * A note the list has never seen — a `?note=` deep link, or one just created
   * in another tab — still needs its metadata. This is the only place a whole
   * note document is subscribed, and only while the list does not know it.
   */
  const orphanIdsKey = activeNoteIds(layout)
    .filter((id) => !pendingNotes.has(id) && !notesByIdFromList.has(id))
    .join('|')
  /** Drafts of notes still being written are pruned by their own lifetime. */
  const pendingKey = Array.from(pendingNotes).join('|')
  useEffect(() => {
    if (!sessionUid) return
    const ids = orphanIdsKey ? orphanIdsKey.split('|') : []
    const pendingIds = pendingKey ? pendingKey.split('|') : []
    setNotesById((prev) => keepIds(prev, [...ids, ...pendingIds]))
    if (ids.length === 0) return
    const offs = ids.map((id) =>
      subscribeNote(
        id,
        (note) => {
          setNotesById((prev) => {
            if (!note) {
              if (!(id in prev)) return prev
              const next = { ...prev }
              delete next[id]
              return next
            }
            return { ...prev, [id]: note }
          })
          setNoteErrors((prev) => {
            // A note that arrives clears whatever an earlier snapshot reported;
            // an error that outlived its cause pinned a readable note behind
            // "no access" until the next edit of its body.
            if (note) {
              if (!(id in prev)) return prev
              const next = { ...prev }
              delete next[id]
              return next
            }
            return id in prev ? prev : { ...prev, [id]: t('app.noAccess') }
          })
        },
        (message) => setNoteErrors((prev) => ({ ...prev, [id]: noteErrorMessage(message) }))
      )
    )
    return () => offs.forEach((off) => off())
  }, [orphanIdsKey, pendingKey, noteErrorMessage, t, sessionUid])

  /**
   * Tabs restored from `localStorage` can name notes that no longer exist —
   * deleted from another device, or from an account that was wiped. Once the
   * workspace list has loaded it is the authority: a tab whose note is gone is
   * closed, so panes stop subscribing to documents the rules refuse to read and
   * a note deleted on another device does not leave a dead tab behind. A
   * `?note=` link and notes still being created are kept.
   */
  useEffect(() => {
    // `listed` is the point where the workspace list is authoritative: before
    // it, `notes` is empty for a frame (no session yet) and pruning would throw
    // away a perfectly good layout.
    if (guest || !listLoaded) return
    const known = new Set(notes.map((note) => note.id))
    // Notes the list cannot know about yet: still being created, or opened from
    // a `?note=` link to somebody else's document.
    const keep = Array.from(pendingNotes)
    const linked = noteFromUrl()
    if (linked) keep.push(linked)
    setWorkspace((ws) => {
      const layout = pruneUnknownNotes(ws.layout, known, keep)
      if (layout === ws.layout) return ws
      // Nothing survived: one empty pane. The effect below opens the first note
      // of the workspace in it, which is where a first visit lands too.
      if (!layout) {
        const paneId = newId('pane')
        return { layout: singlePane(paneId, null, newId('tab')), focusedPaneId: paneId }
      }
      const panes = listPanes(layout)
      const focused = panes.find((pane) => pane.id === ws.focusedPaneId)?.id ?? panes[0].id
      return { layout, focusedPaneId: focused }
    })
  }, [guest, listLoaded, notes, pendingNotes])

  useEffect(() => {
    setPresence([])
  }, [focusedPaneId])

  // Splits are a desktop feature; on a phone every open file becomes a tab of the
  // single visible pane instead of being hidden behind the tree.
  useEffect(() => {
    if (!isMobile) return
    setWorkspace((ws) => {
      if (listPanes(ws.layout).length === 1) return ws
      const pane = mergeIntoPane(ws.layout, ws.focusedPaneId)
      return { layout: pane, focusedPaneId: pane.id }
    })
  }, [isMobile])

  useEffect(() => {
    if (!activeId && focusedPane && focusedPane.tabs.length === 0 && notes.length > 0) {
      selectNote(notes[0].id)
    }
  }, [notes, activeId, focusedPane, selectNote])

  // Tabs and splits survive a reload; ACTIVE_KEY stays as a migration fallback.
  useEffect(() => {
    try {
      localStorage.setItem(PANES_KEY, JSON.stringify(workspace))
      const noteId = activeNoteId(workspace.layout, workspace.focusedPaneId)
      if (noteId) localStorage.setItem(ACTIVE_KEY, noteId)
      else localStorage.removeItem(ACTIVE_KEY)
    } catch {
      /* ignore */
    }
  }, [workspace])

  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(Array.from(expanded)))
    } catch {
      /* ignore */
    }
  }, [expanded])

  const refreshDiagnostics = useCallback(() => {
    setMemory(memoryReport())
    void storageEstimate().then(setStorage)
  }, [])

  const handleMigrateBodies = useCallback(async () => {
    const legacy = notes.filter(
      (note) => (note.markdown ?? '') !== '' && note.markdownBytes === undefined
    )
    if (legacy.length === 0) return
    setNotice(t('notice.migrateStart', { count: legacy.length }))
    try {
      const { migrated, failed } = await migrateNoteBodies(legacy)
      setNotice(
        failed.length === 0
          ? t('notice.migrateDone', { count: migrated.length })
          : t('notice.migrateDoneFailed', { count: migrated.length, failed: failed.length })
      )
    } catch {
      setNotice(t('notice.migrateFailed'))
    }
    refreshDiagnostics()
  }, [notes, refreshDiagnostics, t])

  useEffect(() => {
    if (settingsTab === 'usage') refreshDiagnostics()
  }, [settingsTab, refreshDiagnostics])


  const handleSaveGuestDraft = useCallback(async () => {
    if (!user || !guestDraft) return
    setGuestSaving(true)
    setGuestSaveError(null)
    try {
      const noteId = await migrateGuestDraft(user.uid, guestDraft)
      clearGuestDraft()
      setGuestDraft(null)
      setNotice(t('guest.saved'))
      setWorkspace((current) => ({
        layout: openTab(current.layout, focusedPaneId, noteId, newId('tab')),
        focusedPaneId,
      }))
      track('guest_draft_saved', user.uid, { source: 'migration' })
    } catch {
      setGuestSaveError(t('guest.saveFailed'))
    } finally {
      setGuestSaving(false)
    }
  }, [user, guestDraft, focusedPaneId, t])

  const handleDiscardGuestDraft = useCallback(() => {
    clearGuestDraft()
    setGuestDraft(null)
    setGuestSaveError(null)
  }, [])

  /**
   * Import and export move a whole vault through the server, so a visitor gets
   * the explanation and the sign-in button instead of an action that cannot run.
   * Returns false when the action was refused.
   */
  const allowImportExport = useCallback(
    (action: GatedAction) => {
      const blocked = gatedAction(Boolean(user), action)
      if (blocked) setDialog({ kind: 'sign-in-required', action: blocked })
      return blocked === null
    },
    [user]
  )

  /** The file picker only opens for a session: no orphan dialog after choosing. */
  const requestImport = useCallback(() => {
    // One import at a time: the picker would queue a second run behind the one
    // already writing notes.
    if (importProgress) return
    if (allowImportExport('import')) importRef.current?.click()
  }, [allowImportExport, importProgress])

  const handleExportAll = useCallback(async () => {
    if (!allowImportExport('export')) return
    if (notes.length === 0) return
    // The list carries no bodies: an export reads them once, at export time.
    setNotice(t('notice.exportPreparing', { count: notes.length }))
    try {
      const bodies = await fetchNoteBodies(
        notes.map((note) => note.id),
        {
          onProgress: (done) =>
            setNotice(t('notice.exportProgress', { done, total: notes.length })),
        }
      )
      const complete = notes.map((note) => ({
        ...note,
        markdown: bodies.get(note.id) ?? note.markdown ?? '',
      }))
      const {
        notes: decryptedNotes,
        folders: decryptedFolders,
        skippedEncrypted,
      } = await decryptForExport(complete, folders, encryptionKey)
      const exported = proxyEnabled ? await collectExportAttachments(decryptedNotes) : null
      const withBodies = exported
        ? decryptedNotes.map((note) => ({
            ...note,
            markdown: rewriteAttachmentLinks(note.markdown, exported.links),
          }))
        : decryptedNotes
      const vault = buildVault(withBodies, decryptedFolders, new Date(), exported?.attachments)
      download(vault.blob, vault.fileName, 'application/zip')
      const summary = { count: vault.notes, file: vault.fileName }
      setNotice(
        exported && exported.missing > 0
          ? t('notice.exportDoneMissing', { ...summary, missing: exported.missing })
          : skippedEncrypted > 0
            ? t('notice.exportDoneSkippedEncrypted', { ...summary, skipped: skippedEncrypted })
            : t('notice.exportDone', summary)
      )
      track('export', user?.uid, { kind: 'vault' })
    } catch {
      setNotice(t('notice.exportFailed'))
    }
  }, [notes, folders, encryptionKey, t, user, allowImportExport])

  const handleExportNote = useCallback(
    async (note: Note) => {
      if (!allowImportExport('export')) return
      // A row can export a note that was never opened, and only open notes keep
      // their body in the workspace list: read the one we are about to write.
      let markdown = note.markdown ?? ''
      if (markdown === '') {
        const bodies = await fetchNoteBodies([note.id])
        markdown = bodies.get(note.id) ?? ''
      }
      if (note.kind === 'canvas') {
        // The JSON is the file: no title heading, no reformatting.
        download(markdown, `${safeFileName(note.title)}.canvas`, 'application/x-obsidian-canvas')
        track('export', user?.uid, { kind: 'canvas' })
        return
      }
      download(noteToMarkdown({ ...note, markdown }), `${safeFileName(note.title)}.md`, 'text/markdown')
      track('export', user?.uid, { kind: 'md' })
    },
    [user, allowImportExport]
  )

  const handleImportFiles = useCallback(
    async (files: FileList | null) => {
      if (!files) return
      // A run already in flight owns the counters both bars read.
      if (importProgress) return
      // The input is always in the DOM: the guard belongs here too, not only on
      // the buttons that open the picker.
      if (!allowImportExport('import')) return
      const list = Array.from(files)
      // Keyed by lower-case path: the props array does not contain folders created
      // during this import, so the cache is the source of truth (this used to
      // create one folder per note).
      const normalizeKey = (name: string) => name.normalize('NFC').trim().toLowerCase()
      const folderCache = new Map<string, Folder>()
      for (const folder of folders) {
        const parentChain: string[] = []
        let cursor: Folder | undefined = folder
        while (cursor) {
          parentChain.unshift(normalizeKey(cursor.name))
          cursor = cursor.parentId ? folders.find((f) => f.id === cursor!.parentId) : undefined
        }
        folderCache.set(`/${parentChain.join('/')}`, folder)
      }
      // Title of the first imported note, so the import can open something.
      let first: string | null = null
      let imported = 0
      let failedNotes = 0
      let skippedAttachments = 0
      let failedAttachments = 0
      /** The plan wall's own sentence, if one refused an upload. */
      let wall: string | null = null
      let skippedJunk = 0
      let skippedLarge = 0

      // The bar counts notes handed to the queue, not commits: a flush is up to
      // 50 notes over one round trip, so counting writes would leave it still
      // for most of a small vault. Published per note: the numbers are the
      // point of the bar.
      const progress = { done: 0, total: list.length }
      const publishProgress = () =>
        setImportProgress({ done: progress.done, total: progress.total })
      publishProgress()

      // One write per note, committed in chunks: the create-then-content pair was
      // two round trips per note (1.000 of them for a 500-note vault).
      const queue: NewNoteInput[] = []
      const flush = async () => {
        if (queue.length === 0) return
        const pending = queue.splice(0, queue.length)
        const { created, failed } = await importNotes(uid, pending, { umk: encryptionKey })
        imported += created.length
        if (failed > 0) failedNotes += failed
        if (!first && created.length > 0) first = created[0]
      }

      const resolveImportFolder = async (folderName: string | null): Promise<Folder | undefined> => {
        let folder: Folder | undefined
        if (folderName) {
          // `GUIONES/V3` becomes V3 inside GUIONES, one folder per segment.
          const segments = folderName.split('/').filter(Boolean).slice(0, MAX_FOLDER_DEPTH)
          let parentId: string | null = null
          for (const segment of segments) {
            const key = `${parentId ?? ''}/${normalizeKey(segment)}`
            folder = folderCache.get(key)
            if (!folder) {
              // Imported folders inherit the ordering of their parent too.
              const inherited: SortMode = parentId
                ? resolveSort(parentId, foldersById, rootSort)
                : rootSort
              folder = (await addFolder(segment, parentId, { sort: inherited })) ?? undefined
              if (folder) folderCache.set(key, folder)
            }
            if (!folder) break
            parentId = folder.id
          }
        }
        return folder
      }

      const toNewNoteInput = (
        title: string,
        markdown: string,
        folder: Folder | undefined,
        kind: NoteKind
      ): NewNoteInput => ({
        title,
        markdown: markdown.slice(0, kind === 'canvas' ? MAX_CANVAS_CHARS : 250_000),
        // A canvas has no frontmatter: its tags come from the cards.
        tags: kind === 'canvas' ? canvasTagsOf(markdown) : extractTags(markdown),
        folder: folder ?? null,
        ...(kind === 'canvas' ? { kind } : {}),
      })

      const pushNote = async (
        title: string,
        markdown: string,
        folderName: string | null,
        kind: NoteKind = 'note'
      ) => {
        const folder = await resolveImportFolder(folderName)
        queue.push(toNewNoteInput(title, markdown, folder, kind))
        progress.done += 1
        publishProgress()
        if (queue.length >= 50) await flush()
      }

      // The bar goes away with a throw as much as with a success: a stuck
      // progress card would outlive the run it describes.
      try {
        for (const file of list) {
          if (/\.zip$/i.test(file.name)) {
            const zipBytes = new Uint8Array(await file.arrayBuffer())
            // Two passes: the plan reads only the ZIP directory (paths and sizes),
            // then the bodies stream one at a time. Inflating and decoding the
            // whole vault up front held 2-3× its size while importing.
            const plan = planVault(zipBytes)
            // The zip replaces its own file in the count: the plan knows how many
            // notes it holds, so the bar has a total before the first write.
            progress.total += plan.notes.length - 1
            publishProgress()
            const linkedAttachments = new Set<string>()
            const failedPaths = new Set<string>()
            let streamed = 0
            // One note at a time, and its own files with it: neither every body
            // nor every image of the vault is ever in memory together.
            for await (const entry of streamVaultNotes(zipBytes, plan)) {
              streamed += 1
              const kind = entry.kind ?? 'note'
              const referenced = proxyEnabled
                ? findReferencedAttachments(entry.markdown, plan.attachments)
                : []
              if (referenced.length === 0) {
                await pushNote(entry.title, entry.markdown, entry.folder, kind)
                continue
              }
              for (const att of referenced) linkedAttachments.add(att.path)
              // An attachment hangs from a note that already exists, so this one
              // is written on its own instead of waiting in the queue.
              const folder = await resolveImportFolder(entry.folder)
              const { created, failed } = await importNotes(
                uid,
                [toNewNoteInput(entry.title, entry.markdown, folder, kind)],
                { umk: encryptionKey }
              )
              imported += created.length
              failedNotes += failed
              if (!first && created.length > 0) first = created[0]
              const noteId = created[0]
              if (noteId) {
                const maxChars = kind === 'canvas' ? MAX_CANVAS_CHARS : 250_000
                const result = await importNoteAttachments({
                  noteId,
                  markdown: entry.markdown,
                  referenced,
                  all: plan.attachments,
                  read: streamVaultAttachments(
                    zipBytes,
                    plan,
                    new Set(referenced.map((att) => att.source))
                  ),
                  rewrite: rewriteAttachmentLinks,
                  save: (markdown) =>
                    saveNoteContent(noteId, { markdown: markdown.slice(0, maxChars), maxChars }),
                })
                for (const path of result.failed) failedPaths.add(path)
                wall ??= result.wall
              } else {
                // The note itself was not created, so its files never got a chance:
                // they count as failed, not as skipped.
                for (const att of referenced) failedPaths.add(att.path)
              }
              progress.done += 1
              publishProgress()
            }
            failedAttachments += failedPaths.size
            skippedAttachments += plan.attachments.length - linkedAttachments.size
            // Notes the second pass dropped (AppleDouble bodies) are already in
            // the total, so settle them instead of stopping one short.
            progress.done += plan.notes.length - streamed
            publishProgress()
            skippedAttachments += plan.skipped.filter((s) => s.reason === 'attachment').length
            skippedJunk += plan.skipped.filter((s) => s.reason === 'junk').length
            const large = plan.skipped.filter((s) => s.reason === 'too-large')
            const largeAttachments = large.filter((s) => isAttachmentPath(s.path)).length
            skippedAttachments += largeAttachments
            skippedLarge += large.length - largeAttachments
            continue
          }

          const text = await file.text()
          if (/\.canvas$/i.test(file.name)) {
            if (!looksLikeCanvas(text)) {
              failedNotes++
              // A file that never became a note still leaves the count, or the
              // bar waits for it forever.
              progress.done += 1
              publishProgress()
              continue
            }
            await pushNote(file.name.replace(/\.canvas$/i, '').slice(0, 300), text, null, 'canvas')
            continue
          }
          const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim()
          await pushNote((heading || file.name.replace(/\.md$/i, '')).slice(0, 300), text, null)
        }

        await flush()
      } finally {
        setImportProgress(null)
      }
      track('import', uid, { count: imported })
      const details: string[] = []
      if (skippedJunk > 0)
        details.push(t('notice.importSkippedSystem', { count: skippedJunk }))
      if (skippedAttachments > 0)
        details.push(t('notice.importSkippedAttachments', { count: skippedAttachments }))
      if (skippedLarge > 0)
        details.push(t('notice.importSkippedLarge', { count: skippedLarge }))
      if (failedNotes > 0)
        details.push(t('notice.importSkippedFailed', { count: failedNotes }))
      if (failedAttachments > 0)
        details.push(t('notice.importFailedAttachments', { count: failedAttachments }))
      const summary =
        details.length > 0
          ? t('notice.importDoneSkipped', { count: imported, details: details.join(', ') })
          : t('notice.importDone', { count: imported })
      setNotice(wall ? `${summary} ${wall}` : summary)
      if (first) selectNote(first)
    },
    [addFolder, allowImportExport, encryptionKey, folders, foldersById, importProgress, rootSort, selectNote, t, uid]
  )

  const focusPane = useCallback((paneId: string) => {
    setWorkspace((ws) =>
      ws.focusedPaneId === paneId || !findPane(ws.layout, paneId)
        ? ws
        : { ...ws, focusedPaneId: paneId }
    )
  }, [])

  const activateTab = useCallback((paneId: string, tabId: string) => {
    setWorkspace((ws) => {
      const layout = setActiveTab(ws.layout, paneId, tabId)
      if (layout === ws.layout && ws.focusedPaneId === paneId) return ws
      return { layout, focusedPaneId: paneId }
    })
  }, [])

  const closePaneTab = useCallback((paneId: string, tabId: string) => {
    setWorkspace((ws) => {
      const layout = closeTab(ws.layout, paneId, tabId)
      if (layout === ws.layout) return ws
      const panes = listPanes(layout)
      const focused = panes.some((pane) => pane.id === ws.focusedPaneId)
        ? ws.focusedPaneId
        : panes[0].id
      return { layout, focusedPaneId: focused }
    })
  }, [])

  /** The X in the tab bar: closes the pane itself, tabs and all. */
  const closePaneAt = useCallback((paneId: string) => {
    setWorkspace((ws) => {
      const layout = closePane(ws.layout, paneId)
      if (layout === ws.layout) return ws
      const panes = listPanes(layout)
      const focused = panes.some((pane) => pane.id === ws.focusedPaneId)
        ? ws.focusedPaneId
        : panes[0].id
      return { layout, focusedPaneId: focused }
    })
  }, [])

  /**
   * Splits a pane and focuses the new half, which opens with a copy of the page
   * you were reading: the next file click replaces it there.
   */
  const splitPaneAt = useCallback((paneId: string, direction: SplitDirection) => {
    setWorkspace((ws) => {
      // Every pane holds an editor: the budget is what keeps memory bounded.
      if (!canSplit(ws.layout)) return ws
      const ids = { paneId: newId('pane'), tabId: newId('tab'), splitId: newId('split') }
      const layout = splitPaneWithActiveTab(ws.layout, paneId, direction, ids)
      if (layout === ws.layout) return ws
      return { layout, focusedPaneId: ids.paneId }
    })
  }, [])

  /**
   * A tab dropped between two tabs of a strip — including its own, which is how
   * a drag reorders them. The pane under the pointer takes the focus, because it
   * now holds the tab you were just using.
   */
  const dropTabAt = useCallback((source: TabDragSource, paneId: string, index: number) => {
    setWorkspace((ws) => {
      const layout = moveTabToPane(ws.layout, source, paneId, index)
      if (layout === ws.layout) return ws
      return { layout, focusedPaneId: focusedOrFirst(layout, paneId) }
    })
  }, [])

  /**
   * A tab dropped on a pane's body: the centre moves it in, a side splits the
   * pane and leaves the tab alone in the new half.
   */
  const dropTabOnZone = useCallback((source: TabDragSource, paneId: string, zone: DropZone) => {
    setWorkspace((ws) => {
      if (zone === 'center') {
        const layout = moveTabToPane(ws.layout, source, paneId)
        if (layout === ws.layout) return ws
        return { layout, focusedPaneId: focusedOrFirst(layout, paneId) }
      }
      // Every pane holds an editor: a split has to fit the same budget the
      // split buttons respect.
      if (!canSplit(ws.layout)) return ws
      const ids = { paneId: newId('pane'), splitId: newId('split') }
      const layout = moveTabToNewPane(ws.layout, source, paneId, zone, ids)
      if (layout === ws.layout) return ws
      return { layout, focusedPaneId: focusedOrFirst(layout, ids.paneId) }
    })
  }, [])

  const resizeSplit = useCallback((splitId: string, ratio: number) => {
    setWorkspace((ws) => {
      const layout = setRatio(ws.layout, splitId, ratio)
      return layout === ws.layout ? ws : { ...ws, layout }
    })
  }, [])

  const handleChooseSort = useCallback(
    async (mode: SortMode, folderId: string | null) => {
      if (folderId) {
        await setFolderSort(folderId, mode)
        return
      }
      // The root list is local first: a visitor has an order too, they just
      // have nowhere to save it.
      setRootSortState(mode)
      if (uid) await setRootSort(uid, mode)
    },
    [uid]
  )

  /** Moves a note one position inside its folder (manual order only). */
  const handleMoveNote = useCallback(
    async (note: Note, direction: -1 | 1) => {
      if (!uid) return
      const parentId = note.folderId ?? null
      const mode = resolveSort(parentId, foldersById, rootSort)
      if (mode !== 'manual') {
        setNotice(t('notice.orderNeedsManual'))
        return
      }
      const siblings = sortNotes(notes.filter((n) => (n.folderId ?? null) === parentId), 'manual')
      // One write in the common case, a renumber only when the gap ran out.
      const move = moveOrder(siblings.map((n) => ({ id: n.id, order: n.order })), note.id, direction)
      if (!move) return
      const key = orderKey('notes', parentId)
      setOrderOverrides((prev) => ({ ...prev, [key]: move.ids }))
      try {
        await applyOrder('notes', move.updates)
      } catch {
        // The local order would be a lie: drop it and say so.
        setOrderOverrides((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
        setNotice(t('notice.orderSaveFailed'))
      }
    },
    [foldersById, notes, rootSort, t, uid]
  )

  const handleMoveFolder = useCallback(
    async (folder: Folder, direction: -1 | 1) => {
      const parentId = folder.parentId ?? null
      const mode = resolveSort(parentId, foldersById, rootSort)
      if (mode !== 'manual') {
        setNotice(t('notice.orderNeedsManualFolder'))
        return
      }
      const siblings = sortFolders(folders.filter((f) => (f.parentId ?? null) === parentId), 'manual')
      const move = moveOrder(siblings.map((f) => ({ id: f.id, order: f.order })), folder.id, direction)
      if (!move) return
      const key = orderKey('folders', parentId)
      setOrderOverrides((prev) => ({ ...prev, [key]: move.ids }))
      try {
        await applyOrder('folders', move.updates)
      } catch {
        setOrderOverrides((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
        setNotice(t('notice.orderSaveFailed'))
      }
    },
    [folders, foldersById, rootSort, t]
  )

  /**
   * A row dropped on a folder row, or on the root strip (`null`). For a note it
   * is the same write as the Move dialog; for a folder it is how the folder is
   * re-parented, so the cycle and depth rules are checked here too — the row
   * refused the drag, but the tree can have changed under a long one.
   */
  const handleMoveEncryptedNote = useCallback(
    async (note: Note, target: Folder | null) => {
      if (target && !isEncryptedFolder(target)) {
        setNotice(t('notice.moveEncrypted'))
        return false
      }
      if (!encryptionKey || !note.encryptedKey) {
        setNotice(t('notice.moveEncrypted'))
        return false
      }
      try {
        let oldCk = noteKeys[note.id]
        if (!oldCk) {
          const sourceWrapper = note.folderId
            ? (folderKeys[note.folderId] ??
              (() => {
                const sf = rawFolders.find((f) => f.id === note.folderId)
                return sf?.encryptedKey ? openFolderKey(encryptionKey, sf.id, sf.encryptedKey) : null
              })())
            : encryptionKey
          if (!sourceWrapper) {
            setNotice(t('notice.moveEncrypted'))
            return false
          }
          oldCk = await openNoteKey(await sourceWrapper, note.id, note.encryptedKey)
        }
        let targetWrapper: CryptoKey
        if (target) {
          let tfk = folderKeys[target.id]
          if (!tfk) {
            const rawTarget = rawFolders.find((f) => f.id === target.id)
            if (!rawTarget?.encryptedKey) {
              setNotice(t('notice.moveFailed'))
              return false
            }
            tfk = await openFolderKey(encryptionKey, rawTarget.id, rawTarget.encryptedKey)
            setFolderKeys((prev) => ({ ...prev, [rawTarget.id]: tfk }))
          }
          targetWrapper = tfk
        } else {
          targetWrapper = encryptionKey
        }
        const rawTargetFolder = target ? (rawFolders.find((f) => f.id === target.id) ?? target) : null
        const result = await moveEncryptedNote({
          note,
          oldCk,
          target: rawTargetFolder,
          wrapperKey: targetWrapper,
        })
        registerNoteKey(note.id, result.noteEpoch, result.ck, result.encryptedKey)
        return true
      } catch {
        setNotice(t('notice.moveFailed'))
        return false
      }
    },
    [encryptionKey, folderKeys, noteKeys, rawFolders, registerNoteKey, t]
  )

  const handleDropItem = useCallback(
    async (source: TreeDragSource, targetFolderId: string | null) => {
      const target = targetFolderId ? (foldersById.get(targetFolderId) ?? null) : null
      if (targetFolderId && !target) return

      if (source.kind === 'note') {
        const note = notes.find((candidate) => candidate.id === source.id)
        if (!note || (note.folderId ?? null) === targetFolderId) return
        if (isEncryptedNote(note)) {
          const moved = await handleMoveEncryptedNote(note, target)
          if (moved) {
            if (targetFolderId) setExpanded((prev) => new Set(prev).add(targetFolderId))
            setTargetFolderId(targetFolderId)
          }
          return
        }
        // Opening the landing folder is the point: otherwise the note vanishes
        // into a row that looks exactly as it did before the drop.
        if (targetFolderId) setExpanded((prev) => new Set(prev).add(targetFolderId))
        try {
          await moveNoteTo(note, target)
          setTargetFolderId(targetFolderId)
        } catch {
          setNotice(t('notice.moveFailed'))
        }
        return
      }

      const folder = foldersById.get(source.id)
      if (!folder || (folder.parentId ?? null) === targetFolderId) return
      if (!canDropOnFolder(source, targetFolderId, folders)) {
        setNotice(t('notice.moveInvalid', { max: MAX_FOLDER_DEPTH }))
        return
      }
      if (targetFolderId) setExpanded((prev) => new Set(prev).add(targetFolderId))
      try {
        await moveFolder(folder.id, targetFolderId)
        setTargetFolderId(targetFolderId)
      } catch {
        setNotice(t('notice.moveFailed'))
      }
    },
    [folders, foldersById, handleMoveEncryptedNote, notes, t]
  )

  const handleRenameTag = useCallback(
    async (from: string, to: string) => {
      if (!uid) return
      const source = from.replace(/^#/, '')
      const target = to.replace(/^#/, '')
      const affected = notes.filter((note) =>
        note.tags.some((tag) => tag.toLowerCase() === source.toLowerCase())
      )
      // Tags live on the note, the text lives in its body: read the affected
      // bodies (only those) before rewriting them.
      const bodies = await fetchNoteBodies(affected.map((note) => note.id))
      const pattern = new RegExp(`#${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/.-])`, 'gi')
      const updates: { id: string; markdown: string; version: number }[] = []
      for (const note of affected) {
        const markdown = bodies.get(note.id) ?? note.markdown ?? ''
        let next = markdown.replace(pattern, `#${target}`)
        // frontmatter list / array entries
        next = next.replace(
          /^(tags?:\s*\[)([^\]]*)(\])$/gim,
          (_match, open: string, body: string, close: string) =>
            `${open}${body
              .split(',')
              .map((item) =>
                item.trim().toLowerCase() === source.toLowerCase() ? target : item.trim()
              )
              .join(', ')}${close}`
        )
        next = next.replace(
          /^([ \t]*-[ \t]*)([^\n#]+)$/gm,
          (match: string, prefix: string, value: string) =>
            value.trim().toLowerCase() === source.toLowerCase() ? `${prefix}${target}` : match
        )
        if (next === markdown) continue
        updates.push({ id: note.id, markdown: next, version: note.version + 1 })
      }
      // One write per affected note, in small parallel batches: sequential
      // awaits made renaming a common tag wait for every round trip.
      for (let i = 0; i < updates.length; i += 10) {
        await Promise.all(
          updates.slice(i, i + 10).map((update) =>
            saveNoteContent(update.id, {
              markdown: update.markdown,
              tags: extractTags(update.markdown),
              version: update.version,
            })
          )
        )
      }
      const changed = updates.length
      setSelectedTags((current) =>
        current.map((tag) => (tag === source.toLowerCase() ? target.toLowerCase() : tag))
      )
      setNotice(
        plural(changed, {
          one: t('note.renamedTag'),
          many: t('note.renamedTagMany'),
          other: t('note.renamedTagOther'),
        })
      )
      track('note_shared', uid, { kind: 'tag-rename' })
    },
    [notes, uid, t]
  )

  const toggleFolder = useCallback((id: string) => {
    // Opening a folder is how you say "I am working here": new items follow.
    setTargetFolderId(id)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /**
   * New notes open in their own tab, so they never replace a file you have open.
   *
   * The tab opens on the first frame with a reserved document id; the Firestore
   * write happens in the background and its result is injected straight into
   * `notesById`, so opening a note costs one round trip instead of two (or a
   * frozen UI while the dialog waits).
   */
  const handleNewNote = useCallback(
    async (folder?: Folder, paneId?: string, kind: NoteKind = 'note') => {
      const target = paneId && findPane(layout, paneId) ? paneId : focusedPaneId
      if (folder && isEncryptedFolder(folder)) {
        if (!encEnabled || !uid || !encryptionKey || !folder.encryptedKey) {
          setNotice(t('note.encryptedUnavailable'))
          return
        }
        try {
          const fk =
            folderKeys[folder.id] ??
            (await openFolderKey(encryptionKey, folder.id, folder.encryptedKey))
          const note = await addNote(folder, undefined, kind, fk)
          if (!note || !note.encryptedKey) throw new Error('no note')
          const ck = await openNoteKey(fk, note.id, note.encryptedKey)
          setFolderKeys((prev) => ({ ...prev, [folder.id]: fk }))
          setNoteKeys((prev) => ({ ...prev, [note.id]: ck }))
          setNoteCiphers((prev) => ({ ...prev, [note.id]: createNoteCipher(ck, note.id) }))
          setDecryptedNotesMeta((prev) => ({ ...prev, [note.id]: { title: '', tags: [] } }))
          setDecryptedBodies((prev) => ({
            ...prev,
            [note.id]: kind === 'canvas' ? EMPTY_CANVAS_JSON : '',
          }))
          setNotesById((prev) => ({ ...prev, [note.id]: note }))
          setExpanded((prev) => new Set(prev).add(folder.id))
          track('note_created', user?.uid, { folder: 'yes', kind, encrypted: 'yes' })
          setWorkspace((ws) => ({
            layout: openTab(ws.layout, target, note.id, newId('tab')),
            focusedPaneId: target,
          }))
          if (isMobile) setSidebarOpen(false)
        } catch {
          setNotice(t('notice.noteCreateFailed'))
        }
        return
      }

      const noteId = reserveNoteId()

      if (!noteId) {
        // Firebase unavailable: fall back to the blocking path.
        const note = await addNote(folder, undefined, kind)
        if (!note) return
        if (folder) setExpanded((prev) => new Set(prev).add(folder.id))
        track('note_created', user?.uid, { folder: folder ? 'yes' : 'root', kind })
        setWorkspace((ws) => ({
          layout: openTab(ws.layout, target, note.id, newId('tab')),
          focusedPaneId: target,
        }))
        if (isMobile) setSidebarOpen(false)
        return
      }

      const tabId = newId('tab')
      // Everything the first frame needs is local: the tab, a note with the
      // fields the write will produce, and an empty body. The Firestore write
      // and the body subscription happen behind the open page.
      if (uid) {
        const draft = newNoteDraft(uid, folder, noteId, kind)
        setNotesById((prev) => ({ ...prev, [noteId]: draft }))
        // Same body `createNote` writes: a new canvas is a valid empty canvas.
        setBodies((prev) => ({ ...prev, [noteId]: kind === 'canvas' ? EMPTY_CANVAS_JSON : '' }))
      }
      setPendingNotes((prev) => new Set(prev).add(noteId))
      setWorkspace((ws) => ({
        layout: openTab(ws.layout, target, noteId, tabId),
        focusedPaneId: target,
      }))
      if (folder) setExpanded((prev) => new Set(prev).add(folder.id))
      if (isMobile) setSidebarOpen(false)

      try {
        const note = await addNote(folder, noteId, kind)
        if (!note) throw new Error('no note')
        track('note_created', user?.uid, { folder: folder ? 'yes' : 'root', kind })
        // Show the editor now instead of waiting for another snapshot round trip.
        setNotesById((prev) => ({ ...prev, [noteId]: note }))
      } catch {
        setNotesById((prev) => {
          if (!(noteId in prev)) return prev
          const next = { ...prev }
          delete next[noteId]
          return next
        })
        setBodies((prev) => {
          if (!(noteId in prev)) return prev
          const next = { ...prev }
          delete next[noteId]
          return next
        })
        setWorkspace((ws) => {
          const next = closeTab(ws.layout, target, tabId)
          if (next === ws.layout) return ws
          const panes = listPanes(next)
          const focused = panes.some((pane) => pane.id === ws.focusedPaneId)
            ? ws.focusedPaneId
            : panes[0].id
          return { layout: next, focusedPaneId: focused }
        })
        setNotice(t('notice.noteCreateFailed'))
      } finally {
        setPendingNotes((prev) => {
          if (!prev.has(noteId)) return prev
          const next = new Set(prev)
          next.delete(noteId)
          return next
        })
      }
    },
    [addNote, encEnabled, encryptionKey, focusedPaneId, folderKeys, isMobile, layout, t, uid, user?.uid]
  )

  /** Obsidian's "New canvas": an empty JSON Canvas document in a new tab. */
  const handleNewCanvas = useCallback(
    (folder?: Folder) => {
      void handleNewNote(folder, undefined, 'canvas')
    },
    [handleNewNote]
  )

  /**
   * The visitor's first frame: a page waiting for the first keystroke, plus the
   * "Welcome to FireMD" note that carries what the marketing site used to say.
   *
   * A note taker first. The empty note is the one in front, with the caret in its
   * title; the welcome note sits beside it in the tab strip and in the sidebar, so
   * a visitor who wants the tour opens it and a visitor who wants to write never
   * sees it. Both are real notes in the local store: they can type, keep them,
   * delete the welcome one, and the whole workspace travels to the account on
   * sign-in. Seeded once per browser, so a returning visitor gets their own notes
   * back.
   *
   * Order matters twice over. The welcome note is opened *first* so the empty note
   * lands on top of it — `openTab` activates whatever it opens. And the welcome
   * note is optional: its own failure is caught, so a broken seed still leaves the
   * visitor with a page to write on instead of an empty shell.
   */
  const guestSeeded = useRef(false)
  useEffect(() => {
    if (!guest || guestSeeded.current) return
    guestSeeded.current = true
    // Two separate questions, because the two seeds have different rules.
    //
    // The tour is one note with a fixed id and its own "already seeded" marker,
    // so "is it here?" is answered by the store, not by counting notes: a
    // visitor who deleted the tour and kept one note must not get it back on
    // every reload. The empty page follows the opposite rule — it is only
    // created when there is nothing to write on, so a returning visitor's
    // workspace does not grow a fresh "Untitled" on each visit.
    const needsEmptyNote = localStoreSummary().notes === 0
    void (async () => {
      try {
        const welcome = seedLocalNote(
          LOCAL_UID,
          WELCOME_NOTE_ID,
          t('guest.welcomeTitle'),
          t('guest.welcomeBody')
        )
        if (welcome) {
          setWorkspace((ws) => ({
            layout: openTab(ws.layout, ws.focusedPaneId, welcome.id, newId('tab')),
            focusedPaneId: ws.focusedPaneId,
          }))
        }
      } catch {
        // The tour is optional; the page to write on is not.
      }
      if (!needsEmptyNote) return
      // The empty note goes through the app's own "new note" path: it opens on
      // top with the caret in its title, exactly like pressing + does.
      try {
        await handleNewNote()
      } catch {
        // A failed seed leaves the empty workspace; the visitor can create a note.
      }
    })()
  }, [guest, handleNewNote, t])

  /**
   * Creates a folder on the first frame, under the parent it belongs to.
   *
   * No dialog: the row appears with an empty name and an input already focused,
   * so the button press *is* the first keystroke. The id is reserved on the
   * client and the row is shown immediately; the write and its snapshot used to
   * be two round trips with nothing on screen. If the write fails, the row
   * disappears and the user is told.
   */
  const handleNewFolder = useCallback(
    async (parentId: string | null = null) => {
      // The name is typed in the panel: a collapsed panel has to come back first.
      if (!isMobile && collapsed) {
        setCollapsed(false)
        try {
          localStorage.setItem(SIDEBAR_KEY, 'expanded')
        } catch {
          /* ignore */
        }
      }
      const inherited = parentId ? resolveSort(parentId, foldersById, rootSort) : rootSort
      const siblings = folders.filter((f) => (f.parentId ?? null) === parentId)
      const options = { sort: inherited, order: nextOrder(siblings) }
      const id = reserveFolderId()
      const optimistic = id && uid ? optimisticFolder(uid, id, '', parentId, options) : null
      if (optimistic) {
        addOptimisticFolder(optimistic)
        setNewFolderId(optimistic.id)
        setTargetFolderId(optimistic.id)
      }
      if (parentId) setExpanded((prev) => new Set(prev).add(parentId))

      let folder: Folder | null = null
      try {
        folder = await addFolder('', parentId, options, id ?? undefined)
      } catch {
        folder = null
      }
      if (!folder) {
        if (optimistic) {
          const failedId = optimistic.id
          dropOptimisticFolder(failedId)
          setNewFolderId((current) => (current === failedId ? null : current))
        }
        setNotice(t('notice.folderCreateFailed'))
        return null
      }
      // Without a reserved id the row only exists now.
      if (!optimistic) {
        setNewFolderId(folder.id)
        setTargetFolderId(folder.id)
      }
      setExpanded((prev) => new Set(prev).add(folder.id))
      return folder
    },
    [
      addFolder,
      addOptimisticFolder,
      collapsed,
      dropOptimisticFolder,
      folders,
      foldersById,
      isMobile,
      reserveFolderId,
      rootSort,
      t,
      uid,
    ]
  )

  const handleNewEncryptedFolder = useCallback(
    async (parentId: string | null = null) => {
      if (!encEnabled || !uid || !encryptionKey) {
        setNotice(t('note.encryptedUnavailable'))
        return null
      }
      if (!isMobile && collapsed) {
        setCollapsed(false)
        try {
          localStorage.setItem(SIDEBAR_KEY, 'expanded')
        } catch {
          /* ignore */
        }
      }
      const inherited = parentId ? resolveSort(parentId, foldersById, rootSort) : rootSort
      const siblings = folders.filter((f) => (f.parentId ?? null) === parentId)
      const options = { sort: inherited, order: nextOrder(siblings) }
      const id = reserveFolderId()
      try {
        const folder = await createEncryptedFolder(
          uid,
          '',
          encryptionKey,
          parentId,
          [],
          options,
          id ?? undefined
        )
        const fk = await openFolderKey(encryptionKey, folder.id, folder.encryptedKey!)
        setFolderKeys((prev) => ({ ...prev, [folder.id]: fk }))
        setDecryptedFolderNames((prev) => ({ ...prev, [folder.id]: folder.name }))
        setNewFolderId(folder.id)
        setTargetFolderId(folder.id)
        if (parentId) setExpanded((prev) => new Set(prev).add(parentId))
        setExpanded((prev) => new Set(prev).add(folder.id))
        return folder
      } catch {
        setNotice(t('notice.folderCreateFailed'))
        return null
      }
    },
    [collapsed, encEnabled, encryptionKey, folders, foldersById, isMobile, reserveFolderId, rootSort, t, uid]
  )

  const handleRenameFolder = useCallback(
    async (folderId: string, name: string) => {
      const folder = rawFolders.find((candidate) => candidate.id === folderId)
      if (folder && isEncryptedFolder(folder)) {
        if (!encryptionKey || !folder.encryptedKey) return
        const fk =
          folderKeys[folderId] ??
          (await openFolderKey(encryptionKey, folderId, folder.encryptedKey))
        setFolderKeys((prev) => ({ ...prev, [folderId]: fk }))
        await renameEncryptedFolder(folder, name, fk)
        setDecryptedFolderNames((prev) => ({ ...prev, [folderId]: name.trim() || t('app.folderName') }))
        return
      }
      await renameFolder(folderId, name)
    },
    [encryptionKey, folderKeys, rawFolders, t]
  )

  /** The new folder's row closed: keep the typed name, or the placeholder. */
  const commitNewFolderName = useCallback(
    (folderId: string, name: string) => {
      setNewFolderId((current) => (current === folderId ? null : current))
      const clean = name.trim()
      if (!clean) return
      // Shown right away: the rename is a round trip and the row would otherwise
      // fall back to the placeholder name it was created with.
      setTypedFolderNames((prev) => ({ ...prev, [folderId]: clean }))
      void handleRenameFolder(folderId, clean)
    },
    [handleRenameFolder]
  )

  const cancelNewFolderName = useCallback((folderId: string) => {
    setNewFolderId((current) => (current === folderId ? null : current))
  }, [])

  /**
   * A typed name stops counting the moment the document agrees with it, so the
   * row follows the folder again (an agent renaming it, another device).
   */
  const folderNameOverrides = useMemo(() => {
    const next: Record<string, string> = {}
    for (const [id, name] of Object.entries(typedFolderNames)) {
      const folder = folders.find((candidate) => candidate.id === id)
      if (!folder || folder.name !== name) next[id] = name
    }
    return next
  }, [folders, typedFolderNames])

  const handleDeleteNote = useCallback(
    async (note: Note) => {
      // Every tab showing it goes away immediately (it can be open in both
      // panes); soft-delete moves it to Trash for 30 days.
      setWorkspace((ws) => {
        const layout = closeNote(ws.layout, note.id)
        return layout === ws.layout ? ws : { ...ws, layout }
      })
      try {
        await moveNoteToTrash(note.id)
      } catch {
        // The dialog is still open and waiting: it shows why.
        throw new Error(t('notice.noteDeleteFailed'))
      }
    },
    [moveNoteToTrash, t]
  )

  const handleEmptyTrash = useCallback(async () => {
    for (const note of trashedNotes) {
      await removeNote(note.id)
    }
  }, [trashedNotes, removeNote])

  const handleOpenWikilink = useCallback(
    async (rawTarget: string) => {
      const { target } = parseWikilinkTarget(rawTarget)
      if (!target) return
      const existing = resolveWikilink(target, notes)
      if (existing) {
        openNote(existing.id)
        return
      }
      // Missing target: create a note with that title and open it in the active pane.
      const id = reserveNoteId()
      if (!id) return
      const draft = newNoteDraft(viewer.uid, targetFolder ?? undefined, id, 'note')
      draft.title = target
      setPendingNotes((prev) => new Set(prev).add(id))
      setNotesById((prev) => ({ ...prev, [id]: draft }))
      openNote(id)
      try {
        let created: Note | null = null
        try {
          created = await addNote(targetFolder ?? undefined, id, 'note')
        } catch {
          created = null
        }
        if (!created) {
          // Nothing was written: take the draft and its tab back out, as handleNewNote does.
          setWorkspace((ws) => {
            const layout = closeNote(ws.layout, id)
            return layout === ws.layout ? ws : { ...ws, layout }
          })
          setNotesById((prev) => {
            if (!(id in prev)) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
          setNotice(t('notice.noteCreateFailed'))
        } else {
          try {
            await saveNoteContent(created.id, { title: target, version: created.version + 1 })
          } catch {
            // The note exists; only its title failed to save.
            setNotice(t('notice.noteCreateFailed'))
          }
        }
      } finally {
        setPendingNotes((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
    },
    [notes, openNote, viewer.uid, targetFolder, addNote, t]
  )

  const handleDeleteFolder = useCallback(
    async (folder: Folder) => {
      // The delete is a chain of writes (notes out, children up, the document
      // last): any of them can be refused, and a silent `await` used to leave the
      // row on screen with nothing but a console error to explain it.
      try {
        await removeFolder(folder.id, { umk: encryptionKey })
      } catch (error) {
        // A folder delete is a chain of writes (notes out, children up, the
        // document last): the dialog stays open on the first refusal and says
        // which one it was, instead of closing over a folder that never left.
        throw new Error(
          error instanceof Error && error.message
            ? error.message
            : t('notice.folderDeleteFailed')
        )
      }
    },
    [encryptionKey, removeFolder, t]
  )

  const handleSignOut = useCallback(async () => {
    setEncryptionKey(null)
    await doSignOut()
    // Another account's notes must not come back as tabs.
    const paneId = newId('pane')
    setWorkspace({ layout: singlePane(paneId), focusedPaneId: paneId })
  }, [doSignOut])

  const toggleSidebar = useCallback(() => {
    if (isMobile) {
      setSidebarOpen((v) => !v)
      return
    }
    setCollapsed((v) => {
      const next = !v
      try {
        localStorage.setItem(SIDEBAR_KEY, next ? 'collapsed' : 'expanded')
      } catch {
        /* ignore */
      }
      return next
    })
  }, [isMobile])

  const shareFolderTarget =
    dialog.kind === 'share-folder' ? folders.find((f) => f.id === dialog.folderId) : undefined
  const convertFolderTarget =
    dialog.kind === 'convert-folder'
      ? folders.find((f) => f.id === dialog.folderId)
      : undefined
  const shareNote = dialog.kind === 'share-note' ? noteFor(dialog.noteId) : null
  const shareNoteFolder = shareNote ? sharedFolderOf(shareNote, folders) : null
  useEffect(() => {
    if (
      dialog.kind !== 'share-note' ||
      !shareNote ||
      !isEncryptedNote(shareNote) ||
      !shareNote.encryptedKey ||
      !shareNote.folderId
    ) {
      setShareNoteKey((prev) => {
        prev?.fill(0)
        return null
      })
      return
    }
    const fk = folderKeys[shareNote.folderId]
    if (!fk) return
    let active = true
    void openRawNoteKey(fk, shareNote.id, shareNote.encryptedKey)
      .then((bytes) => {
        if (!active) {
          bytes.fill(0)
          return
        }
        setShareNoteKey((prev) => {
          prev?.fill(0)
          return bytes
        })
      })
      .catch(() => {
        if (active) setShareNoteKey(null)
      })
    // The bytes stay in state until the next key replaces them: zeroing them here
    // would hand the open dialog an all-zero key while the new one is derived.
    return () => {
      active = false
    }
  }, [dialog.kind, folderKeys, shareNote])
  const moveNote = dialog.kind === 'move' ? noteFor(dialog.noteId) : null
  const deleteNote = dialog.kind === 'delete-note' ? noteFor(dialog.noteId) : null
  const deleteFolder =
    dialog.kind === 'delete-folder'
      ? folders.find((folder) => folder.id === dialog.folderId) ?? null
      : null

  /**
   * A file's actions belong to the file, so they open from its row in the tree
   * (the ⋯ beside it, or a right click) instead of a bar button that only ever
   * acted on whichever tab happened to be focused.
   */
  const noteMenuItems: MenuItem[] = noteMenu
    ? (() => {
        const note = noteMenu.note
        const owner = note.ownerId === viewer.uid
        const inherited = sharedFolderOf(note, folders)
        // Sharing needs a cloud account: a visitor's note lives in this browser.
        const canManageShare = owner && note.aclSource === 'own' && !guest
        const items: MenuItem[] = []
        if (canManageShare || inherited) {
          items.push({
            label: inherited ? t('menu.note.permissions') : t('menu.note.share'),
            icon: <Link2 size={14} />,
            onSelect: () =>
              setDialog(
                inherited
                  ? { kind: 'share-folder', folderId: inherited.id }
                  : { kind: 'share-note', noteId: note.id }
              ),
          })
        }
        const manual = resolveSort(note.folderId ?? null, foldersById, rootSort) === 'manual'
        if (manual || owner) {
          const organise: MenuItem[] = []
          if (manual) {
            organise.push(
              {
                label: t('menu.note.moveUp'),
                icon: <ArrowUp size={14} />,
                onSelect: () => void handleMoveNote(note, -1),
              },
              {
                label: t('menu.note.moveDown'),
                icon: <ArrowDown size={14} />,
                onSelect: () => void handleMoveNote(note, 1),
              }
            )
          }
          if (owner) {
            organise.push({
              label: t('menu.note.move'),
              icon: <Move size={14} />,
              onSelect: () => setDialog({ kind: 'move', noteId: note.id }),
            })
          }
          // A divider is the whole grouping: no header words to read.
          organise[0].separatorBefore = items.length > 0
          items.push(...organise)
        }
        items.push({
          label: t('menu.note.export'),
          icon: <FileDown size={14} />,
          separatorBefore: items.length > 0,
          onSelect: () => void handleExportNote(note),
        })
        if (owner) {
          items.push({
            label: t('menu.note.delete'),
            icon: <Trash2 size={14} />,
            danger: true,
            separatorBefore: true,
            onSelect: () => setDialog({ kind: 'delete-note', noteId: note.id }),
          })
        }
        return items
      })()
    : []

  const folderMenuItems: MenuItem[] = folderMenu
    ? (() => {
        const folder = folderMenu.folder
        const currentSort = folder.sort ?? resolveSort(folder.parentId ?? null, foldersById, rootSort)
        const items: MenuItem[] = [
          {
            label: t('menu.folder.newNote'),
            icon: <FilePlus size={14} />,
            onSelect: () => {
              setTargetFolderId(folder.id)
              void handleNewNote(folder)
            },
          },
          {
            label: t('menu.folder.newFolder'),
            icon: <FolderPlus size={14} />,
            onSelect: () => void handleNewFolder(folder.id),
          },
          ...(encEnabled && !guest && encryptionKey
            ? [
                {
                  label: t('menu.folder.newEncryptedFolder'),
                  icon: <FolderLock size={14} />,
                  onSelect: () => void handleNewEncryptedFolder(folder.id),
                },
              ]
            : []),
          {
            label: t('menu.folder.rename'),
            icon: <Pencil size={14} />,
            separatorBefore: true,
            onSelect: () => setDialog({ kind: 'rename-folder', folderId: folder.id }),
          },
          {
            label: t('menu.folder.tags'),
            icon: <Hash size={14} />,
            onSelect: () => setDialog({ kind: 'folder-tags', folderId: folder.id }),
          },
          {
            label: t('menu.folder.sort'),
            icon: <ArrowDownWideNarrow size={14} />,
            onSelect: () => setDialog({ kind: 'sort', folderId: folder.id }),
          },
        ]
        if (currentSort === 'manual') {
          items.push(
            {
              label: t('menu.folder.moveUp'),
              icon: <ArrowUp size={14} />,
              onSelect: () => void handleMoveFolder(folder, -1),
            },
            {
              label: t('menu.folder.moveDown'),
              icon: <ArrowDown size={14} />,
              onSelect: () => void handleMoveFolder(folder, 1),
            }
          )
        }
        // Deleting is the owner's call in both worlds: a visitor owns the
        // folders of this browser (LOCAL_UID), so the row can go. Sharing needs
        // a cloud account, so a visitor is not offered it at all.
        if (isAclOwner(folder, viewer.uid)) {
          if (!guest && !isEncryptedFolder(folder)) {
            items.push({
              label: t('menu.folder.share'),
              icon: <Link2 size={14} />,
              separatorBefore: true,
              onSelect: () => setDialog({ kind: 'share-folder', folderId: folder.id }),
            })
          }
          if (encEnabled && !guest && encryptionKey) {
            if (!isEncryptedFolder(folder)) {
              const isPrivate = folder.memberIds.length <= 1 && folder.access === 'restricted'
              if (isPrivate) {
                items.push({
                  label: t('menu.folder.encrypt'),
                  icon: <FolderLock size={14} />,
                  onSelect: () =>
                    setDialog({ kind: 'convert-folder', folderId: folder.id, direction: 'encrypt' }),
                })
              }
            } else {
              if (!folder.encryptedAt) {
                items.push({
                  label: t('menu.folder.resumeEncrypt'),
                  icon: <FolderLock size={14} />,
                  onSelect: () =>
                    setDialog({ kind: 'convert-folder', folderId: folder.id, direction: 'encrypt' }),
                })
              }
              items.push({
                label: t('menu.folder.decrypt'),
                icon: <FolderOpen size={14} />,
                onSelect: () =>
                  setDialog({ kind: 'convert-folder', folderId: folder.id, direction: 'decrypt' }),
              })
            }
          }
          items.push({
            label: t('menu.folder.delete'),
            icon: <Trash2 size={14} />,
            danger: true,
            separatorBefore: true,
            onSelect: () => setDialog({ kind: 'delete-folder', folderId: folder.id }),
          })
        }
        return items
      })()
    : []

  const userName = user?.displayName || user?.email?.split('@')[0] || ''

  const tagTree = useMemo(() => buildTagTree(notes), [notes])
  /**
   * The text this session already holds for a note: the open body, or the
   * legacy inline copy. A note's body is its own document and only the panes
   * subscribe to it, so a note that was never opened has a title to match and
   * no body to search. That is the honest limit of a search with no index —
   * reading every body to fill a search box would be one read per note.
   */
  const loadedBody = useCallback(
    (note: Note) => bodies[note.id] ?? note.markdown ?? '',
    [bodies]
  )

  /**
   * What the phone's search reads: a title and a body per note, and nothing
   * else. The bar does not need tabs, roles, versions or timestamps, and a
   * projection this small is what keeps typing in the editor from handing the
   * bar a new object graph on every keystroke.
   */
  const searchableNotes = useMemo(
    () =>
      notes.map((note) => ({
        id: note.id,
        title: note.title,
        markdown: loadedBody(note),
      })),
    [notes, loadedBody]
  )

  /**
   * What the quick switcher reads: the same body, plus the two facts that let a
   * reader jump to a note without knowing its name — where it lives and which
   * tags it carries.
   */
  const quickItems = useMemo(
    () =>
      notes.map((note) => ({
        id: note.id,
        title: note.title,
        kind: note.kind,
        path: folderPath(note.folderId, foldersById),
        tags: note.tags,
        body: loadedBody(note),
      })),
    [notes, foldersById, loadedBody]
  )
  const visibleNotes = selectedTags.length
    ? notes.filter((note) => matchesTagFilter(note.tags, selectedTags))
    : notes
  /** Inactive tabs take their label from the workspace list: no subscription each. */
  const titles = useMemo(() => {
    // The workspace list is the live source; a note created in this session is
    // not in it yet, and its tab must still have a name on the first frame.
    const map = new Map(notes.map((note) => [note.id, note.title]))
    for (const [id, note] of Object.entries(notesById)) {
      if (!map.has(id)) map.set(id, note.title)
    }
    return map
  }, [notes, notesById])

  /**
   * The storage wall names the heaviest notes, so the message points at
   * something countable instead of asking the person to guess. The panel shows
   * the top three; `QuotaBand` keeps naming the single heaviest one. Nothing is
   * ever deleted from this list — the wall offers the export (§4 invariant 2).
   */
  const heaviestNotes = useMemo(
    () =>
      [...notes]
        .filter((note) => (note.markdownBytes ?? 0) > 0)
        .sort((a, b) => (b.markdownBytes ?? 0) - (a.markdownBytes ?? 0))
        .slice(0, 3)
        .map((note) => ({ id: note.id, title: note.title, bytes: note.markdownBytes ?? 0 })),
    [notes]
  )

  /** Weighed only when that wall is the one on screen: the list is every note in the vault. */
  const heaviest = useMemo(
    () => (status.quotaState === 'storage-over' ? (heaviestNotes[0] ?? null) : null),
    [status.quotaState, heaviestNotes]
  )

  /**
   * Rename from the tab strip. The title is one field on the note document, so a
   * rename from a tab and a rename from the pane land in the same place; the row
   * reads the live list, and the strip follows it without local state.
   */
  const renameNote = useCallback(
    (noteId: string, title: string) => {
      const note = notesByIdFromList.get(noteId) ?? notesById[noteId]
      const next = title.trim()
      if (!note || !next || next === note.title) return
      // A note still being created has no document to write to yet.
      if (pendingNotes.has(noteId)) return
      if (!noteCanEdit(note, folders, user?.uid)) {
        setNotice(t('notice.noteRenameForbidden'))
        return
      }
      if (isEncryptedNote(note)) {
        const ck = noteKeys[noteId]
        if (!ck) {
          setNotice(t('note.encryptedUnavailable'))
          return
        }
        const currentMeta = decryptedNotesMeta[noteId] ?? { title: note.title, tags: note.tags }
        void saveEncryptedNoteContent(noteId, ck, { title: next, currentMeta })
          .then(() =>
            setDecryptedNotesMeta((prev) => ({
              ...prev,
              [noteId]: { ...currentMeta, title: next },
            }))
          )
          .catch(() => setNotice(t('notice.noteRenameFailed')))
        return
      }
      void saveNoteContent(noteId, { title: next }).catch(() =>
        setNotice(t('notice.noteRenameFailed'))
      )
    },
    [decryptedNotesMeta, folders, noteKeys, notesById, notesByIdFromList, pendingNotes, t, user?.uid]
  )

  /**
   * The pane's whole action set: split right, split down, close. Three buttons
   * and no menu — a new note already has its `+`, so nothing is duplicated here.
   * A phone shows one pane at a time, so it gets no split buttons at all.
   */
  const splitActions = (paneId: string) => ({
    onSplitRight: isMobile ? undefined : () => splitPaneAt(paneId, 'row'),
    onSplitDown: isMobile ? undefined : () => splitPaneAt(paneId, 'column'),
    splitLimitLabel: splitAllowed ? undefined : t('notice.splitLimit', { max: MAX_PANES }),
  })

  /**
   * With a single pane there is no reason for a second bar: its tabs move into
   * the top bar (see `panes`/`inlinePane` above).
   */
  /**
   * A phone shows one document at a time, so it has no strip: the open
   * documents are managed from the floating bar at the bottom of the window
   * (see `mobileBar` below). Desktop keeps the strip in the top bar.
   */
  const inlineTabs = inlinePane && !isMobile ? (
    <TabStrip
      compact
      paneId={inlinePane.id}
      tabs={inlinePane.tabs.map((tab) => ({ id: tab.id, title: titles.get(tab.noteId) ?? '' }))}
      activeTabId={inlinePane.activeTabId}
      onDropTab={isMobile ? undefined : (source, index) => dropTabAt(source, inlinePane.id, index)}
      onActivate={(tabId) => activateTab(inlinePane.id, tabId)}
      onClose={(tabId) => closePaneTab(inlinePane.id, tabId)}
      onNewNote={() => void handleNewNote(targetFolder ?? undefined, inlinePane.id)}
      onRename={(tabId, title) => {
        const tab = inlinePane.tabs.find((candidate) => candidate.id === tabId)
        if (tab) renameNote(tab.noteId, title)
      }}
      {...splitActions(inlinePane.id)}
    />
  ) : undefined

  /**
   * The phone's document bar: previous/next, search, new, the open count and
   * the active note's menu. Search reads the notes the workspace already holds,
   * which is all of them — there is no server-side index to promise more.
   *
   * It goes away while the drawer is open: the drawer is an overlay at a higher
   * layer, and a floating bar poking out from under it reads as a broken screen
   * (the sheet in particular spans the full width and cannot hide behind a
   * 240px panel).
   */
  const mobileBar = isMobile && inlinePane && !sidebarOpen ? (
    <MobileBar
      tabs={inlinePane.tabs.map((tab) => ({
        id: tab.id,
        noteId: tab.noteId,
        title: titles.get(tab.noteId) ?? '',
      }))}
      activeTabId={inlinePane.activeTabId}
      notes={searchableNotes}
      onActivate={(tabId) => activateTab(inlinePane.id, tabId)}
      onClose={(tabId) => closePaneTab(inlinePane.id, tabId)}
      onOpenNote={(noteId) => openNote(noteId)}
      onNewNote={() => void handleNewNote(targetFolder ?? undefined, inlinePane.id)}
      onMenu={(pos) => {
        const current = activeTab(inlinePane)
        const target = current ? noteFor(current.noteId) : null
        if (target) setNoteMenu({ note: target, ...pos })
      }}
    />
  ) : null

  // No tabs to host, no filter, nobody else editing: the panes start at the
  // top of the window (see `paneBarNeeded`).
  const barNeeded = paneBarNeeded({
    hasTabs: Boolean(inlineTabs),
    isMobile,
    selectedTags: selectedTags.length,
    presence: presence.length,
  })

  /** The stranger's one line of context: a visitor who has not dismissed it. */
  const showFirstVisit = shouldShowFirstVisit({ guest, dismissed: firstVisitDismissedState })

  /** The gear opens this one panel, at the section it was asked for. */
  const openSettings = useCallback(
    (tab: string) => {
      setDialog({ kind: 'settings', tab })
      // A phone shows the panel as a full page: the drawer behind it is done.
      if (isMobile) setSidebarOpen(false)
    },
    [isMobile]
  )

  /**
   * The MoR returns the buyer with `?topup=ok`. The balance exists by then, so
   * the writes a wall parked go out at once instead of waiting for the next
   * keystroke (`docs/prepaid-usage-model.md` §4). The parameter is consumed: a
   * reload must not replay the sentence, and an effect that runs twice is fine.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('topup') !== 'ok') return
    params.delete('topup')
    const rest = params.toString()
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
    )
    retryAllSessions()
    void syncCollabMode()
    setNotice(t('notice.topUpDone'))
  }, [t, syncCollabMode])

  /**
   * El MoR de la suscripción devuelve al comprador con `?sub=ok` (D15). El claim
   * que lee el proxy llega con el ID token, que Firebase rota cada hora: se
   * fuerza uno nuevo para que el plan valga desde la primera tecla y no dentro
   * de una hora. El parámetro se consume: recargar no repite el aviso.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('sub') !== 'ok') return
    params.delete('sub')
    const rest = params.toString()
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`
    )
    void auth?.currentUser?.getIdToken(true).then(() => syncCollabMode()).catch(() => undefined)
    retryAllSessions()
    setNotice(t('notice.subscribed'))
  }, [t, syncCollabMode])

  /**
   * The proxy reads `email_verified` from the ID token, which Firebase rotates
   * hourly: without a fresh one, someone who just verified would keep hitting
   * the same wall. The retry has to wait for it.
   */
  const checkEmailVerified = useCallback(async () => {
    await auth?.currentUser?.getIdToken(true).catch(() => undefined)
    retryAllSessions()
  }, [])

  /**
   * A top-up made on another device lands in `credits`, which is only watched
   * while the usage panel is open. When the balance goes up, a wall here is
   * gone: retry the queue instead of waiting for the daily renewal.
   */
  const lastBalance = useRef<number | null>(null)
  useEffect(() => {
    if (!credits) return
    const before = lastBalance.current
    lastBalance.current = credits.balanceUsd
    if (before === null || credits.balanceUsd <= before) return
    if (status.quotaState) retryAllSessions()
  }, [credits, status.quotaState])

  /**
   * Everything the gear opens, as one panel: the account first, then the
   * preferences that used to be separate dialogs. A visitor gets order and
   * appearance — those work on the local store — while usage and agents are not
   * there and the vault section offers the sign-in that import and export need.
   */
  // Built only while the panel is open: the usage section reads live
  // diagnostics, which are not worth collecting for a closed dialog.
  const settingsTabs: SettingsTab[] = dialog.kind === 'settings' ? [
    {
      id: 'account',
      label: t('settings.tabs.account'),
      icon: <User size={16} />,
      hint: guest ? t('account.guestSubtitle') : viewer.email ?? undefined,
      content: (
        <div className="settings-section">
          <div className="settings-account">
            {viewer.photoURL ? (
              <img
                className="avatar avatar--lg"
                src={viewer.photoURL}
                alt=""
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="avatar avatar--lg" aria-hidden="true">
                <User size={16} />
              </span>
            )}
            <span className="settings-account-text">
              {guest ? (
                // Nobody to veil: a visitor is not a person this panel names.
                <>
                  <span className="settings-account-name">{t('account.guest')}</span>
                  <span className="settings-account-sub">{t('account.guestSubtitle')}</span>
                </>
              ) : (
                // The panel is open while screens get shared, so the two lines
                // that name a person arrive blurred and are read on a click.
                <>
                  <PrivateText
                    className="settings-account-name"
                    field="name"
                    value={userName || t('account.label')}
                  />
                  <PrivateText
                    className="settings-account-sub"
                    field="email"
                    value={viewer.email ?? ''}
                  />
                </>
              )}
            </span>
          </div>
          <p className="hint">
            {guest ? t('settings.account.guest') : t('settings.account.signedIn')}
          </p>
          {/* The section used to be three lines of text inside a 603px panel.
              The height is fixed on purpose (tabs must not resize the dialog),
              so the first screen earns it: the facts a person opens this tab
              to check. Values only; the panel that explains them is Usage. */}
          <dl className="settings-facts">
            <div>
              <dt>{t('settings.account.facts.notes')}</dt>
              <dd>{notes.length}</dd>
            </div>
            <div>
              <dt>{t('settings.account.facts.folders')}</dt>
              <dd>{folders.length}</dd>
            </div>
            <div>
              <dt>{t('settings.tabs.usage')}</dt>
              <dd>
                {guest
                  ? t('settings.account.facts.guest')
                  : isAdmin
                    ? t('settings.account.facts.admin')
                    : subscriptionActiveAt(subscription)
                      ? t('settings.account.facts.plan')
                      : t('settings.account.facts.free')}
              </dd>
            </div>
          </dl>
          {guest ? (
            <button
              className="btn"
              onClick={() => {
                setDialog({ kind: 'none' })
                void doGoogleSignIn()
              }}
            >
              <LogIn size={14} /> {t('settings.account.signIn')}
            </button>
          ) : (
            <button className="btn ghost" onClick={() => void handleSignOut()}>
              <LogOut size={14} /> {t('settings.account.signOut')}
            </button>
          )}
          {!guest && user && (
            <div className="settings-encryption" data-encryption={encryptionKey ? 'unlocked' : 'locked'}>
              <EncryptionPanel
                uid={user.uid}
                onUnlocked={(key) => setEncryptionKey(key)}
                onLocked={() => setEncryptionKey(null)}
              />
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'appearance',
      label: t('settings.tabs.appearance'),
      icon: <Palette size={16} />,
      hint: t('settings.hints.appearance'),
      content: <ThemePanel />,
    },
    {
      id: 'language',
      label: t('settings.tabs.language'),
      icon: <Languages size={16} />,
      hint: t('settings.hints.language'),
      content: (
        <div className="settings-section">
          <LanguagePanel />
        </div>
      ),
    },
    {
      id: 'order',
      label: t('settings.tabs.order'),
      icon: <ArrowDownWideNarrow size={16} />,
      hint: t('settings.hints.order'),
      content: (
        <div className="settings-section">
          <SortPanel
            current={rootSort}
            onChoose={(mode) => void handleChooseSort(mode, null)}
            hint={t('settings.order.hint')}
          />
        </div>
      ),
    },
    ...(guest
      ? []
      : [
          {
            id: 'usage',
            label: t('settings.tabs.usage'),
            icon: <Activity size={16} />,
            hint: t('settings.hints.usage'),
            content: (
              <UsagePanel
                usage={usage}
                credits={credits}
                serverAllowance={serverAllowance}
                subscription={subscription}
                isAdmin={isAdmin}
                notes={notes.length}
                folders={folders.length}
                heaviestNotes={heaviestNotes}
                onExportNotes={() => void handleExportAll()}
                diagnostics={{
                  usedHeap: memory?.usedHeap ?? null,
                  heapLimit: memory?.heapLimit ?? null,
                  domNodes: memory?.domNodes ?? 0,
                  openNoteSessions: memory?.openNoteSessions ?? 0,
                  pendingBodies: pendingBodies(notes),
                  storage,
                }}
                onRefreshDiagnostics={refreshDiagnostics}
                onMigrateBodies={() => void handleMigrateBodies()}
                onManageSubscription={
                  proxyEnabled
                    ? async () => {
                        const session = await startPortal()
                        location.assign(session.url)
                      }
                    : undefined
                }
                onRequestTopUp={async (amountUsd) => {
                  // Con el proxy, cargar saldo es una sesión de checkout del MoR: el
                  // saldo se acredita cuando el webhook firmado confirma el pago.
                  if (proxyEnabled) {
                    const session = await startCheckout(amountUsd)
                    location.assign(session.url)
                    return
                  }
                  if (user) await requestTopUp(user.uid, amountUsd)
                }}
              />
            ),
          },
          {
            id: 'agents',
            label: t('settings.tabs.agents'),
            icon: <Bot size={16} />,
            hint: t('settings.hints.agents'),
            content: (
              <AgentsPanel
                uid={viewer.uid}
                agents={agents}
                error={agentsError}
                folders={folders}
                onRename={renameAgent}
                onLink={async (agentUid, folder, role) => {
                  await updateFolderSharing(folder, { addMember: { uid: agentUid, role } })
                  track('agent_linked', viewer.uid, { role })
                }}
              />
            ),
          },
        ]),
    {
      id: 'vault',
      label: t('settings.tabs.vault'),
      icon: <HardDrive size={16} />,
      hint: t('settings.hints.vault'),
      content: (
        <div className="settings-section">
          <p className="hint">{t('settings.vault.hint')}</p>
          {guest ? (
            // The vault lives on the server: without a session there is nothing
            // to export and nowhere to import to, so the section explains the
            // free account instead of offering two dead buttons.
            <>
              <p className="hint">{t('gate.body')}</p>
              <p className="hint">
                {t('gate.freeQuota', {
                  storage: formatBytes(FREE_TIER.storageBytes),
                  human: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
                  agent: FREE_TIER.agentOpsPerDay.toLocaleString(localeTag()),
                })}
              </p>
              <button
                className="btn"
                onClick={() => {
                  setDialog({ kind: 'none' })
                  void doGoogleSignIn()
                }}
              >
                <LogIn size={14} /> {t('auth.signIn')}
              </button>
            </>
          ) : importProgress ? (
            // The import runs inside the popup that started it: the buttons go
            // away with it, so a second run cannot be started over the first.
            <ImportProgress done={importProgress.done} total={importProgress.total} variant="inline" />
          ) : (
            <>
              <button className="btn" onClick={() => void handleExportAll()}>
                <Download size={14} /> {t('settings.vault.export')}
              </button>
              <button className="btn ghost" onClick={requestImport}>
                <Upload size={14} /> {t('settings.vault.import')}
              </button>
            </>
          )}
        </div>
      ),
    },
  ] : []

  if (authLoading) return <div className="empty">{t('app.loading')}</div>

  // A visitor without a session falls through to the real tree below: same
  // sidebar, same tabs, same panes, same editor, backed by the local store. The
  // auth wall stays for a shared-note link, which has no access without a
  // session.
  if (!user && !guest) {
    const browser = currentBrowser()
    const appUrl = typeof window !== 'undefined' ? window.location.origin : ''

    return (
      <div className="auth">
        <div className="auth-panel">
          <span className="auth-wordmark">
            <img className="auth-mark" src="/favicon.svg" alt="" width={20} height={20} />
            FireMD
          </span>
          <h1 className="auth-title">{t('auth.title')}</h1>
          <p className="auth-sub">
            {t('auth.subtitleBefore')}
            <code>.md</code>
            {t('auth.subtitleAfter')}
          </p>
          <button className="btn auth-btn" onClick={() => void doGoogleSignIn()}>
            {t('auth.signIn')}
          </button>

        {browser.embedded && (
          <div className="share-hint-box" style={{ maxWidth: 380, textAlign: 'left' }}>
            <strong>{t('auth.embeddedTitle')}</strong>
            <br />
            {embeddedBrowserHint(browser.reason)}
            <br />
            {t('auth.embeddedOpenIn')}
            <br />
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>{appUrl}</span>
          </div>
        )}

          {authError && <p className="hint tone-danger">{authError}</p>}
        </div>
      </div>
    )
  }

  return (
    <div className="shell">
      {isMobile && sidebarOpen && <div className="scrim" onClick={() => setSidebarOpen(false)} />}

      {/* The panel's collapsed face. Always mounted on desktop: the open panel
          covers it, so the shell's width never jumps on collapse. */}
      {!isMobile && (
        <SidebarRail
          collapsed={collapsed}
          onExpand={toggleSidebar}
          onNewNote={() => void handleNewNote(targetFolder ?? undefined)}
          onNewFolder={() => void handleNewFolder(targetFolder?.id ?? null)}
          onNewCanvas={() => handleNewCanvas(targetFolder ?? undefined)}
          onAccountClick={() => openSettings('account')}
        />
      )}

      <Sidebar
        notes={visibleNotes}
        folders={folders}
        activeId={activeId}
        onSelect={(id) => {
          setPresence([])
          openNote(id)
          setSidebarOpen(false)
        }}
        onNewNote={() => void handleNewNote(targetFolder ?? undefined)}
        onNewFolder={() => void handleNewFolder(targetFolder?.id ?? null)}
        onNewEncryptedFolder={
          encEnabled && !guest && encryptionKey
            ? () => void handleNewEncryptedFolder(targetFolder?.id ?? null)
            : undefined
        }
        onNewCanvas={() => handleNewCanvas(targetFolder ?? undefined)}
        onSearch={() => setSwitcherOpen(true)}
        onNoteMenu={(note, pos) => setNoteMenu({ note, ...pos })}
        onEditNoteTitle={(noteId) => {
          // The row already selected the note; this only asks the pane for the
          // title, and only when the note is writable (a shared read-only note
          // would take the caret into a field it refuses).
          const target = notesById[noteId] ?? notesByIdFromList.get(noteId)
          if (!target || !noteCanEdit(target, folders, user?.uid)) return
          setTitleFocus((count) => count + 1)
        }}
        rootSort={rootSort}
        editingFolderId={newFolderId}
        targetFolderId={targetFolder?.id ?? null}
        nameOverrides={folderNameOverrides}
        onFolderNameCommit={commitNewFolderName}
        onFolderNameCancel={cancelNewFolderName}
        onFolderMenu={(folder, pos) => setFolderMenu({ folder, ...pos })}
        onDropItem={(source, targetFolderId) => void handleDropItem(source, targetFolderId)}
        expanded={expanded}
        onToggleFolder={toggleFolder}
        onClose={() => setSidebarOpen(false)}
        onCollapse={toggleSidebar}
        isMobile={isMobile}
        isOpen={isMobile ? sidebarOpen : !collapsed}
        status={status}
        loading={dataLoading}
        tagTree={tagTree}
        selectedTags={selectedTags}
        onToggleTag={(key) =>
          setSelectedTags((current) =>
            current.includes(key) ? current.filter((t) => t !== key) : [...current, key]
          )
        }
        uid={viewer.uid}
        userName={userName}
        photoURL={viewer.photoURL}
        onAccountClick={() => openSettings('account')}
        notice={notice}
        onDismissNotice={() => setNotice(null)}
        trashedCount={trashedNotes.length}
        onOpenTrash={() => setDialog({ kind: 'trash' })}
      />

      <main className="pane">
        {/* Always mounted, never painted: the words the dot in the sidebar
            footer stands for, announced wherever the layout is. */}
        <SyncAnnouncer status={status} />
        {/* The plan wall: the proxy refused a write for an account reason, not
            because the note is broken, so the shell names it and offers the
            action instead of a red dot. Typing is untouched. */}
        {status.quotaState && (
          <QuotaBand
            state={status.quotaState}
            renewsAt={status.renewsAt ?? null}
            heaviest={heaviest}
            onTopUp={() => openSettings('usage')}
            onExport={() => void handleExportAll()}
            onCheckVerified={() => void checkEmailVerified()}
          />
        )}
        {/* Same split as the sync dot: the bell in the sidebar footer is the
            painted half, this is what a screen reader hears when the panel is
            collapsed or closed behind the phone drawer. */}
        <span className="sr-only" role="status">
          {notice ?? ''}
        </span>

        {/* A stranger gets one sentence about what this is before deciding to
            type. It sits above the bar because it is about the product, not
            the document; it goes away on dismiss and never comes back. */}
        {showFirstVisit && (
          <FirstVisitBand
            onOpenTour={() => openNote(WELCOME_NOTE_ID)}
            onDismiss={() => {
              dismissFirstVisit()
              setFirstVisitDismissedState(true)
            }}
          />
        )}

        {/* The bar exists only when it carries something. With more than one
            pane the tabs live in each pane's own strip, so an empty row above
            them would only cost height. */}
        {barNeeded && (
          <PaneBar
            floating={isMobile}
            presence={presence}
            isMobile={isMobile}
            onToggleSidebar={toggleSidebar}
            selectedTags={selectedTags}
            onClearTags={() => setSelectedTags([])}
            tabs={inlineTabs}
          />
        )}

        {mobileBar}

        <Suspense
          fallback={
            <div className="workspace">
              <p className="hint" style={{ padding: '16px 24px' }}>
                {t('app.loadingEditor')}
              </p>
            </div>
          }
        >
        <Workspace
          tree={layout}
          focusedPaneId={focusedPaneId}
          isMobile={isMobile}
          onFocusPane={focusPane}
          onRatio={resizeSplit}
          renderPane={(pane) => {
            const currentTab = activeTab(pane)
            const noteId = currentTab?.noteId ?? null
            return (
              <NotePane
                key={pane.id}
                pane={pane}
                titles={titles}
                note={
                  noteId
                    ? noteFor(noteId)
                    : null
                }
                noteError={noteId ? (noteErrors[noteId] ?? null) : null}
                creating={noteId ? pendingNotes.has(noteId) : false}
                focused={pane.id === focusedPaneId}
                uid={viewer.uid}
                userName={userName || t('app.someone')}
                folders={folders}
                isMobile={isMobile}
                canvasFiles={canvasFiles}
                allNotes={notes}
                tagTree={tagTree}
                onOpenNote={openNote}
                onOpenWikilink={(target) => void handleOpenWikilink(target)}
                onFocus={() => focusPane(pane.id)}
                onActivateTab={(tabId) => activateTab(pane.id, tabId)}
                onCloseTab={(tabId) => closePaneTab(pane.id, tabId)}
                onNewNote={() => void handleNewNote(targetFolder ?? undefined, pane.id)}
                onRenameNote={renameNote}
                onClosePane={panes.length > 1 ? () => closePaneAt(pane.id) : undefined}
                titleFocus={pane.id === focusedPaneId ? titleFocus : 0}
                hideTabs={pane.id === inlinePane?.id}
                tabDrop={
                  isMobile
                    ? undefined
                    : ({
                        onDropAt: (source, index) => dropTabAt(source, pane.id, index),
                        onDropZone: (source, zone) => dropTabOnZone(source, pane.id, zone),
                        canSplit: splitAllowed,
                      } satisfies PaneTabDrop)
                }
                onImport={requestImport}
                emptyWorkspace={notes.length === 0}
                {...splitActions(pane.id)}
                onTagClick={(tag) =>
                  setSelectedTags((current) =>
                    current.includes(tag.toLowerCase()) ? current : [...current, tag.toLowerCase()]
                  )
                }
                onRenameTag={() => setDialog({ kind: 'rename-tag' })}
                onPresence={setPresence}
                onStatus={setStatus}
                onStats={handleStats}
                noteKey={noteId ? noteKeys[noteId] : undefined}
                noteCipher={noteId ? noteCiphers[noteId] : undefined}
                folderKey={
                  noteId
                    ? (() => {
                        const fid = (notesByIdFromList.get(noteId) ?? notesById[noteId])?.folderId
                        return fid ? folderKeys[fid] : undefined
                      })()
                    : undefined
                }
                onNoteRekeyed={(rekeyedId, result) => {
                  registerNoteKey(rekeyedId, result.noteEpoch, result.ck)
                }}
              />
            )
          }}
        />
        </Suspense>
      </main>

      {/* Over the workspace only when no popup owns the run: the vault tab of
          the settings popup shows the same bar inside itself, and this card
          would land under the scrim. */}
      {importProgress && dialog.kind !== 'settings' && (
        <ImportProgress done={importProgress.done} total={importProgress.total} />
      )}

      {noteMenu && noteMenuItems.length > 0 && (
        <Menu
          items={noteMenuItems}
          title={noteMenu.note.title || t('note.untitled')}
          anchor="pointer"
          pos={{ x: noteMenu.x, y: noteMenu.y }}
          onClose={() => setNoteMenu(null)}
        />
      )}

      {folderMenu && (
        <Menu
          items={folderMenuItems}
          title={folderMenu.folder.name}
          anchor="pointer"
          pos={{ x: folderMenu.x, y: folderMenu.y }}
          onClose={() => setFolderMenu(null)}
        />
      )}

      {dialog.kind === 'settings' && (
        <SettingsDialog
          tabs={settingsTabs}
          initialTab={dialog.tab}
          mobile={isMobile}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'share-note' && shareNote && (
        <ShareDialog
          target={{
            kind: 'note',
            id: shareNote.id,
            name: shareNote.title,
            acl: { memberIds: shareNote.memberIds, roles: shareNote.roles, access: shareNote.access },
            ownerId: shareNote.ownerId,
            inheritedFrom: shareNoteFolder
              ? { id: shareNoteFolder.id, name: shareNoteFolder.name }
              : null,
            encrypted: isEncryptedNote(shareNote),
            shareKey: shareNoteKey,
          }}
          currentUid={viewer.uid}
          onClose={() => setDialog({ kind: 'none' })}
          onChangeAccess={(access: Access) => {
            track('note_shared', viewer.uid, { kind: 'note', access })
            return updateNoteSharing(shareNote, { access })
          }}
          onAddMember={(uid: string, role: Role) =>
            updateNoteSharing(shareNote, { addMember: { uid, role } })
          }
          onSetRole={(uid: string, role: Role) =>
            updateNoteSharing(shareNote, { setRole: { uid, role } })
          }
          onRemoveMember={(uid: string) => updateNoteSharing(shareNote, { removeMember: uid })}
          onOpenFolder={(folderId) => setDialog({ kind: 'share-folder', folderId })}
        />
      )}

      {dialog.kind === 'share-folder' && shareFolderTarget && (
        <ShareDialog
          target={{
            kind: 'folder',
            id: shareFolderTarget.id,
            name: shareFolderTarget.name,
            acl: {
              memberIds: shareFolderTarget.memberIds,
              roles: shareFolderTarget.roles,
              access: shareFolderTarget.access,
            },
            ownerId: shareFolderTarget.ownerId,
            encrypted: shareFolderTarget.encryption?.v === 1,
          }}
          currentUid={viewer.uid}
          onClose={() => setDialog({ kind: 'none' })}
          onChangeAccess={(access: Access) => {
            track('note_shared', viewer.uid, { kind: 'folder', access })
            return updateFolderSharing(shareFolderTarget, { access })
          }}
          onAddMember={(
            uid: string,
            role: Role,
            opts?: { acceptChangedKey?: boolean; publicKey?: string }
          ) => {
            if (shareFolderTarget.encryption?.v === 1) {
              if (!encryptionKey) {
                return Promise.reject(new Error('unlock encryption before sharing this folder'))
              }
              if (!opts?.publicKey) {
                return Promise.reject(new Error(t('share.noEncryptionKey')))
              }
              return grantEncryptedFolderMember({
                folder: shareFolderTarget,
                umk: encryptionKey,
                memberId: uid,
                role,
                recipientPublicKey: opts.publicKey,
                allowChangedKey: opts.acceptChangedKey,
              })
            }
            return updateFolderSharing(shareFolderTarget, { addMember: { uid, role } })
          }}
          onSetRole={(uid: string, role: Role) =>
            updateFolderSharing(shareFolderTarget, { setRole: { uid, role } })
          }
          onRemoveMember={(uid: string) => {
            if (shareFolderTarget.encryption?.v === 1) {
              if (!encryptionKey) {
                return Promise.reject(new Error('unlock encryption before removing a member'))
              }
              return rotateAndRemoveEncryptedFolderMember({
                folder: shareFolderTarget,
                umk: encryptionKey,
                removedMemberId: uid,
              }).then(() => undefined)
            }
            return updateFolderSharing(shareFolderTarget, { removeMember: uid })
          }}
        />
      )}

      {dialog.kind === 'move' && moveNote && (
        <MoveDialog
          noteTitle={moveNote.title}
          folders={flattenFolders(folders).map((node) => ({
            ...node.folder,
            name: `${'\u00a0\u00a0'.repeat(node.depth)}${node.folder.name}`,
          }))}
          currentFolderId={moveNote.folderId}
          onMove={(folder) => {
            if (isEncryptedNote(moveNote) && (folder?.id ?? null) !== moveNote.folderId) {
              void handleMoveEncryptedNote(moveNote, folder)
              return
            }
            void moveNoteTo(moveNote, folder)
          }}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'delete-note' && deleteNote && (
        <ConfirmDialog
          title={t('note.deleteTitle', { title: deleteNote.title || t('app.untitled') })}
          body={t('note.deleteBodyTrash')}
          confirmLabel={t('common.delete')}
          busyLabel={t('common.deleting')}
          danger
          onConfirm={() => handleDeleteNote(deleteNote)}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'trash' && (
        <TrashDialog
          notes={trashedNotes}
          onRestore={async (noteId) => {
            await restoreNoteFromTrash(noteId)
          }}
          onDeletePermanent={async (noteId) => {
            await removeNote(noteId)
          }}
          onEmptyTrash={handleEmptyTrash}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'delete-folder' && deleteFolder && (
        <ConfirmDialog
          title={t('menu.folder.deleteTitle', { name: deleteFolder.name })}
          body={t('menu.folder.deleteBody')}
          confirmLabel={t('common.delete')}
          busyLabel={t('common.deleting')}
          danger
          onConfirm={() => handleDeleteFolder(deleteFolder)}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'convert-folder' && convertFolderTarget && encryptionKey && db && (
        <ConvertFolderDialog
          folderName={convertFolderTarget.name}
          direction={dialog.direction}
          resuming={isEncryptedFolder(convertFolderTarget) && !convertFolderTarget.encryptedAt}
          encryptedAt={convertFolderTarget.encryptedAt}
          onRun={async (signal, onProgress) => {
            const firestore = db!
            const outcome =
              dialog.direction === 'encrypt'
                ? await convertFolderToEncrypted({
                    fs: firestore,
                    folderId: convertFolderTarget.id,
                    umk: encryptionKey,
                    uid: viewer.uid,
                    folderNameFallback: convertFolderTarget.name || t('app.folderName'),
                    signal,
                    onProgress,
                  })
                : await convertFolderToPlaintext({
                    fs: firestore,
                    folderId: convertFolderTarget.id,
                    umk: encryptionKey,
                    uid: viewer.uid,
                    folderNameFallback: convertFolderTarget.name || t('app.folderName'),
                    signal,
                    onProgress,
                  })
            if (outcome.folderKey && !outcome.aborted) {
              setFolderKeys((prev) => ({ ...prev, [convertFolderTarget.id]: outcome.folderKey! }))
            }
            if (outcome.folderName && dialog.direction === 'decrypt' && !outcome.aborted) {
              setFolderKeys((prev) => {
                const next = { ...prev }
                delete next[convertFolderTarget.id]
                return next
              })
              setDecryptedFolderNames((prev) => {
                const next = { ...prev }
                delete next[convertFolderTarget.id]
                return next
              })
            }
            return outcome
          }}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'sort' && (
        <SortDialog
          target={folderPath(dialog.folderId, foldersById) || t('folder.unnamed')}
          current={resolveSort(dialog.folderId, foldersById, rootSort)}
          onChoose={(mode) => void handleChooseSort(mode, dialog.folderId)}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'rename-tag' && (
        <RenameTagDialog
          current={selectedTags[0] ?? ''}
          knownTags={tagTree.map((node) => node.display)}
          onRename={(from, to) => void handleRenameTag(from, to)}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'sign-in-required' && (
        <SignInRequiredDialog
          action={dialog.action}
          onSignIn={() => {
            setDialog({ kind: 'none' })
            void doGoogleSignIn()
          }}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {guestDraft && (
        <GuestDraftDialog
          title={guestDraftTitle(guestDraft)}
          busy={guestSaving}
          error={guestSaveError}
          onSave={() => void handleSaveGuestDraft()}
          onDiscard={handleDiscardGuestDraft}
          onClose={() => setGuestDraft(null)}
        />
      )}

      {/* The jump box, never on top of a dialog: the shortcut waits while one
          is open, and opening a result puts the overlay away on its way. */}
      {switcherOpen && (
        <QuickSwitcher
          items={quickItems}
          onOpen={openFromSwitcher}
          onClose={() => setSwitcherOpen(false)}
        />
      )}

      <input
        ref={importRef}
        type="file"
        accept=".md,.markdown,.canvas,.zip,text/markdown,text/plain,application/zip,application/x-obsidian-canvas"
        multiple
        hidden
        onChange={(e) => {
          void handleImportFiles(e.target.files)
          e.target.value = ''
        }}
      />

      {dialog.kind === 'folder-tags' && (
        <InputDialog
          title={t('folder.tagsTitle')}
          label={t('folder.tagsLabel')}
          initialValue={folders.find((f) => f.id === dialog.folderId)?.tags.join(', ') ?? ''}
          confirmLabel={t('common.save')}
          maxLength={200}
          onConfirm={(value) => void updateFolderTags(dialog.folderId, parseTagInput(value))}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}

      {dialog.kind === 'rename-folder' && (
        <InputDialog
          title={t('folder.renameTitle')}
          label={t('folder.nameLabel')}
          initialValue={folders.find((f) => f.id === dialog.folderId)?.name ?? ''}
          onConfirm={(name) => void handleRenameFolder(dialog.folderId, name)}
          onClose={() => setDialog({ kind: 'none' })}
        />
      )}
    </div>
  )
}

export default AppTree
