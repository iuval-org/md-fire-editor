import { t } from '../../i18n/index.ts'
import * as Y from 'yjs'
import type { Firestore } from 'firebase/firestore'
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore'
import { db as defaultDb } from '../../firebase'
import { newOpId, postBlock, postCompact, proxyEnabled, type CollabMode } from '../proxy'
import type { QuotaState } from '../quotaWall'
import { base64ToBytes, bytesToBase64, sha256Hex } from './encoding'
import { openLocalChannel, type LocalChannel, type LocalChannelFactory } from './localChannel'
import { openPendingQueue, type PendingQueue, type PendingRecord } from './pendingQueue'
import type { NoteCipher } from '../encryptedNotes'
import { backoffDelay, isRetryable, msUntilUtcMidnight } from './retry'
import { classifyTransportError } from './transportError'
import { isLocalMode } from '../localStore'
import { requestPersistentStorage, storagePersistence } from '../storagePersistence'

const REMOTE_ORIGIN = Symbol('firestore-remote')

// Transport tuning. See docs/sync-algorithms.md §9 for the reasoning.
const BLOCK_VERSION = 1
/**
 * Trailing throttle: bounded latency while typing, and the one constant the
 * cost of a typing session is proportional to. It was 350 ms until the bench
 * measured 350 / 500 / 600 through the real transport (`npm run bench:sync`,
 * table in `docs/pricing.md` §5.1): the first remote edit went 468 → 719 ms
 * while a typing session wrote 39 % fewer blocks, and the local echo is
 * immediate either way, so the collaborator's view is the only thing moving.
 */
export const DEFAULT_FLUSH_MS = 600
/**
 * A positive number of milliseconds for the throttle, or the default when the
 * override is absent or unusable (`""`, `"0"`, `"350ms"`, `-1`). A bench value
 * that silently produced `NaN` would fire flushes as fast as the timer allows
 * and report a latency that belongs to nothing.
 */
export function flushMsFrom(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_FLUSH_MS
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_FLUSH_MS
}
/**
 * The throttle in effect. `VITE_SYNC_FLUSH_MS` lets the sync bench measure
 * another value through the real transport instead of editing the source
 * (`VITE_SYNC_FLUSH_MS=600 npm run bench:sync`); no shipped build sets it, so
 * production always runs `DEFAULT_FLUSH_MS`.
 */
export const FLUSH_MS = flushMsFrom(import.meta.env.VITE_SYNC_FLUSH_MS)
/**
 * Slower flush cadence for lightweight free mode (Decision D1).
 */
export const LIGHTWEIGHT_FLUSH_MS = 1_500

export function flushMsForMode(mode: CollabMode): number {
  return mode === 'free' ? LIGHTWEIGHT_FLUSH_MS : FLUSH_MS
}
const MAX_INFLIGHT = 2 // backpressure, like Google Docs' wait-for-ack
const MAX_BLOCK_CHARS = 600_000 // base64 chars; keeps the doc far below 1 MiB
const COMPACT_MIN_BLOCKS = 40
const COMPACT_MIN_BYTES = 160_000
const COMPACT_IDLE_MS = 5 * 60_000
// Durable draft: a throttle, not a debounce — the first unsent edit arms it and
// later ones join — well inside the window a reload or a crash can hit.
// `pagehide`/`visibilitychange` cover the last unsaved moment.
const PERSIST_MS = 1_000
// A wall that names no renewal is retried a day later at most: a bogus or very
// old `renewsAt` must not park the queue for longer than the day it bills for.
const MAX_WALL_WAIT = 24 * 60 * 60 * 1000

export interface SyncStats {
  blocksWritten: number
  bytesWritten: number
  blocksApplied: number
  bytesApplied: number
  /** Documents removed by compaction; each one is a Firestore delete. */
  blocksDeleted: number
  /** Manifest documents written by compaction; each one is a Firestore write. */
  manifestWrites: number
  rejectedBlocks: number
  compactions: number
  /** Presence writes/deletes, merged in by NoteSession (the provider does not own presence). */
  presenceWrites?: number
  presenceDeletes?: number
}

