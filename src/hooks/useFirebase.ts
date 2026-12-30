import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { onAuthStateChanged, type User } from 'firebase/auth'
import { auth, isFirebaseReady, signInWithGoogle, signOutUser, warmSignIn } from '../firebase'
import { clearAllCachedDeviceKeys } from '../lib/encryption'
import {
  createEncryptedNote,
  createFolder,
  createNote,
  deleteFolder,
  deleteNote,
  isExpiredTrash,
  purgeExpiredTrash,
  restoreNote,
  trashNote,
  migrateLegacyNotes,
  migrateNoteBodies,
  MIGRATION_FLAG,
  reserveFolderId,
  subscribeMyFolders,
  subscribeMyNotes,
  type Folder,
  type Note,
  type NoteKind,
} from '../lib/notes'
import { publishOwnDirectoryEntry } from '../lib/directory'
import { subscribeMyAgents, type Agent } from '../lib/agents'
import { subscribeTeam, type Team } from '../lib/team'
import { fetchIsAdmin } from '../lib/admin'
import { isLocalMode, LOCAL_UID } from '../lib/localStore'
import { encryptedFoldersEnabled, isEncryptedFolder } from '../lib/encryptedNotes'
import { t } from '../i18n/index.ts'

export function useAuth() {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!auth) {
      setLoading(false)
      setError(t('error.firebaseNotConfigured'))
      return
    }
    const unsub = onAuthStateChanged(
      auth,
      (u) => {
        setUser(u)
        setLoading(false)
      },
      (err) => {
        setError(err.message)
        setLoading(false)
      }
    )
    return unsub
  }, [])

  // Nobody signed in: the next tap may be "Sign in with Google", and Safari only
  // opens that popup if the resolver is already loaded. Warm it once the shell
  // has painted and the main thread is free, not on the first frame.
  useEffect(() => {
    if (loading || user) return
    const idle = typeof requestIdleCallback === 'function'
    const handle = idle
      ? requestIdleCallback(() => warmSignIn(), { timeout: 3000 })
      : setTimeout(() => warmSignIn(), 1500)
    return () => {
      if (idle) cancelIdleCallback(handle as number)
      else clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
  }, [loading, user])

  // Publish (or refresh) this user's directory entry so others can add them by
  // email. It is two writes nobody on this screen reads, so it waits until the
  // session has settled instead of competing with the first paint and the
  // notes/folders listeners.
  useEffect(() => {
    if (!user) return
    const timer = setTimeout(() => {
      void publishOwnDirectoryEntry(user.uid, user.email, user.displayName).catch(() => undefined)
    }, 6000)
    return () => clearTimeout(timer)
  }, [user])

  const doGoogleSignIn = useCallback(async () => {
    const result = await signInWithGoogle()
    setError(result.user ? null : (result.message ?? t('error.signInFailed')))
    return result.user
  }, [])

  const doSignOut = useCallback(async () => {
    await clearAllCachedDeviceKeys()
    await signOutUser()
  }, [])

  return { user, loading, error, doGoogleSignIn, doSignOut }
}

/**
 * ¿La sesión es admin? Los admins no pagan ni tienen tope de cuota. El email
 * resuelve el caso al instante; el documento `admins/{uid}` confirma el resto.
 */
export function useIsAdmin(user: User | null) {
  const [isAdmin, setIsAdmin] = useState(false)

  useEffect(() => {
    if (!user) {
      setIsAdmin(false)
      return
    }
    let cancelled = false
    void fetchIsAdmin(user.uid).then((admin) => {
      if (!cancelled) setIsAdmin(admin)
    })
    return () => {
      cancelled = true
    }
  }, [user])

  return isAdmin
}

/** A signed-in account's uid, as opposed to none or the visitor's local one. */
export function isCloudUid(uid: string | undefined): uid is string {
  return Boolean(uid) && uid !== LOCAL_UID && !isLocalMode()
}

/** How often an open session looks for trashed notes that have just expired. */
export const PURGE_INTERVAL_MS = 10 * 60 * 1000
/** Shorter than the interval, so a failed purge is due again on the next tick. */
const PURGE_RETRY_MS = PURGE_INTERVAL_MS / 2

