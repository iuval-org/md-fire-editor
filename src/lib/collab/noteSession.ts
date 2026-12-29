import * as Y from 'yjs'
import { FirestoreAwareness, type CollabUser } from './awareness'
import { FirestoreYjsProvider, type SyncStats } from './provider'
import type { NoteCipher } from '../encryptedNotes'
import { YCanvas } from '../canvas/yCanvas'
import { proxyEnabled, type CollabMode } from '../proxy'

/**
 * One note, one document, many views.
 *
 * Two panes can show the same note, but they must not each build their own Yjs
 * document: two independent docs seeding the same content would insert it twice
 * and two providers would fight over the same Firestore blocks. So the document,
 * its transport and its presence channel are shared by every editor that shows
 * it, and the last view destroys them.
 *
 * Views are counted by an owner id (a React `useId`), not by calls: acquiring
 * twice with the same owner is a no-op, so a double-invoked initializer cannot
 * leak a view that nobody releases.
 */
export interface NoteSession {
  readonly noteId: string
  readonly doc: Y.Doc
  readonly provider: FirestoreYjsProvider
  readonly awareness: FirestoreAwareness
  /** Provider counters plus the presence channel's own writes and deletes. */
  readonly stats: SyncStats
  /**
   * The canvas binding for this document, created on first use. It lives as
   * long as the document does: one per note, shared by every pane showing it
   * (two bindings would double observers and double the save writes).
   */
  readonly canvas: YCanvas
  /**
   * A durable draft (unsent edits from the last session) is waiting for this
   * note. Known synchronously, because the view decides during its first render
   * whether to seed the body — seeding on top of a recovered document would
   * insert the text twice.
   */
  readonly pendingOnDisk: boolean
  /** Resolves once that draft has been applied to the document (or ruled out). */
  readonly whenLocalStateReady: Promise<void>
  /**
   * True for exactly one view. Seeding content is a one-time job: a second
   * editor must render what the document already has.
   */
  claimSeed(owner?: string): boolean
  /**
   * True for the one view allowed to write *external* content (agent CLI,
   * another device) into the shared document. Every other view only renders it.
   */
  isPrimary(owner: string): boolean
  /** Drops one view. The last one destroys the transport. */
  release(owner: string): void
}

interface Entry {
  owners: Set<string>
  session: NoteSession
}

const entries = new Map<string, Entry>()

/**
 * Fail-closed: a note can be acquired during the first render, before the shell
 * has applied any mode, and a free account must not write presence by then.
 * Without a proxy there are no accounts, so every session is live.
 */
let currentMode: CollabMode = proxyEnabled ? 'free' : 'live'

export function getCollabMode(): CollabMode {
  return currentMode
}

/**
 * Updates the collaboration mode for all live sessions and any sessions opened
 * afterwards (Decision D1). Free mode disables presence writes, uses the slower
 * flush cadence and skips client compaction; live mode enables all.
 */
export function setAllSessionsMode(mode: CollabMode): void {
  currentMode = mode
  entries.forEach((entry) => {
    entry.session.provider.setMode(mode)
    entry.session.awareness.setMode(mode)
  })
}

/**
 * Lifts the plan wall on every open note at once.
 *
 * The queue that a rejected write leaves behind belongs to each session, and
 * the shell has no handle on those; a top-up or a refreshed balance is the
 * moment all of them may go out again (`docs/prepaid-usage-model.md` §4).
 */
export function retryAllSessions(): void {
  entries.forEach((entry) => entry.session.provider.retry())
}

function keyOf(uid: string, noteId: string): string {
  return `${uid}\u0000${noteId}`
}

export function acquireNoteSession(
  noteId: string,
  uid: string,
  user: CollabUser,
  owner: string,
  /**
   * A visitor's draft has no Firestore document to sync against. The transport
   * and the presence channel still exist, but with no database: the provider
   * keeps the same-browser lane and reports offline, and the awareness channel
   * is inert. The editor stack is identical, so the visitor sees the real
   * editor instead of a textarea.
   */
  local = false,
  mode: CollabMode = currentMode,
  cipher?: NoteCipher
): NoteSession {
  const key = keyOf(uid, noteId)
  const existing = entries.get(key)
  if (existing) {
    existing.owners.add(owner)
    return existing.session
  }

  const doc = new Y.Doc()
  const provider = new FirestoreYjsProvider(
    noteId,
    doc,
    local ? null : undefined,
    undefined,
    undefined,
    mode,
    cipher
  )
  const awareness = new FirestoreAwareness(noteId, uid, user, doc, local ? null : undefined, mode)
  let seedAvailable = true
  let primary: string | null = null
  let canvas: YCanvas | null = null

  const entry: Entry = {
    owners: new Set([owner]),
    session: {
      noteId,
      doc,
      provider,
      awareness,
      get stats() {
        return {
          ...provider.stats,
          presenceWrites: awareness.stats.writes,
          presenceDeletes: awareness.stats.deletes,
        }
      },
      get canvas() {
        canvas ??= new YCanvas(doc)
        return canvas
      },
      pendingOnDisk: provider.pendingOnDisk,
      whenLocalStateReady: provider.whenLocalStateReady,
      claimSeed: (owner?: string) => {
        if (!seedAvailable) return false
        seedAvailable = false
        if (owner) primary = owner
        return true
      },
      isPrimary: (owner: string) => primary === owner,
      release: (who: string) => {
        if (!entry.owners.delete(who)) return
        // The view that seeded the document owns external writes; if it goes
        // away, hand that job to one remaining view instead of losing it.
        if (primary === who) primary = entry.owners.values().next().value ?? null
        if (entry.owners.size > 0) return
        entries.delete(key)
        canvas?.destroy()
        awareness.destroy()
        provider.destroy()
        doc.destroy()
      },
    },
  }

  entries.set(key, entry)
  provider.connect()
  awareness.connect()
  return entry.session
}

/** Test seam: how many notes currently hold a live transport. */
export function liveNoteSessions(): number {
  return entries.size
}