export interface ProviderStatus {
  connected: boolean
  /**
   * The document lives in this browser only: a visitor's workspace. Nothing is
   * missing and nothing is broken — the sidebar says "Local" instead of claiming
   * a sync error for a store that has no server to sync with.
   */
  local?: boolean
  /**
   * The backend is unreachable. Optional because the listener keeps serving
   * cached snapshots when the socket drops, so `connected` alone cannot tell
   * "nothing to read" from "nothing to reach".
   */
  offline?: boolean
  /**
   * Whether the browser promised to keep this origin's storage. `undefined`
   * while it has not answered; `false` means the local draft can be evicted and
   * the status line must not claim it is safe (`syncStatus.ts`).
   */
  storagePersisted?: boolean
  /**
   * The proxy refused the write for an account reason — the daily quota, an
   * empty balance, the storage stock — and not because the note is broken.
   * The shell reads this to offer the way out instead of a red dot
   * (`docs/prepaid-usage-model.md` §4).
   */
  quotaState?: QuotaState
  /** ISO instant the daily quota renews, when the rejection carried it. */
  renewsAt?: string | null
  pendingWrites: number
  updateCount: number
  error: string | null
}

interface BlockDoc {
  id: string
  jid: number
  hash: string
  data: string
}

/**
 * One merged write, with the ids it was born with.
 *
 * `jid` orders the log; `opId` is the proxy's idempotency key (the block doc is
 * keyed by it). Both are allocated once, before the first attempt, so a retry
 * re-sends the *same* operation instead of inventing a new one.
 */
interface OutgoingBatch {
  opId: string
  jid: number
  hash: string
  bytes: Uint8Array
  data: string
}

/**
 * Yjs transport over Firestore, block based.
 *
 * Layout
 *   notes/{id}/updates/{blockId}  one binary Yjs block: { v, jid, hash, bytes, data, clientId, createdAt }
 *   notes/{id}/collab/manifest    { snapshot, stateVector, jid, bytes, updatedAt, epoch }
 *
 * Properties taken from the systems in docs/sync-algorithms.md:
 *   - content addressing: every block carries a SHA-256 prefix and is verified
 *     before it is applied (Dropbox blocklist / Git objects)
 *   - manifest separating metadata from content, so joining is one manifest read
 *     plus a short tail instead of replaying the whole log (Dropbox SFJ + JID)
 *   - bounded blocks, so a huge paste never approaches the 1 MiB document limit
 *   - backpressure with at most MAX_INFLIGHT writes in flight (Docs' acks)
 *   - trailing throttle instead of a pure debounce, so peers see edits within
 *     FLUSH_MS instead of waiting for the writer to stop (the measured problem)
 */
export class FirestoreYjsProvider {
  readonly doc: Y.Doc
  readonly stats: SyncStats = {
    blocksWritten: 0,
    bytesWritten: 0,
    blocksApplied: 0,
    bytesApplied: 0,
    blocksDeleted: 0,
    manifestWrites: 0,
    rejectedBlocks: 0,
    compactions: 0,
  }

  private readonly noteId: string
  private readonly fs: Firestore | null
  private unsubs: Unsubscribe[] = []
  private queued: Uint8Array[] = []
  private queuedBytes = 0
  /** Batches that failed transiently, oldest first, each keeping its ids. */
  private pendingBatches: OutgoingBatch[] = []
  /** Consecutive transient failures; drives the backoff window. */
  private attempt = 0
  /** Message of a business rejection: automatic flushing is paused until `retry()`. */
  private halted: string | null = null
  private haltTimer: ReturnType<typeof setTimeout> | null = null
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private inflight = 0
  /**
   * Ids of the blocks already applied, in application order (a `Set` keeps
   * insertion order, so one structure answers both "have I seen this?" and "what
   * does the snapshot fold in?"). It used to be a Set plus a parallel array,
   * holding every id twice.
   */
  private appliedIds = new Set<string>()
  private logBytes = 0
  /** The v1 `collab/state` document was already asked for (or is not needed). */
  private legacyChecked = false
  private maxJid = 0
  private nextJid = 1
  private lastCompactAt = Date.now()
  private compacting = false
  private hydrated = false
  private destroyed = false
  private mode: CollabMode
  private channel: LocalChannel | null = null
  /** The durable copy of the queue, or `null` where the browser has none. */
  private readonly pending: PendingQueue | null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * A durable draft is waiting for this note. Read synchronously (a
   * `localStorage` flag) because the editor decides during its first render
   * whether to seed the body, and seeding on top of a recovered document would
   * insert the text twice.
   */
  readonly pendingOnDisk: boolean
  /** Resolves once that draft has been applied to the document (or ruled out). */
  readonly whenLocalStateReady: Promise<void>
  private resolveLocalState: () => void = () => undefined
  private listeners = new Set<(status: ProviderStatus) => void>()
  private status: ProviderStatus = {
    connected: false,
    offline: false,
    pendingWrites: 0,
    updateCount: 0,
    error: null,
  }