export function useWorkspace(uid: string | undefined) {
  const [notes, setNotes] = useState<Note[]>([])
  const [folders, setFolders] = useState<Folder[]>([])
  /**
   * Folders created before their document lands. Creating one used to cost two
   * round trips (write + snapshot) with nothing on screen in between; the row
   * now appears on the first frame under an id reserved on the client.
   */
  const [pendingFolders, setPendingFolders] = useState<Folder[]>([])
  const [loading, setLoading] = useState(true)
  /**
   * The uid whose note list has actually arrived. `loading` is also false in
   * frames where there is no session yet (and `notes` is therefore empty);
   * anything that treats the list as the authority on which notes exist — the
   * layout prune — needs the stronger signal.
   */
  const [listedUid, setListedUid] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    // The visitor's workspace lives in the browser: same subscriptions, same
    // callbacks, local transport. `subscribeMyNotes` routes on `isLocalMode()`.
    if (!uid || (!isFirebaseReady() && !isLocalMode())) {
      setNotes([])
      setFolders([])
      setLoading(false)
      // `listed` compares against the uid, so it is already false here: no need
      // to clear a state that only ever describes the current uid.
      return
    }

    setLoading(true)
    let notesReady = false
    let foldersReady = false
    const settle = () => {
      if (notesReady && foldersReady) setLoading(false)
    }

    const unsubNotes = subscribeMyNotes(
      uid,
      (next) => {
        notesReady = true
        setNotes(next)
        setListedUid(uid)
        setError(null)
        settle()
      },
      (message) => {
        setError(message)
        setLoading(false)
      }
    )

    const unsubFolders = subscribeMyFolders(
      uid,
      (next) => {
        foldersReady = true
        setFolders(next)
        // The real copy arrived: stop showing the optimistic one.
        setPendingFolders((prev) => {
          const settled = prev.filter((pending) => !next.some((folder) => folder.id === pending.id))
          return settled.length === prev.length ? prev : settled
        })
        settle()
      },
      (message) => {
        setError(message)
        setLoading(false)
      }
    )

    return () => {
      unsubNotes()
      unsubFolders()
    }
  }, [uid])

  /**
   * Bodies still inline in the note document get their own document, once.
   *
   * Runs whenever the snapshot shows a note in the old shape and stays quiet
   * afterwards; each note is attempted at most once per session so a rejected
   * write cannot turn into a loop.
   */
  const attemptedBodies = useRef(new Map<string, number>())
  useEffect(() => {
    if (!isCloudUid(uid)) return
    // Twice per note is enough: a permission error (rules newer than the deploy)
    // is not worth a retry storm, but a transient one does get another chance.
    const legacy = notes.filter(
      (note) =>
        (note.markdown ?? '') !== '' &&
        note.markdownBytes === undefined &&
        (attemptedBodies.current.get(note.id) ?? 0) < 2
    )
    if (legacy.length === 0) return
    legacy.forEach((note) => attemptedBodies.current.set(note.id, (attemptedBodies.current.get(note.id) ?? 0) + 1))
    void migrateNoteBodies(legacy)
      .then(({ migrated }) => {
        // Only the ones that made it are done; the rest stay retryable.
        migrated.forEach((id) => attemptedBodies.current.set(id, Number.POSITIVE_INFINITY))
      })
      .catch(() => undefined)
  }, [notes, uid])

  // v1 → v2 migration, once per browser — and only for a real account. A guest's
  // uid is LOCAL_UID: the query (`users/local/notes`) opened a Firestore channel
  // on every visitor's first load, and it spent the once-per-browser flag, so a
  // visitor who then signed in to an old account never had those notes moved.
  useEffect(() => {
    if (!isCloudUid(uid) || !isFirebaseReady()) return
    if (localStorage.getItem(MIGRATION_FLAG)) return
    localStorage.setItem(MIGRATION_FLAG, '1')
    void migrateLegacyNotes(uid).catch(() => localStorage.removeItem(MIGRATION_FLAG))
  }, [uid])

  const addNote = useCallback(
    async (folder?: Folder, id?: string, kind: NoteKind = 'note', fk?: CryptoKey) => {
      if (!uid) return null
      if (folder && isEncryptedFolder(folder)) {
        if (!encryptedFoldersEnabled() || !fk) {
          throw new Error('encryption key is required to create a note in an encrypted folder')
        }
        const { note } = await createEncryptedNote(uid, folder, fk, id, kind)
        return note
      }
      return createNote(uid, folder, id, kind)
    },
    [uid]
  )

  const addFolder = useCallback(
    async (
      name: string,
      parentId: string | null = null,
      options: { sort?: import('../lib/sorting').SortMode; order?: number } = {},
      id?: string
    ) => {
      if (!uid) return null
      return createFolder(uid, name, parentId, [], options, id)
    },
    [uid]
  )

  /** Shows a folder whose document is still being written. */
  const addOptimisticFolder = useCallback((folder: Folder) => {
    setPendingFolders((prev) => (prev.some((item) => item.id === folder.id) ? prev : [...prev, folder]))
  }, [])

  /** Takes it back when the write failed. */
  const dropOptimisticFolder = useCallback((folderId: string) => {
    setPendingFolders((prev) => prev.filter((folder) => folder.id !== folderId))
  }, [])

  /**
   * When each expired note may be purged again. Only notes actually sent to the
   * purge get an entry: in flight or purged means never, failed means after a
   * pause, so the snapshots that arrive while typing are not a retry storm.
   */
  const purgeRetryAt = useRef(new Map<string, number>())
  useEffect(() => {
    if (!uid || notes.length === 0) return
    const pass = () => {
      const now = Date.now()
      const due = notes.filter(
        (note) =>
          note.ownerId === uid &&
          isExpiredTrash(note, now) &&
          (purgeRetryAt.current.get(note.id) ?? 0) <= now
      )
      if (due.length === 0) return
      due.forEach((note) => purgeRetryAt.current.set(note.id, Number.POSITIVE_INFINITY))
      void purgeExpiredTrash(due)
        .catch((): string[] => [])
        .then((purged) => {
          const done = new Set(purged)
          const retryAt = Date.now() + PURGE_RETRY_MS
          due.forEach((note) => {
            if (!done.has(note.id)) purgeRetryAt.current.set(note.id, retryAt)
          })
        })
    }
    pass()
    // A note can expire, or a purge can fail, with no snapshot left to come.
    const timer = setInterval(pass, PURGE_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [notes, uid])

  const moveNoteToTrash = useCallback(async (noteId: string) => {
    await trashNote(noteId)
  }, [])

  const restoreNoteFromTrash = useCallback(async (noteId: string) => {
    await restoreNote(noteId)
  }, [])

  const removeNote = useCallback(async (noteId: string) => {
    await deleteNote(noteId)
  }, [])

  const removeFolder = useCallback(async (folderId: string, opts?: { umk?: CryptoKey | null }) => {
    await deleteFolder(folderId, opts)
  }, [])

  /** Optimistic folders that the snapshot has not confirmed yet. */
  const visibleFolders = useMemo(() => {
    if (pendingFolders.length === 0) return folders
    const known = new Set(folders.map((folder) => folder.id))
    const pending = pendingFolders.filter((folder) => !known.has(folder.id))
    return pending.length === 0 ? folders : [...folders, ...pending]
  }, [folders, pendingFolders])

  return {
    notes,
    folders: visibleFolders,
    loading,
    /** True once the note list for this uid has been delivered. */
    listed: Boolean(uid) && listedUid === uid,
    error,
    addNote,
    addFolder,
    addOptimisticFolder,
    dropOptimisticFolder,
    reserveFolderId,
    moveNoteToTrash,
    restoreNoteFromTrash,
    removeNote,
    removeFolder,
  }
}

/**
 * Los agentes conectados a esta cuenta. Se registran solos al loguearse con la
 * CLI o con la app de escritorio; acá sólo se miran y se renombran.
 */
export function useAgents(uid: string | undefined) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!uid || !isFirebaseReady()) {
      setAgents([])
      return
    }
    return subscribeMyAgents(
      uid,
      (next) => {
        setAgents(next)
        setError(null)
      },
      (message) => setError(message)
    )
  }, [uid])

  return { agents, error }
}

/**
 * El equipo del que esta cuenta es miembro (dueña o invitada). Un equipo por
 * dueño; el listener trae seats y estado del plan en vivo (D14).
 */
export function useTeam(uid: string | undefined) {
  const [team, setTeam] = useState<Team | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!uid || !isFirebaseReady()) {
      setTeam(null)
      return
    }
    return subscribeTeam(
      uid,
      (next) => {
        setTeam(next)
        setError(null)
      },
      (message) => setError(message)
    )
  }, [uid])

  return { team, error }
}