  /** Test seam: the same-browser lane, defaulting to `BroadcastChannel`. */
  private readonly channelFactory?: LocalChannelFactory
  /** Optional fmd1 cipher for end-to-end encrypted notes. */
  private readonly cipher?: NoteCipher

  constructor(
    noteId: string,
    doc: Y.Doc = new Y.Doc(),
    firestore: Firestore | null = defaultDb,
    channelFactory?: LocalChannelFactory,
    pending: PendingQueue | null = openPendingQueue(),
    // Fail-closed (D1): live is what the account has to earn.
    mode: CollabMode = 'free',
    cipher?: NoteCipher
  ) {
    this.noteId = noteId
    this.doc = doc
    this.fs = firestore
    this.channelFactory = channelFactory
    this.pending = pending
    this.mode = mode
    this.cipher = cipher
    this.pendingOnDisk = pending?.has(noteId) ?? false
    this.whenLocalStateReady = new Promise<void>((resolve) => {
      this.resolveLocalState = resolve
    })
    if (this.pendingOnDisk) void this.rehydrate()
    else this.resolveLocalState()
  }

  getMode(): CollabMode {
    return this.mode
  }

  /**
   * Switches between lightweight free mode (slower flush, no client compaction)
   * and live mode (fast flush, client compaction).
   */
  setMode(mode: CollabMode): void {
    if (this.mode === mode) return
    this.mode = mode
    if (mode === 'live' && this.hydrated && !this.destroyed) {
      void this.maybeCompact()
    }
  }

  private flushMs(): number {
    return flushMsForMode(this.mode)
  }

  onStatus(listener: (status: ProviderStatus) => void): () => void {
    this.listeners.add(listener)
    listener(this.status)
    return () => this.listeners.delete(listener)
  }

  private setStatus(patch: Partial<ProviderStatus>) {
    // While the transport is halted, that reason is the only thing worth saying:
    // a write that was already in flight when the wall came down may still
    // confirm, and a network blip on the listener is not an excuse to erase the
    // message that explains why the queue stopped moving. `retry()` clears
    // `halted` first, so it can still clear the message.
    const halted = this.halted
    this.status = {
      ...this.status,
      ...(halted !== null && patch.error === null
        ? {
            ...patch,
            error: halted,
            // The wall travels with that message: a success that was already in
            // flight must not erase which limit stopped the queue either.
            quotaState: patch.quotaState ?? this.status.quotaState,
            renewsAt: patch.renewsAt ?? this.status.renewsAt,
          }
        : patch),
    }
    this.listeners.forEach((l) => l(this.status))
  }

  connect(): void {
    if (this.destroyed) return

    this.doc.on('update', this.handleLocalUpdate)

    // The fast lane opens before the network check: two tabs of one account
    // keep working together even when Firebase is not configured.
    this.channel = openLocalChannel(this.noteId, this.doc.clientID, this.channelFactory)
    this.channel?.onMessage((update) => {
      try {
        Y.applyUpdate(this.doc, base64ToBytes(update.data), REMOTE_ORIGIN)
      } catch {
        // A malformed message from another tab cannot break this document.
      }
    })

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline)
      window.addEventListener('offline', this.handleOffline)
      // The last moment a write is guaranteed to start: the tab is going away.
      window.addEventListener('pagehide', this.handlePageHide)
      // The browser's own flag is the only honest one available here: a
      // listener keeps answering from the local cache while the socket is
      // down, and `metadata.fromCache` also covers the shared multi-tab cache,
      // where the data is perfectly fresh. That would have produced a false
      // "Sin conexión" in a healthy session.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.setStatus({ offline: true })
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }

    // Whether the local draft can be evicted is part of the status: the words
    // "saved here" are only true when the browser promised to keep it.
    void storagePersistence().then((state) => {
      if (!this.destroyed) this.setStatus({ storagePersisted: state === 'granted' })
    })

    if (!this.fs) {
      // A visitor's document is persisted in this browser: there is no server to
      // reach, so this is not an error. A signed-in session without Firebase is.
      if (isLocalMode()) {
        this.setStatus({ connected: true, offline: false, local: true, error: null })
        return
      }
      this.setStatus({ connected: false, offline: true, error: t('error.firebaseNotConfigured') })
      return
    }

    const manifestRef = doc(this.fs, 'notes', this.noteId, 'collab', 'manifest')
    this.unsubs.push(
      onSnapshot(
        manifestRef,
        (snap) => {
          // A note with no manifest is either brand new or from the v1 schema,
          // which kept its compacted state in `collab/state`. Asking for that
          // document on every note open was one wasted read per note; it is
          // now paid only where it can exist.
          if (!snap.exists()) void this.applyLegacyState()
          const data = snap.data()
          if (data?.jid && typeof data.jid === 'number') {
            this.maxJid = Math.max(this.maxJid, data.jid)
            this.nextJid = Math.max(this.nextJid, data.jid + 1)
          }
          if (typeof data?.snapshot === 'string' && data.snapshot) {
            // The snapshot is additive: applying it over local edits converges.
            void this.applySnapshot(base64ToBytes(data.snapshot))
          }
        },
        (err) => this.setTransportError(err)
      )
    )

    // No orderBy: Yjs updates are order independent, and documents written by
    // the v1 provider have no `jid` field — they must still be replayed.
    const blocksQuery = query(collection(this.fs, 'notes', this.noteId, 'updates'))

    this.unsubs.push(
      onSnapshot(
        blocksQuery,
        (snap) => {
          snap.docChanges().forEach((change) => {
            if (change.type !== 'added') return
            const data = change.doc.data()
            if (typeof data?.data !== 'string') return
            const block: BlockDoc = {
              id: change.doc.id,
              jid: Number(data.jid) || 0,
              hash: String(data.hash ?? ''),
              data: data.data,
            }
            this.maxJid = Math.max(this.maxJid, block.jid)
            this.nextJid = Math.max(this.nextJid, block.jid + 1)
            void this.applyBlock(block)
          })
          this.setStatus({
            connected: true,
            offline: false,
            updateCount: this.appliedIds.size,
            error: this.status.error,
          })
          this.hydrated = true
          void this.maybeCompact()
        },
        (err) => this.setTransportError(err)
      )
    )
  }

  private handleOnline = () => {
    this.setStatus({ offline: false })
    // Reconnecting says nothing about a quota or an ACL wall, but it does make
    // the backoff pointless: try now instead of waiting out the window.
    if (this.halted) return
    this.attempt = 0
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    void this.flush()
  }

  private handleOffline = () => this.setStatus({ offline: true, connected: false })

  private handlePageHide = () => void this.persistNow()

  private handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') void this.persistNow()
  }

  /**
   * Puts the durable draft back: the whole document first, so the words are on
   * screen before any network read, then the part the server never confirmed so
   * it goes out on the next flush.
   *
   * One shot per provider. Reading it again would resurrect text the server has
   * already acknowledged (StrictMode mounts, a second view of the same note).
   */
  private async rehydrate(): Promise<void> {
    let record: PendingRecord | null = null
    try {
      record = (await this.pending?.read(this.noteId)) ?? null
    } catch {
      // A corrupt or unreadable record must not stop the note from opening.
      record = null
    }
    if (this.destroyed) return
    if (record) {
      let state = record.state
      let queue = record.queue
      if (this.cipher) {
        try {
          state = await this.cipher.openPendingState(state)
          queue = queue.byteLength > 0 ? await this.cipher.openPendingQueue(queue) : queue
        } catch (err) {
          // A sealed draft that cannot be opened with the current key must not
          // be applied as raw bytes or block the note from opening.
          console.warn(`[collab] failed to decrypt pending draft for note ${this.noteId}`, err)
          this.resolveLocalState()
          return
        }
      }
      if (this.destroyed) return
      Y.applyUpdate(this.doc, state, REMOTE_ORIGIN)
      if (queue.byteLength > 0) {
        this.queued.push(queue)
        this.queuedBytes += queue.byteLength
        this.syncPendingWrites()
        this.scheduleFlush(this.flushMs())
      }
    }
    this.resolveLocalState()
  }

  /**
   * Writes the durable draft: the document (so it can be shown offline) and the
   * unacknowledged queue (so it can be sent again). Nothing to protect when
   * nothing is unacknowledged — the server already has it.
   */
  private async persistNow(): Promise<void> {
    const unsent = this.unacked()
    if (!this.pending || !this.fs || unsent.length === 0) return
    const queue = unsent.length === 1 ? unsent[0] : Y.mergeUpdates(unsent)
    const state = Y.encodeStateAsUpdate(this.doc)
    // Asked once per page, at the first save: without it the browser may drop
    // this very record under storage pressure (`docs/prepaid-usage-model.md` §4.1).
    void requestPersistentStorage().then((answer) => {
      if (!this.destroyed) this.setStatus({ storagePersisted: answer === 'granted' })
    })
    try {
      const sealedState = this.cipher ? await this.cipher.sealPendingState(state) : state
      const sealedQueue =
        this.cipher && queue.byteLength > 0 ? await this.cipher.sealPendingQueue(queue) : queue
      await this.pending.write(this.noteId, {
        state: sealedState,
        queue: sealedQueue,
        savedAt: Date.now(),
      })
    } catch {
      // Private mode, a full quota, a blocked upgrade: the queue still lives in
      // memory and the flush is still armed.
    }
  }

  private schedulePersist(): void {
    if (!this.pending || this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.persistNow()
    }, PERSIST_MS)
  }

  /** The server confirmed the queue: the durable copy is stale, drop it. */
  private async clearPending(): Promise<void> {
    if (!this.pending) return
    try {
      await this.pending.clear(this.noteId)
    } catch {
      // Nothing to clear, or nothing we can do about it.
    }
  }

  /**
   * A dropped socket is not a broken note: it is queued work, and the words
   * must say so instead of showing a red dot with a raw SDK message. A plan
   * wall is the same idea one step further: the note is fine, the account is
   * at a limit, and the shell explains it (`docs/prepaid-usage-model.md` §4).
   */
  private setTransportError(err: unknown) {
    const failure = classifyTransportError(err)
    this.setStatus({
      connected: failure.offline ? false : this.status.connected,
      offline: failure.offline || Boolean(this.status.offline),
      error: failure.error,
      quotaState: failure.quotaState,
      renewsAt: failure.renewsAt ?? null,
    })
  }

  private handleLocalUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN || this.destroyed) return
    // Same-browser lane first: it is a postMessage, not a write, so it costs
    // nothing and does not need the flush window. REMOTE_ORIGIN on the other
    // side stops the receiver from echoing it back or writing it twice.
    this.channel?.post({
      noteId: this.noteId,
      clientId: this.doc.clientID,
      data: bytesToBase64(update),
    })
    this.queued.push(update)
    this.queuedBytes += update.byteLength
    this.syncPendingWrites()
    // The durable copy trails the flush: while the connection is healthy the
    // queue empties within one `FLUSH_MS` and this timer never fires.
    this.schedulePersist()
    // Trailing throttle: the first edit arms the timer, later edits join it.
    // While a rejection holds the queue, arming it would only burn timers.
    this.scheduleFlush(this.flushMs())
  }

  /** Sent and queued together: what the server has not acknowledged yet. */
  private syncPendingWrites(): void {
    this.setStatus({ pendingWrites: this.queued.length + this.pendingBatches.length })
  }

  /**
   * Every update the server has not acknowledged, oldest first: batches waiting
   * for a retry, then the ones not yet turned into a batch. The durable draft
   * merges this list, or a failed write would vanish from disk the moment it
   * left `queued` for a retry.
   */
  private unacked(): Uint8Array[] {
    return [...this.pendingBatches.map((batch) => batch.bytes), ...this.queued]
  }

  /**
   * Trailing throttle: the first edit arms the timer, later edits join it. The
   * delay is a parameter because a retry waits out a backoff, not `FLUSH_MS`.
   */
  private scheduleFlush(delay: number): void {
    if (this.destroyed || this.halted || this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flush()
    }, delay)
  }

  private async flush(): Promise<void> {
    if (!this.fs || this.halted) return
    if (this.inflight >= MAX_INFLIGHT) {
      // Backpressure: retry shortly instead of piling writes up.
      this.scheduleFlush(this.flushMs())
      return
    }

    // A batch that already failed goes first, with the ids it was built with.
    const batch = this.pendingBatches.shift() ?? (await this.takeQueuedBatch())
    if (!batch) return

    this.inflight++
    try {
      await this.send(batch)
      this.attempt = 0
      this.stats.blocksWritten++
      this.stats.bytesWritten += batch.bytes.byteLength
      this.logBytes += batch.data.length
      // A write that lands is proof the wall is gone (top-up, renewal, a louder
      // signal from the proxy than any client-side guess).
      this.setStatus({ error: null, quotaState: undefined, renewsAt: null })
      // Acknowledged: the durable draft is exactly what must not come back.
      // Edits that arrived during the write keep it alive instead.
      if (this.queued.length === 0 && this.pendingBatches.length === 0) void this.clearPending()
      else this.schedulePersist()
    } catch (err) {
      // The batch is never dropped: the text is the user's. It keeps its `opId`,
      // so a write that committed before its answer was lost is not charged
      // twice, and its `jid`, so a retry cannot collide with a newer batch.
      this.pendingBatches.unshift(batch)
      // The retry keeps the only in-memory copy, so the durable draft has to
      // catch up: on disk it is a reload away from being sent again.
      this.schedulePersist()
      if (isRetryable(err)) {
        this.attempt++
        this.setTransportError(err)
      } else {
        this.halt(err)
      }
    } finally {
      this.inflight--
      this.syncPendingWrites()
    }

    if (this.halted) return
    if (this.pendingBatches.length > 0) this.scheduleFlush(backoffDelay(this.attempt))
    else if (this.queued.length > 0) this.scheduleFlush(this.flushMs())
    void this.maybeCompact()
  }

  /**
   * Turns the queued updates into one batch. The ids are allocated here, once:
   * allocating them per attempt is what let two concurrent failures collide on
   * a `jid` (the rollback handed the same number out twice) and what made a
   * retry after a timeout look like a brand-new operation to the proxy.
   */
  private async takeQueuedBatch(): Promise<OutgoingBatch | null> {
    if (this.queued.length === 0) return null
    const merged = this.queued.length === 1 ? this.queued[0] : Y.mergeUpdates(this.queued)
    const payload = this.cipher ? await this.cipher.sealUpdate(merged) : merged
    const data = bytesToBase64(payload)
    this.queued = []
    this.queuedBytes = 0

    if (data.length > MAX_BLOCK_CHARS) {
      // Cannot split a Yjs update; surface it instead of silently losing text.
      this.setStatus({
        error: t('error.updateTooLarge', { kb: Math.round(payload.byteLength / 1024) }),
      })
      // Nothing can ever send it: keeping it on disk would replay the failure
      // on every open.
      void this.clearPending()
      this.syncPendingWrites()
      return null
    }

    return {
      opId: newOpId(),
      jid: this.nextJid++,
      // For encrypted notes `payload` is ciphertext, so the hash never reveals plaintext.
      hash: await sha256Hex(payload),
      bytes: payload,
      data,
    }
  }

  private async send(batch: OutgoingBatch): Promise<void> {
    const block = {
      v: BLOCK_VERSION,
      jid: batch.jid,
      hash: batch.hash,
      bytes: batch.bytes.byteLength,
      data: batch.data,
      clientId: this.doc.clientID,
    }
    if (proxyEnabled) {
      // El proxy es el único escritor: resuelve ACL, cuota y saldo, y debita
      // en la misma transacción (docs/prepaid-usage-model.md §3.6).
      const receipt = await postBlock(this.noteId, block, batch.opId)
      // El bloque llega por el listener con el id del opId: registrarlo ya
      // evita aplicarlo dos veces y deja que la compactación lo pode.
      this.appliedIds.add(receipt.id)
      return
    }
    const ref = await addDoc(collection(this.fs!, 'notes', this.noteId, 'updates'), {
      ...block,
      createdAt: serverTimestamp(),
    })
    // Our own block arrives through the listener; record it so compaction can
    // prune it and the document is not applied twice.
    this.appliedIds.add(ref.id)
  }

  /**
   * A rejection that asking again cannot fix. The batch stays queued, but
   * nothing is sent until `retry()` — after a top-up, a quota renewal or a
   * permission fix. This is what stops the retry-every-throttle hammer on
   * `402`/`403`.
   */
  private halt(err: unknown): void {
    const failure = classifyTransportError(err)
    const message = failure.error ?? (err instanceof Error ? err.message : String(err))
    this.halted = message
    // The wall travels with the reason: the shell names which limit it is and,
    // for the daily one, when it lifts (`docs/prepaid-usage-model.md` §4).
    this.setStatus({
      error: message,
      quotaState: failure.quotaState,
      renewsAt: failure.renewsAt ?? null,
    })
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    // Only the daily quota lifts by itself; a balance needs a top-up and the
    // storage stock needs an export, both of which come through the shell. The
    // instant travels on the rejection, so the retry lands on the server's day
    // rollover instead of a client-side guess.
    if (failure.quotaState === 'free-exhausted') this.armRollover(failure.renewsAt ?? null)
  }

  /**
   * The daily wall names the instant it lifts; retry then, not on every tick.
   * With no usable instant — or one already in the past, which is a stale copy
   * of an allowance — the next 00:00 UTC is the same promise, and a `renewsAt`
   * far ahead never parks the queue for longer than the day it bills for.
   */
  private armRollover(renewsAt: string | null): void {
    if (this.haltTimer || this.destroyed) return
    const parsed = renewsAt ? Date.parse(renewsAt) : Number.NaN
    // A second of slack, so the retry lands after the server's day rolled over.
    const fromRenewal = Number.isNaN(parsed) ? 0 : parsed + 1_000 - Date.now()
    const delay = Math.min(fromRenewal > 0 ? fromRenewal : msUntilUtcMidnight(), MAX_WALL_WAIT)
    this.haltTimer = setTimeout(() => {
      this.haltTimer = null
      this.retry()
    }, delay)
  }

  /**
   * Explicit retry: after a top-up, when the quota renews, or once write access
   * is back. Automatic flushing stays paused until then.
   */
  retry(): void {
    if (this.destroyed) return
    this.halted = null
    this.attempt = 0
    if (this.haltTimer) {
      clearTimeout(this.haltTimer)
      this.haltTimer = null
    }
    // The wall is the thing being retried, so the status stops claiming it.
    this.setStatus({ error: null, quotaState: undefined, renewsAt: null })
    void this.flush()
  }

  private async applyBlock(block: BlockDoc): Promise<void> {
    if (this.appliedIds.has(block.id)) return
    let bytes: Uint8Array
    try {
      bytes = base64ToBytes(block.data)
    } catch {
      this.stats.rejectedBlocks++
      this.setStatus({ error: t('error.corruptBlockFromPeer') })
      return
    }

    if (block.hash) {
      const expected = await sha256Hex(bytes)
      if (expected !== block.hash) {
        // Tampered or truncated block: refuse it, keep the rest flowing.
        this.stats.rejectedBlocks++
        this.setStatus({ error: t('error.blockHashMismatch') })
        return
      }
    }

    // Already applied by another path (own write, manifest snapshot).
    if (this.appliedIds.has(block.id)) return
    let update = bytes
    if (this.cipher) {
      try {
        update = await this.cipher.openUpdate(bytes)
      } catch {
        this.stats.rejectedBlocks++
        this.setStatus({ error: t('error.corruptBlockFromPeer') })
        return
      }
    }
    if (this.appliedIds.has(block.id)) return
    Y.applyUpdate(this.doc, update, REMOTE_ORIGIN)
    this.appliedIds.add(block.id)
    this.logBytes += block.data.length
    this.stats.blocksApplied++
    this.stats.bytesApplied += bytes.byteLength
    this.setStatus({ updateCount: this.appliedIds.size })
  }

  private async applySnapshot(update: Uint8Array): Promise<void> {
    let plain = update
    if (this.cipher) {
      try {
        plain = await this.cipher.openSnapshot(update)
      } catch {
        this.stats.rejectedBlocks++
        this.setStatus({ error: t('error.corruptBlockFromPeer') })
        return
      }
    }
    if (this.destroyed) return
    Y.applyUpdate(this.doc, plain, REMOTE_ORIGIN)
    this.stats.bytesApplied += update.byteLength
  }

  /** v1 notes kept their compacted state in `collab/state`. Asked once. */
  private async applyLegacyState(): Promise<void> {
    if (!this.fs || this.legacyChecked) return
    this.legacyChecked = true
    try {
      const snap = await getDoc(doc(this.fs, 'notes', this.noteId, 'collab', 'state'))
      const state = snap.data()?.state
      if (typeof state === 'string' && state) {
        this.applySnapshot(base64ToBytes(state))
      }
    } catch {
      // A note that never used the v1 schema simply has no such document.
    }
  }

  private async maybeCompact(): Promise<void> {
    if (!this.fs || this.compacting || this.destroyed) return
    if (this.mode === 'free') return
    if (!this.hydrated) return

    const tooManyBlocks = this.appliedIds.size >= COMPACT_MIN_BLOCKS
    const tooBig = this.logBytes >= COMPACT_MIN_BYTES
    const idleLongEnough = Date.now() - this.lastCompactAt >= COMPACT_IDLE_MS
    if (!tooManyBlocks && !tooBig && !(idleLongEnough && this.appliedIds.size > 0)) return

    this.compacting = true
    const prune = [...this.appliedIds]
    const rawSnapshot = Y.encodeStateAsUpdate(this.doc)
    const snapshot = this.cipher ? await this.cipher.sealSnapshot(rawSnapshot) : rawSnapshot
    const manifest = {
      epoch: BLOCK_VERSION,
      snapshot: bytesToBase64(snapshot),
      // Encrypted notes send an empty stateVector so edit counts stay hidden.
      stateVector: this.cipher ? '' : bytesToBase64(Y.encodeStateVector(this.doc)),
      jid: this.maxJid,
      bytes: snapshot.byteLength,
      clientId: this.doc.clientID,
    }
    try {
      if (proxyEnabled) {
        // El proxy escribe el manifest y borra los bloques en una transacción,
        // cobrando los borrados (E5). Mismo límite de 400 por mensaje.
        for (let i = 0; i < prune.length; i += 400) {
          const chunk = prune.slice(i, i + 400)
          await postCompact(this.noteId, { blockIds: chunk, manifest }, newOpId())
          this.stats.manifestWrites++
          this.stats.blocksDeleted += chunk.length
        }
      } else {
        await setDoc(doc(this.fs, 'notes', this.noteId, 'collab', 'manifest'), {
          ...manifest,
          updatedAt: serverTimestamp(),
        })
        this.stats.manifestWrites++

        // Prune exactly the ids folded into the snapshot: a block written while
        // we were compacting is not in that list, so it can never be dropped.
        for (let i = 0; i < prune.length; i += 400) {
          const batch = writeBatch(this.fs)
          const chunk = prune.slice(i, i + 400)
          chunk.forEach((id) => {
            batch.delete(doc(this.fs!, 'notes', this.noteId, 'updates', id))
          })
          await batch.commit()
          this.stats.blocksDeleted += chunk.length
        }
      }

      // Drop the v1 snapshot once its content is folded into the manifest.
      await deleteDoc(doc(this.fs, 'notes', this.noteId, 'collab', 'state')).catch(() => undefined)

      prune.forEach((id) => this.appliedIds.delete(id))
      this.logBytes = 0
      this.lastCompactAt = Date.now()
      this.stats.compactions++
      this.setStatus({ updateCount: this.appliedIds.size, error: null })
    } catch (err) {
      this.setTransportError(err)
    } finally {
      this.compacting = false
    }
  }

  /** Test/debug helper: force a compaction check. */
  async compactNow(): Promise<void> {
    this.lastCompactAt = 0
    await this.maybeCompact()
  }

  destroy(): void {
    // Before the document goes: the durable draft has to exist even if the last
    // flush never completes. `persistNow` encodes synchronously, so the write is
    // already started when this returns.
    const draft = this.unacked().length > 0 ? this.persistNow() : null
    this.destroyed = true
    this.channel?.close()
    this.channel = null
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline)
      window.removeEventListener('offline', this.handleOffline)
      window.removeEventListener('pagehide', this.handlePageHide)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.haltTimer) {
      clearTimeout(this.haltTimer)
      this.haltTimer = null
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    // Flushed after the draft lands: a write that finished after the delete
    // would leave a record of text the server already has.
    if (draft) void draft.then(() => this.flush())
    else if (this.queued.length > 0 || this.pendingBatches.length > 0) void this.flush()
    this.doc.off('update', this.handleLocalUpdate)
    this.unsubs.forEach((unsub) => unsub())
    this.unsubs = []
    this.listeners.clear()
  }
}
