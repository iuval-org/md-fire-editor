// Billing + authorization core of the FireMD proxy.
//
// Pure logic: no SDK, no HTTP, no clock of its own. Everything it needs to read
// or write goes through the transaction interface (`tx.get` / `tx.set`), so the
// same code runs against Firestore (Cloud Run) and against an in-memory store
// (tests). See docs/prepaid-usage-model.md §3.6 for the decision order.
//
// Decision order of every operation:
//   1. ACL      ¿puede este uid escribir esta nota?
//   2. Pagador  dueño del documento (D7), no el remitente
//   3. Idempotencia  ¿opId ya aplicado? → responder ok sin cobrar
//   4. Suscripción  plan activo del pagador → aplicar sin cuota ni débito (D15)
//   5. Cuota    humanOps + costo ≤ cuota gratuita → aplicar y no debitar
//   6. Saldo    balanceUsd ≥ costo → aplicar, debitar y escribir el libro
//   7. Ninguno  rechazar con un estado explícito, sin escribir nada
//
// El gasto humano se atribuye al equipo cuando el pagador es el dueño de uno
// (D14): el libro y el recibo llevan `teamId`, y el saldo sigue siendo uno solo.

import { attributedTeamId } from './teams.mjs'
import {
  describeSubscription,
  subscriptionActiveAt,
  subscribedFromClaim,
} from './subscription.mjs'
import {
  kindForSource,
  normalizeSource,
  recordAccountActivity,
  recordQuotaWallHit,
} from './metrics.mjs'

/**
 * Cuota gratuita diaria de escritura humana (D6): la app web. La automatización
 * (CLI/MCP, escritorio y clientes sin marca) se frena en `FREE_AGENT_OPS`, que
 * no toca esta cuota.
 */
export const FREE_HUMAN_OPS = 6000
/** Tope diario de operaciones de automatización. Espejo de `FREE_TIER.agentOpsPerDay`. */
export const FREE_AGENT_OPS = 700
/** Vence a las 00:00 UTC. */
export const QUOTA_PERIOD = 'UTC-day'
/** 100 MB: es un stock, no un flujo. */
export const STORAGE_LIMIT_BYTES = 100 * 1024 * 1024
/**
 * El recibo de idempotencia (`proxyOps/{uid}_{opId}`) solo sirve mientras el
 * cliente puede reenviar el mismo mensaje: 7 días y lo borra el TTL de Firestore
 * (política declarada en `firestore.indexes.json`).
 */
export const PROXY_OP_TTL_DAYS = 7
/** Piso de compra: con el fee del MoR un pack de $1 deja 45 % neto. */
export const MIN_TOP_UP_USD = 5
/** Techo de una recarga suelta: corta el dedazo, no el uso real. */
export const MAX_TOP_UP_USD = 100
/** Saldo bajo: la UI avisa y la cuenta queda en estado `low`. */
export const LOW_BALANCE_USD = 1
/** Presets de la app; el usuario puede escribir cualquier monto en el rango. */
export const CREDIT_PACKS = [5, 20]
export const CREDIT_EXPIRY_MONTHS = 24

/** Precio publicado (docs/prepaid-usage-model.md §2.1), en USD por unidad. */
export const PRICES = {
  /** $0,50 / 100k escrituras */
  write: 0.5 / 100_000,
  /** $0,10 / 100k borrados */
  delete: 0.1 / 100_000,
  /** $0,30 / 100k lecturas entregadas. No se le cobran al usuario (D9). */
  read: 0.3 / 100_000,
}

/**
 * Escrituras que consume cada tipo de operación del canal caliente. Se cobra lo
 * que el proxy escribe de verdad: un bloque es su propio registro de
 * idempotencia (1); un guardado de body escribe body + nota + recibo (3, y no
 * los 2 del cliente, que no necesita recibo).
 */
export const OP_WRITES = {
  block: 1,
  body: 3,
  // Compactar escribe el manifest; cada bloque podado es un borrado aparte.
  compact: 1,
}

const MAX_BLOCK_BYTES = 500_000
const MAX_BLOCK_CHARS = 620_000
const BLOCK_HASH = /^[0-9a-f]{12}$/
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/

/** Días que una nota pasa en la papelera; el cliente muestra el mismo plazo. */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** Sentinela para borrar un campo en un `set` con merge. */
export const DELETE_FIELD = Symbol.for('firemd.delete-field')
/** Metadato no enumerable con el `updateTime` real del documento en Firestore. */
export const UPDATE_TIME = Symbol.for('firemd.update-time')

/** Firestore auto-ids (20 chars) and anything the clients mint: one plain segment. */
const NOTE_ID = /^[A-Za-z0-9_-]{1,128}$/

export const docPath = {
  note: (noteId) => `notes/${noteId}`,
  folder: (folderId) => `folders/${folderId}`,
  noteBody: (noteId) => `notes/${noteId}/body/main`,
  noteBlock: (noteId, opId) => `notes/${noteId}/updates/${opId}`,
  /** Subcolecciones: se vacían fuera de la transacción, son N documentos. */
  noteBlocks: (noteId) => `notes/${noteId}/updates`,
  notePresence: (noteId) => `notes/${noteId}/presence`,
  noteManifest: (noteId) => `notes/${noteId}/collab/manifest`,
  noteAttachment: (noteId, hash) => `notes/${noteId}/attachments/${hash}`,
  noteAttachments: (noteId) => `notes/${noteId}/attachments`,
  attachmentMeta: (ownerUid, hash) => `attachmentMeta/${ownerUid}_${hash}`,
  admin: (uid) => `admins/${uid}`,
  allowance: (uid) => `allowance/${uid}`,
  allowanceDay: (uid, day) => `allowance/${uid}/days/${day}`,
  usageDay: (uid, day) => `usage/${uid}/days/${day}`,
  credits: (uid) => `credits/${uid}`,
  ledger: (uid, entryId) => `credits/${uid}/ledger/${entryId}`,
  topup: (uid, id) => `credits/${uid}/topups/${id}`,
  proxyOp: (uid, opId) => `proxyOps/${uid}_${opId}`,
  payment: (provider, eventId) => `payments/${provider}_${eventId}`,
  /** Un equipo por dueño: el id es su uid (D14). */
  team: (ownerUid) => `teams/${ownerUid}`,
  /** Entitlement de la suscripción individual (D15). */
  profile: (uid) => `profiles/${uid}`,
  subscriptionEvent: (provider, eventId) => `subscriptionEvents/${provider}_${eventId}`,
  /** Analítica server-side agregada por día (sin PII ni contenido). */
  metricsDaily: (day) => `metricsDaily/${day}`,
  /** Último día activo/pago de cada cuenta: de acá salen MAU y cuentas pagas. */
  metricsAccounts: () => 'metricsAccounts',
  metricsAccount: (uid) => `metricsAccounts/${uid}`,
  metricsEvent: (eventId) => `metricsEvents/${eventId}`,
}

// ---------- tiempo y dinero ----------

/** Día calendario UTC: la cuota se renueva a las 00:00 UTC. */
export function dayKey(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

export function renewalAt(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
}

/** Micro-dólar es la unidad mínima: evita el drift de sumar flotantes. */
export function roundUsd(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6
}

/**
 * D3: el saldo vence a los 24 meses. Un `expiresAt` en el pasado no deja gastar
 * nada, pero el documento no se borra: el libro sigue explicando de dónde vino.
 * Un valor inválido no vence (la regla solo exige que sea string): un documento
 * roto no tiene que congelar la cuenta.
 */
export function creditsExpired(credits, now = new Date()) {
  const raw = credits?.expiresAt
  if (!raw) return false
  const expiry = raw instanceof Date ? raw : new Date(raw)
  if (Number.isNaN(expiry.getTime())) return false
  return expiry.getTime() <= now.getTime()
}

/** Saldo que se puede gastar hoy: 0 una vez vencido (D3). */
export function spendableUsd(credits, now = new Date()) {
  if (creditsExpired(credits, now)) return 0
  return Math.max(0, Number(credits?.balanceUsd ?? 0))
}

/** Vencimiento del recibo de idempotencia: ahora + `PROXY_OP_TTL_DAYS`. */
export function proxyOpExpiry(now = new Date()) {
  return new Date(now.getTime() + PROXY_OP_TTL_DAYS * 24 * 60 * 60 * 1000)
}

// ---------- ACL (espejo de src/lib/acl.ts) ----------

const RANK = { owner: 3, editor: 2, viewer: 1 }

export function roleOf(acl, uid) {
  if (!acl || !uid) return null
  return acl.roles?.[uid] ?? null
}

export function canReadAcl(acl, uid) {
  if (!acl || !uid) return false
  if ((RANK[roleOf(acl, uid)] ?? 0) >= 1) return true
  return acl.access === 'link-view' || acl.access === 'link-edit'
}

export function canWriteAcl(acl, uid) {
  if (!acl || !uid) return false
  if ((RANK[roleOf(acl, uid)] ?? 0) >= 2) return true
  return acl.access === 'link-edit'
}

/**
 * ACL efectiva de una nota: la de su carpeta cuando hereda (revocar la carpeta
 * corta el acceso en el acto), la propia cuando no.
 */
export function effectiveAcl(note, folder) {
  if (note?.aclSource === 'folder' && typeof note.folderId === 'string' && folder) return folder
  return note
}

/** D7: paga el dueño del documento, no quien escribe. */
export function payerOf(note) {
  return typeof note?.ownerId === 'string' ? note.ownerId : null
}

/**
 * ¿Está en la papelera? Una nota ahí es de solo lectura: lo que se escribiera se
 * iría con ella a los 30 días sin que nadie lo viera. Restaurarla la libera.
 */
export function inTrash(note) {
  return note?.deletedAt != null
}

// ---------- cuota y saldo ----------

/**
 * Parte del costo que cae fuera de la cuota gratuita. Un op que cruza el tope
 * se cobra solo por la parte que cruza.
 */
export function chargeFor({ humanOps = 0, writes = 0, deletes = 0, quota = FREE_HUMAN_OPS } = {}) {
  const freeLeft = Math.max(0, quota - Math.max(0, humanOps))
  const chargeableWrites = Math.max(0, Math.max(0, writes) - freeLeft)
  const chargeableDeletes = Math.max(
    0,
    Math.max(0, deletes) - Math.max(0, freeLeft - Math.max(0, writes))
  )
  const costUsd = roundUsd(
    chargeableWrites * PRICES.write + chargeableDeletes * PRICES.delete
  )
  return { chargeableWrites, chargeableDeletes, costUsd }
}

/**
 * Parte del costo que cae fuera de la cuota gratuita de agente (700/día).
 * Cada operación de agente consume 1 unidad del pool `agentOps` sin tocar
 * `humanOps`; una vez agotada la cuota, se cobran las escrituras/borrados
 * reales del saldo prepago.
 */
export function chargeForAgent({ agentOps = 0, writes = 0, deletes = 0, agentQuota = FREE_AGENT_OPS } = {}) {
  if (Math.max(0, agentOps) < Math.max(0, agentQuota)) {
    return { chargeableWrites: 0, chargeableDeletes: 0, costUsd: 0 }
  }
  const chargeableWrites = Math.max(0, writes)
  const chargeableDeletes = Math.max(0, deletes)
  const costUsd = roundUsd(
    chargeableWrites * PRICES.write + chargeableDeletes * PRICES.delete
  )
  return { chargeableWrites, chargeableDeletes, costUsd }
}

/**
 * Estado de la cuenta después de una operación. `paid` no está en la tabla del
 * documento de diseño (§4) porque ahí solo aparecen los estados que la UI
 * muestra con un aviso; se agrega para no mentir con `free` cuando ya se cobró.
 */
export function accountState({
  humanOps = 0,
  quota = FREE_HUMAN_OPS,
  agentOps = 0,
  agentQuota = FREE_AGENT_OPS,
  actor = 'human',
  balanceUsd = 0,
  totalToppedUpUsd = 0,
  admin = false,
  subscribed = false,
  emailVerified = true,
} = {}) {
  if (admin) return 'admin'
  if (actor === 'agent') {
    if (agentOps <= agentQuota) return 'free'
    if (balanceUsd <= 0) return totalToppedUpUsd > 0 ? 'pay-exhausted' : 'free-exhausted'
    if (balanceUsd < LOW_BALANCE_USD) return 'low'
    return 'paid'
  }
  if (subscribed) return 'subscribed'
  if (!emailVerified && balanceUsd <= 0) return 'email-unverified'
  if (humanOps <= quota) return 'free'
  if (balanceUsd <= 0) return totalToppedUpUsd > 0 ? 'pay-exhausted' : 'free-exhausted'
  if (balanceUsd < LOW_BALANCE_USD) return 'low'
  return 'paid'
}

/**
 * Modo de colaboración (D1): tiempo real pago (`live`) para cuentas admin,
 * suscriptas o con saldo; liviano (`free`) para el resto.
 */
export function collabMode({ admin = false, subscribed = false, balanceUsd = 0 } = {}) {
  return admin || subscribed || balanceUsd > 0 ? 'live' : 'free'
}

/**
 * Escritura humana contada hoy. `opsUsed` es el nombre viejo del mismo campo
 * (el proxy solo cuenta escritura humana), así que un bucket escrito antes del
 * split de cuotas se sigue leyendo sin migración.
 */
function humanOpsOf(allowanceDay) {
  return Math.max(0, Number(allowanceDay?.humanOps ?? allowanceDay?.opsUsed ?? 0))
}

function agentOpsOf(allowanceDay) {
  return Math.max(0, Number(allowanceDay?.agentOps ?? 0))
}

export function allowanceOf(
  day,
  {
    humanOps = 0,
    agentOps = 0,
    writes = 0,
    deletes = 0,
    quota = FREE_HUMAN_OPS,
    agentQuota = FREE_AGENT_OPS,
    now = new Date(),
  } = {}
) {
  return {
    day,
    humanOps,
    // Alias histórico: el proxy solo cuenta escritura humana, así que `opsUsed`
    // y `humanOps` son el mismo número. Se mantiene para clientes cacheados.
    opsUsed: humanOps,
    agentOps,
    writes,
    deletes,
    quota,
    remaining: Math.max(0, quota - humanOps),
    agentQuota,
    agentRemaining: Math.max(0, agentQuota - agentOps),
    renewsAt: renewalAt(now).toISOString(),
  }
}

// ---------- validación del payload ----------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Base64 shape of an `fmd1` envelope header:
 *   version(1)=0x01 | flags(1)∈{0,1} | keyIdLen(1)∈[1..255] | keyId | nonce(12) | ciphertext+tag(>=16)
 * Mirror of `isFmd1` in `firestore.rules`.
 */
const FMD1_ENVELOPE = /^AQ[A-H][A-Za-z0-9+/]+={0,2}$/
const MIN_FMD1_CHARS = 44
/** Encrypted title + tags envelope cap; mirror of `validEncryptedMeta` in `firestore.rules`. */
export const MAX_ENCRYPTED_META_CHARS = 8_192

export function isFmd1Envelope(value) {
  return (
    typeof value === 'string' &&
    value.length >= MIN_FMD1_CHARS &&
    FMD1_ENVELOPE.test(value)
  )
}

export function isEncryptedNote(note) {
  return isPlainObject(note?.encryption) && note.encryption.v === 1
}

/**
 * Un bloque del log Yjs: mismo envoltorio que valida `firestore.rules`, pero
 * acá se valida antes de cobrar, para no debitar un mensaje que no se aplica.
 */
export function validBlock(block, { encrypted = false } = {}) {
  if (!isPlainObject(block)) return 'invalid-block'
  const { v, jid, hash, bytes, data, clientId } = block
  if (v !== 1) return 'invalid-version'
  if (!Number.isInteger(jid) || jid <= 0) return 'invalid-jid'
  if (typeof hash !== 'string' || !BLOCK_HASH.test(hash)) return 'invalid-hash'
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_BLOCK_BYTES) return 'invalid-bytes'
  if (typeof data !== 'string' || !data || data.length > MAX_BLOCK_CHARS) return 'invalid-data'
  if (encrypted && !isFmd1Envelope(data)) return 'invalid-encrypted-data'
  if (!Number.isInteger(clientId)) return 'invalid-client-id'
  return null
}

/**
 * Techo duro del cuerpo: el mismo que valida `firestore.rules` (`markdown.size()
 * <= 600000`). Un canvas guarda JSON Canvas en el mismo campo y no se puede
 * recortar, así que el cliente puede pedir hasta acá — nunca más.
 */
export const HARD_MAX_MARKDOWN = 600_000
/** Lo que guarda una nota normal: el cliente corta acá y solo un canvas sube. */
export const DEFAULT_MAX_MARKDOWN = 250_000
/** Espejo de `firestore.rules` (`d.title.size() <= 300`) y de README §validaciones. */
export const MAX_TITLE_CHARS = 300
/** Espejo del cliente (`src/lib/tags.ts`): 30 tags de 50 caracteres. */
const MAX_TAGS = 30
const MAX_TAG_CHARS = 50

/**
 * Valida el body antes de cobrar. El proxy escribe con el Admin SDK, que se
 * saltea `firestore.rules`: estos topes son la única frontera real.
 */
export function validBody(body, { encrypted = false } = {}) {
  if (!isPlainObject(body)) return 'invalid-body'
  if (typeof body.markdown !== 'string') return 'invalid-markdown'
  // `maxChars` solo puede *bajar* el techo: sin el clamp, cualquier llamador
  // mandaba `maxChars: 9.999.999` y escribía hasta MAX_BODY_BYTES (1 MiB) en
  // lugar de los 250.000 por defecto.
  // For encrypted notes the plaintext length cap lives on the client; the
  // proxy enforces the ciphertext hard cap (600,000 chars) and the envelope shape.
  const requested =
    Number.isInteger(body.maxChars) && body.maxChars > 0 ? body.maxChars : DEFAULT_MAX_MARKDOWN
  const max = encrypted ? HARD_MAX_MARKDOWN : Math.min(requested, HARD_MAX_MARKDOWN)
  if (body.markdown.length > max) return 'invalid-markdown-length'
  if (encrypted) {
    if (!isFmd1Envelope(body.markdown)) return 'invalid-encrypted-markdown'
    if (body.title !== undefined && body.title !== '') return 'plaintext-title-forbidden'
    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.length > 0)) {
      return 'plaintext-tags-forbidden'
    }
  } else {
    if (
      body.title !== undefined &&
      (typeof body.title !== 'string' || body.title.length > MAX_TITLE_CHARS)
    ) {
      return 'invalid-title'
    }
    // Los tags se validan por forma (lista acotada), igual que las reglas: el
    // contenido lo sanea el cliente y las etiquetas de Obsidian aceptan unicode
    // y mayúsculas, así que un `[a-z0-9/_-]` acá rechazaría tags válidas.
    if (body.tags !== undefined) {
      if (!Array.isArray(body.tags) || body.tags.length > MAX_TAGS) return 'invalid-tags'
      if (body.tags.some((tag) => typeof tag !== 'string' || tag.length > MAX_TAG_CHARS)) {
        return 'invalid-tags'
      }
    }
  }
  if (
    body.encryptedMeta !== undefined &&
    (!isFmd1Envelope(body.encryptedMeta) || body.encryptedMeta.length > MAX_ENCRYPTED_META_CHARS)
  ) {
    return 'invalid-encrypted-meta'
  }
  if (body.version !== undefined && !Number.isInteger(body.version)) return 'invalid-version'
  // Precondición del push del escritorio (docs/proxy.md §2) y CAS de agentes:
  // la versión que el cliente leyó antes de escribir. Opcional, así el cliente web no cambia.
  if (
    body.expectedVersion !== undefined &&
    (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 0)
  ) {
    return 'invalid-expected-version'
  }
  if (
    body.expectedUpdateTime !== undefined &&
    (typeof body.expectedUpdateTime !== 'string' ||
      !body.expectedUpdateTime ||
      body.expectedUpdateTime.length > 64)
  ) {
    return 'invalid-expected-update-time'
  }
  return null
}

function parseTimestamp(value) {
  if (!value) return null
  if (typeof value === 'object' && typeof value.seconds === 'number' && typeof value.nanoseconds === 'number') {
    return { seconds: value.seconds, nanoseconds: value.nanoseconds, exactNanos: true }
  }
  if (value instanceof Date) {
    const ms = value.getTime()
    if (Number.isNaN(ms)) return null
    return { seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1_000_000, exactNanos: false }
  }
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value)
    if (!match) return null
    const baseMs = Date.parse(`${match[1]}${match[3]}`)
    if (Number.isNaN(baseMs)) return null
    const frac = (match[2] ?? '').slice(0, 9).padEnd(9, '0')
    return {
      seconds: Math.floor(baseMs / 1000),
      nanoseconds: Number(frac),
      exactNanos: (match[2]?.length ?? 0) > 3,
    }
  }
  return null
}

function sameTimestamp(expected, actual) {
  const a = parseTimestamp(expected)
  const b = parseTimestamp(actual)
  if (!a || !b) return false
  if (a.seconds !== b.seconds) return false
  if (a.exactNanos && b.exactNanos) return a.nanoseconds === b.nanoseconds
  return Math.floor(a.nanoseconds / 1_000_000) === Math.floor(b.nanoseconds / 1_000_000)
}

const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Máximo de borrados por transacción: 400 deja lugar al manifest y al recibo. */
export const MAX_COMPACT_BLOCKS = 400

/**
 * Compactación server-side (E5): el cliente manda el snapshot ya aplicado y los
 * ids que quedaron plegados en él. Solo se borran esos ids, así que un bloque
 * escrito mientras se compactaba no se pierde nunca.
 */
export function validCompact(payload, { encrypted = false } = {}) {
  if (!isPlainObject(payload)) return 'invalid-compact'
  const ids = payload.blockIds
  if (!Array.isArray(ids) || ids.length === 0) return 'invalid-block-ids'
  if (ids.length > MAX_COMPACT_BLOCKS) return 'too-many-block-ids'
  if (ids.some((id) => typeof id !== 'string' || !DOC_ID.test(id))) return 'invalid-block-id'
  const m = payload.manifest
  if (!isPlainObject(m)) return 'invalid-manifest'
  if (m.epoch !== 1) return 'invalid-epoch'
  if (typeof m.snapshot !== 'string' || !m.snapshot || m.snapshot.length > 900_000) {
    return 'invalid-snapshot'
  }
  if (encrypted && !isFmd1Envelope(m.snapshot)) return 'invalid-encrypted-snapshot'
  if (typeof m.stateVector !== 'string' || (!encrypted && !m.stateVector) || m.stateVector.length > 4096) {
    return 'invalid-state-vector'
  }
  if (!Number.isInteger(m.jid) || m.jid < 0) return 'invalid-jid'
  if (!Number.isInteger(m.bytes) || m.bytes < 0) return 'invalid-bytes'
  if (!Number.isInteger(m.clientId)) return 'invalid-client-id'
  return null
}

/**
 * El stock de storage se mide en bytes UTF-8 del markdown, no en caracteres: un
 * acento ocupa dos y el precio publicado es por byte. La reconciliación
 * (`scripts/reconcile-storage.mjs`) tiene que sumar con la misma regla.
 */
export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

function failure(status, error, extra) {
  return { ok: false, status, error, ...extra }
}

async function isAdminUid(tx, uid) {
  if (!uid) return false
  return (await tx.get(docPath.admin(uid))) != null
}

/**
 * ¿La suscripción del pagador cubre estas operaciones humanas? (D15)
 *
 * Camino rápido: el remitente es el pagador (escribe en su propia nota) y el
 * claim del token ya verificado dice hasta cuándo llega el período — cero
 * lecturas extra, que es justo lo que el hot path no puede pagar. Invitado
 * escribiendo en nota ajena: paga el dueño (D7), así que se lee su entitlement
 * una vez; eso pasa en colaboración, no en el camino propio.
 *
 * El techo antiabuso no rechaza: por encima del límite la operación deja de
 * estar cubierta y se cobra con la cuota y el saldo como cualquier otra.
 */
async function subscriptionCovers(tx, { senderUid, payerUid, claims, now, limiter }) {
  if (!payerUid) return false
  const covered =
    senderUid === payerUid
      ? subscribedFromClaim(claims, now)
      : subscriptionActiveAt((await tx.get(docPath.profile(payerUid)))?.subscription, now)
  if (!covered) return false
  if (limiter && !limiter.allow(payerUid)) return false
  return true
}

/**
 * Estado de la **cuenta** para la analítica. Una operación de agente se cobra
 * sin mirar el plan (D15), pero el dueño sigue siendo suscriptor: sin esto, su
 * CLI lo anotaría como cuenta gratuita del día. No consume techo antiabuso.
 */
async function metricState(tx, { isAgent, state, senderUid, payerUid, claims, now }) {
  if (!isAgent) return state
  const covered = await subscriptionCovers(tx, { senderUid, payerUid, claims, now, limiter: null })
  return covered ? 'subscribed' : state
}

/**
 * Un 402 revierte la transacción principal: registramos el muro aparte para no
 * perder el evento de analítica. Un fallo acá nunca cambia la respuesta de una
 * operación ya decidida, pero queda en el log.
 */
async function recordOutcome(store, { wallEvent, activity, now }) {
  const metric = wallEvent
    ? recordQuotaWallHit(store, { ...wallEvent, now })
    : activity
      ? recordAccountActivity(store, { ...activity, now })
      : null
  await metric?.catch((error) => console.warn(`metrics: ${error?.message ?? error}`))
}

// ---------- la operación ----------

/**
 * Identidad de agente verificada por el servidor. Los claims del ID token
 * (`claims.agent === true` o proveedor `anonymous`) mandan sobre cualquier
 * header o campo del payload. Fuera de eso, solo `actor: 'human'` (la marca de
 * la app web) es humano: `'agent'` y `'undeclared'` (cliente sin marca, incluido
 * el push de escritorio, D16) van al pool de agente y no usan el plan.
 */
export function isAgentIdentity({ actor = 'human', claims = null } = {}) {
  return (
    actor !== 'human' ||
    claims?.agent === true ||
    claims?.firebase?.sign_in_provider === 'anonymous'
  )
}

/**
 * Ejecuta (y cobra) una operación sobre una nota, dentro de una única
 * transacción: si el cobro se rechaza, la escritura no ocurre.
 */
export async function executeNoteOperation(store, input) {
  const {
    senderUid,
    noteId,
    kind,
    opId,
    payload = {},
    now = new Date(),
    quota = FREE_HUMAN_OPS,
    agentQuota = FREE_AGENT_OPS,
    /** `'human'` (app web), `'agent'` (CLI/MCP) o `'undeclared'`; ver `isAgentIdentity`. */
    actor = 'human',
    /** Claims del ID token ya verificado (trae el entitlement de la suscripción). */
    claims = null,
    /** Techo antiabuso de las operaciones cubiertas por el plan (D15). */
    subscriptionLimiter = null,
    /** Origen del evento para analítica (`web | cli | mcp | desktop`). */
    source = 'web',
    /** Anti-abuse gate (§6): unverified accounts cannot claim free daily quota. */
    emailVerified = false,
  } = input ?? {}

  if (!senderUid) return failure(401, 'unauthenticated')
  if (typeof noteId !== 'string' || !noteId) return failure(400, 'missing-note')
  // The id becomes a Firestore path segment and the Admin SDK skips the rules,
  // so a decoded `%2F` must never turn `notes/{id}` into a deeper document.
  if (!NOTE_ID.test(noteId)) return failure(400, 'invalid-note')
  if (!(kind in OP_WRITES)) return failure(400, 'unknown-kind')
  if (typeof opId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(opId)) {
    return failure(400, 'invalid-op-id')
  }
  const preInvalid =
    kind === 'block' ? validBlock(payload) : kind === 'body' ? validBody(payload) : validCompact(payload)
  const deferToEncryptedCheck =
    (kind === 'compact' &&
      preInvalid === 'invalid-state-vector' &&
      payload?.manifest?.stateVector === '') ||
    (kind === 'body' &&
      preInvalid === 'invalid-markdown-length' &&
      isFmd1Envelope(payload?.markdown) &&
      payload.markdown.length <= HARD_MAX_MARKDOWN)
  if (preInvalid && !deferToEncryptedCheck) return failure(400, preInvalid)

  const day = dayKey(now)
  if (!DAY.test(day)) return failure(500, 'invalid-day')
  const isAgent = isAgentIdentity({ actor, claims })
  const effectiveActor = isAgent ? 'agent' : 'human'
  const metricSource = normalizeSource(source)
  // El muro es del pool que se cobró: una escritura sin marca (escritorio,
  // scripts) choca con el tope de agente aunque su origen no sea `cli`/`mcp`.
  const wallKind = isAgent ? 'agent' : kindForSource(metricSource)
  let wallEvent = null
  let activity = null

  const txResult = await store.runTransaction(async (tx) => {
    // Firestore reintenta el callback: lo que anotó un intento abortado no vale.
    wallEvent = null
    activity = null

    const note = await tx.get(docPath.note(noteId))
    if (!note) return failure(404, 'note-not-found')

    const folder =
      note.aclSource === 'folder' && typeof note.folderId === 'string'
        ? await tx.get(docPath.folder(note.folderId))
        : null
    const acl = effectiveAcl(note, folder)
    if (!canWriteAcl(acl, senderUid)) return failure(403, 'forbidden')

    // Refuse plaintext writes to an encrypted note before idempotency/billing
    // so a stale web bundle or old CLI can neither corrupt ciphertext nor charge.
    // Re-run deferred checks here too once `note.encryption` is known.
    const encrypted = isEncryptedNote(note)
    if (encrypted || deferToEncryptedCheck) {
      const checked =
        kind === 'block'
          ? validBlock(payload, { encrypted })
          : kind === 'body'
            ? validBody(payload, { encrypted })
            : validCompact(payload, { encrypted })
      if (checked) return failure(400, checked)
    }

    const payerUid = payerOf(note)
    if (!payerUid) return failure(409, 'note-without-owner')

    // 3. Idempotencia. Un bloque usa su opId como id del documento: si ya está,
    // el mensaje se reenvió y no se vuelve a cobrar.
    const blockPath = docPath.noteBlock(noteId, opId)
    const opPath = docPath.proxyOp(senderUid, opId)
    const previous = kind === 'block' ? await tx.get(blockPath) : await tx.get(opPath)
    if (previous) {
      const allowanceDay = await tx.get(docPath.allowanceDay(payerUid, day))
      const credits = (await tx.get(docPath.credits(payerUid))) ?? {}
      const admin = await isAdminUid(tx, senderUid)
      // Un reintento del mismo opId no gasta cupo del techo antiabuso.
      const subscribed =
        !admin &&
        !isAgent &&
        (await subscriptionCovers(tx, { senderUid, payerUid, claims, now, limiter: null }))
      const humanOps = humanOpsOf(allowanceDay)
      const agentOps = agentOpsOf(allowanceDay)
      const expired = creditsExpired(credits, now)
      const balanceUsd = roundUsd(spendableUsd(credits, now))
      return {
        ok: true,
        id: opId,
        kind,
        idempotent: true,
        chargeUsd: 0,
        balanceUsd,
        expired,
        subscribed,
        mode: collabMode({ admin, subscribed, balanceUsd: roundUsd(credits.balanceUsd ?? 0) }),
        state: accountState({
          humanOps,
          quota,
          agentOps,
          agentQuota,
          actor: effectiveActor,
          balanceUsd,
          totalToppedUpUsd: credits.totalToppedUpUsd ?? 0,
          admin,
          subscribed,
        }),
        allowance: allowanceOf(day, { humanOps, agentOps, quota, agentQuota, now }),
      }
    }

    // Después de la idempotencia: el reintento de algo ya aplicado devuelve su
    // recibo. `404` y no `409`: para el CLI y el escritorio ya instalados un 409
    // es una edición concurrente, y esta nota simplemente ya no está.
    if (inTrash(note)) return failure(404, 'note-trashed')

    // Compare-and-swap para escrituras de body (CLI/MCP y vault push) y
    // precondición del push del escritorio (docs/proxy.md §2): si la nota
    // cambió entre la lectura y este mensaje, se rechaza con 409 sin cobrar.
    // Va después de la idempotencia a propósito: un reintento del mismo `opId`
    // tiene que devolver su recibo, no un conflicto porque ya subió la versión.
    if (kind === 'body') {
      const currentVersion = Number(note.version ?? 0)
      if (payload.expectedVersion !== undefined && currentVersion !== payload.expectedVersion) {
        // El nombre del error es contrato con cada cliente, no clasificación: el
        // CLI/MCP se declara agente; el escritorio no, y lee `version`.
        if (actor === 'agent') {
          return failure(409, 'precondition-failed', { currentVersion })
        }
        return failure(409, 'version-conflict', { version: currentVersion })
      }
      // Fail closed: si el cliente pidió updateTime y el store no lo expone, no
      // se puede comprobar, así que se rechaza sin cobrar en vez de escribir.
      if (payload.expectedUpdateTime !== undefined) {
        if (note[UPDATE_TIME] === undefined || !sameTimestamp(payload.expectedUpdateTime, note[UPDATE_TIME])) {
          return failure(409, 'precondition-failed', { currentVersion })
        }
      }
    }

    const admin =
      (await isAdminUid(tx, senderUid)) || (await isAdminUid(tx, payerUid))
    // D15: el plan cubre solo la escritura humana (sin cuota ni saldo). Los
    // agentes siguen en su pool `agentOps` + prepago aun cuando el dueño tiene plan.
    const subscribed =
      !admin &&
      !isAgent &&
      (await subscriptionCovers(tx, { senderUid, payerUid, claims, now, limiter: subscriptionLimiter }))

    // 4-5. Cuota y saldo. El saldo se lee antes del muro de storage porque el
    // muro es de la cuenta sin saldo: una cuenta con saldo positivo escribe por
    // encima de los 100 MB (el stock es un stock, no un flujo). Un saldo vencido
    // (D3) cuenta como 0.
    const credits = (await tx.get(docPath.credits(payerUid))) ?? {}
    const teamId = attributedTeamId({ payerUid, credits })
    const expired = creditsExpired(credits, now)
    const balanceBefore = roundUsd(spendableUsd(credits, now))

    // Muro de almacenamiento: se rechaza la escritura que cruza, nunca se borra.
    let storageNow = 0
    let storageDelta = 0
    if (kind === 'body') {
      const previousBody = await tx.get(docPath.noteBody(noteId))
      const previousMarkdown = previousBody?.markdown ?? note.markdown ?? ''
      storageDelta =
        utf8Bytes(payload.markdown) - utf8Bytes(typeof previousMarkdown === 'string' ? previousMarkdown : '')
      const allowance = (await tx.get(docPath.allowance(payerUid))) ?? {}
      storageNow = Math.max(0, Number(allowance.storageBytes ?? 0))
      if (!admin && balanceBefore <= 0 && storageNow + storageDelta > STORAGE_LIMIT_BYTES) {
        wallEvent = {
          uid: payerUid,
          kind: wallKind,
          opsUsed: 0,
          source: metricSource,
          reason: 'storage-over',
          state: 'storage-over',
        }
        return failure(402, 'storage-over', {
          state: 'storage-over',
          storageBytes: storageNow,
          storageLimit: STORAGE_LIMIT_BYTES,
        })
      }
    }

    // Anti-abuse (§6): unverified/anonymous accounts cannot claim free daily
    // quota for their own documents. Writing to an owner-paid shared doc (D7,
    // senderUid !== payerUid) still uses the owner's quota/balance.
    const unverifiedSelf = senderUid === payerUid && !emailVerified
    const effectiveQuota = unverifiedSelf ? 0 : quota
    const writes = OP_WRITES[kind]
    const deletes = kind === 'compact' ? payload.blockIds.length : 0
    const allowanceDay = await tx.get(docPath.allowanceDay(payerUid, day))
    const humanOpsBefore = humanOpsOf(allowanceDay)
    const agentOpsBefore = agentOpsOf(allowanceDay)
    const charge = admin || subscribed
      ? { chargeableWrites: 0, chargeableDeletes: 0, costUsd: 0 }
      : isAgent
        ? chargeForAgent({ agentOps: agentOpsBefore, writes, deletes, agentQuota })
        : chargeFor({ humanOps: humanOpsBefore, writes, deletes, quota: effectiveQuota })

    if (charge.costUsd > 0 && balanceBefore < charge.costUsd) {
      if (unverifiedSelf) {
        return failure(403, 'email-not-verified', {
          state: 'email-unverified',
          balanceUsd: roundUsd(balanceBefore),
          neededUsd: charge.costUsd,
          expired,
          allowance: allowanceOf(day, { humanOps: humanOpsBefore, quota: 0, now }),
        })
      }
      const state = balanceBefore <= 0
        ? (Number(credits.totalToppedUpUsd ?? 0) > 0 ? 'pay-exhausted' : 'free-exhausted')
        : 'pay-exhausted'
      wallEvent = {
        uid: payerUid,
        kind: wallKind,
        opsUsed: isAgent ? agentOpsBefore : humanOpsBefore,
        source: metricSource,
        reason: 'no-funds',
        state: await metricState(tx, { isAgent, state, senderUid, payerUid, claims, now }),
      }
      return failure(402, 'no-funds', {
        state,
        balanceUsd: roundUsd(balanceBefore),
        neededUsd: charge.costUsd,
        expired,
        allowance: allowanceOf(day, {
          humanOps: humanOpsBefore,
          agentOps: agentOpsBefore,
          quota: effectiveQuota,
          agentQuota,
          now,
        }),
      })
    }

    // Con plan, la operación humana no consume cuota (D15): el día en que vence,
    // la cuenta arranca con la cuota gratuita entera, no con el muro ya encima.
    // Las operaciones de agente incrementan solo `agentOps` sin tocar `humanOps`.
    // `writes`/`deletes` sí se siguen sumando: son el uso real para mostrar.
    const humanOps = isAgent || subscribed ? humanOpsBefore : humanOpsBefore + writes + deletes
    const agentOps = isAgent ? agentOpsBefore + 1 : agentOpsBefore
    const writesTotal = Math.max(0, Number(allowanceDay?.writes ?? humanOpsBefore)) + writes
    const deletesTotal = Math.max(0, Number(allowanceDay?.deletes ?? 0)) + deletes
    const balanceUsd = admin ? roundUsd(balanceBefore) : roundUsd(balanceBefore - charge.costUsd)
    const nextState = accountState({
      humanOps,
      quota: effectiveQuota,
      agentOps,
      agentQuota,
      actor: effectiveActor,
      balanceUsd,
      totalToppedUpUsd: credits.totalToppedUpUsd ?? 0,
      admin,
      subscribed,
      emailVerified: !unverifiedSelf,
    })

    // La analítica no entra en esta transacción: la primera operación del día y
    // los cambios de estado (los dos se saben con lo ya leído) se anotan después
    // del commit; el resto de las operaciones no paga ninguna lectura extra.
    const stateBefore = accountState({
      humanOps: humanOpsBefore,
      quota: effectiveQuota,
      agentOps: agentOpsBefore,
      agentQuota,
      actor: effectiveActor,
      balanceUsd: balanceBefore,
      totalToppedUpUsd: credits.totalToppedUpUsd ?? 0,
      admin,
      subscribed,
      emailVerified: !unverifiedSelf,
    })
    if (!admin && (!allowanceDay || stateBefore !== nextState)) {
      activity = {
        uid: payerUid,
        state: await metricState(tx, { isAgent, state: nextState, senderUid, payerUid, claims, now }),
      }
    }

    // La escritura y el cobro van en el mismo commit: no hay camino donde uno
    // ocurra sin el otro.
    if (kind === 'block') {
      tx.set(blockPath, {
        v: 1,
        jid: payload.jid,
        hash: payload.hash,
        bytes: payload.bytes,
        data: payload.data,
        clientId: payload.clientId,
        createdAt: now,
      })
    } else if (kind === 'compact') {
      tx.set(docPath.noteManifest(noteId), {
        epoch: payload.manifest.epoch,
        snapshot: payload.manifest.snapshot,
        stateVector: payload.manifest.stateVector,
        jid: payload.manifest.jid,
        bytes: payload.manifest.bytes,
        clientId: payload.manifest.clientId,
        updatedAt: now,
      })
      for (const id of payload.blockIds) tx.delete(docPath.noteBlock(noteId, id))
    } else {
      const metadata = {
        markdownBytes: payload.markdown.length,
        updatedAt: now,
        markdown: DELETE_FIELD,
      }
      if (payload.title !== undefined) metadata.title = payload.title
      if (payload.tags !== undefined) metadata.tags = payload.tags
      if (payload.encryptedMeta !== undefined) metadata.encryptedMeta = payload.encryptedMeta
      if (payload.version !== undefined) metadata.version = payload.version
      tx.set(
        docPath.noteBody(noteId),
        {
          markdown: payload.markdown,
          chars: payload.markdown.length,
          version: payload.version ?? 0,
          updatedAt: now,
        },
        { merge: true }
      )
      tx.set(docPath.note(noteId), metadata, { merge: true })
      tx.set(docPath.allowance(payerUid), { storageBytes: storageNow + storageDelta }, { merge: true })
    }

    tx.set(
      docPath.allowanceDay(payerUid, day),
      {
        day,
        humanOps,
        // Alias histórico del mismo contador, para bundles cacheados.
        opsUsed: humanOps,
        agentOps,
        writes: writesTotal,
        deletes: deletesTotal,
        quota,
        agentQuota,
        renewsAt: renewalAt(now).toISOString(),
        updatedAt: now.toISOString(),
      },
      { merge: true }
    )

    // Vencido: no se toca `credits/{uid}`. Escribir `balanceUsd: 0` acá borraría
    // el saldo nominal y con él la explicación del libro (D3).
    if (!admin && !expired) {
      tx.set(docPath.credits(payerUid), { balanceUsd, updatedAt: now }, { merge: true })
      if (charge.costUsd > 0) {
        tx.set(docPath.ledger(payerUid, tx.newId()), {
          kind: 'usage',
          amountUsd: -charge.costUsd,
          opId,
          noteId,
          opKind: kind,
          // El asiento factura operaciones, no solo escrituras: un `compact`
          // borra N bloques y `ops` tiene que sumar las dos cosas.
          writes,
          deletes,
          ops: writes + deletes,
          day,
          ...(isAgent ? { actor: 'agent' } : {}),
          ...(teamId ? { teamId } : {}),
          at: now.toISOString(),
        })
      }
    }

    // El bloque ya es su propio registro de idempotencia; solo los kinds que
    // no dejan un documento con el opId necesitan el recibo aparte.
    if (kind !== 'block') {
      tx.set(opPath, {
        noteId,
        kind,
        id: opId,
        writes,
        deletes,
        ops: writes + deletes,
        chargeUsd: charge.costUsd,
        ...(isAgent ? { actor: 'agent' } : {}),
        ...(teamId ? { teamId } : {}),
        at: now.toISOString(),
        // TTL de Firestore: el recibo no se guarda para siempre.
        expireAt: proxyOpExpiry(now),
      })
    }

    return {
      ok: true,
      id: opId,
      kind,
      idempotent: false,
      chargeUsd: charge.costUsd,
      balanceUsd,
      expired,
      ...(teamId ? { teamId } : {}),
      subscribed,
      mode: collabMode({ admin, subscribed, balanceUsd }),
      state: nextState,
      allowance: allowanceOf(day, {
        humanOps,
        agentOps,
        writes: writesTotal,
        deletes: deletesTotal,
        quota: effectiveQuota,
        agentQuota,
        now,
      }),
    }
  })

  await recordOutcome(store, { wallEvent, activity, now })

  return txResult
}

/**
 * Reconciliación del stock: suma los bytes de cada nota por dueño. Es la regla
 * que aplica `scripts/reconcile-storage.mjs` cuando `allowance/{uid}.storageBytes`
 * quedó desviado. El resultado **reemplaza** el stock, no lo ajusta: sumar un
 * delta sobre un número que ya está mal conserva el error.
 */
export function aggregateStorage(entries) {
  const totals = {}
  for (const entry of entries ?? []) {
    const ownerId = entry?.ownerId
    if (typeof ownerId !== 'string' || !ownerId) continue
    const bytes = Math.max(0, Number(entry?.bytes) || 0)
    totals[ownerId] = (totals[ownerId] ?? 0) + bytes
  }
  return totals
}

/**
 * Borrar una nota es la única operación que **devuelve** stock de storage, y por
 * eso es la única que no se cobra ni se frena: si borrar costara una operación,
 * una cuenta en `storage-over` con la cuota del día agotada quedaría encerrada —
 * y borrar es justamente el camino de salida (D6, `docs/prepaid-usage-model.md`).
 *
 * Solo borra el dueño, igual que `firestore.rules`: un editor invitado puede
 * escribir la nota, no hacer desaparecer el documento de otro.
 *
 * `onlyExpired` es el borrado automático de la papelera: se niega si la nota no
 * lleva 30 días ahí según el reloj del servidor. Se decide dentro de la
 * transacción, así que ni un cliente con la hora adelantada ni una restauración
 * que llega justo antes pierden la nota.
 */
export async function deleteNoteOperation(store, input) {
  const {
    senderUid,
    noteId,
    onlyExpired = false,
    blobStore = null,
    now = new Date(),
    agentQuota = FREE_AGENT_OPS,
    actor = 'human',
    claims = null,
    /** Origen del evento para analítica (`web | cli | mcp | desktop`). */
    source = 'web',
  } = input ?? {}
  if (!senderUid) return failure(401, 'unauthenticated')
  if (typeof noteId !== 'string' || !noteId) return failure(400, 'missing-note')
  if (!NOTE_ID.test(noteId)) return failure(400, 'invalid-note')

  const isAgent = isAgentIdentity({ actor, claims })
  const day = dayKey(now)
  if (!DAY.test(day)) return failure(500, 'invalid-day')

  let wallEvent = null
  let activity = null

  const result = await store.runTransaction(async (tx) => {
    // Firestore reintenta el callback: lo que anotó un intento abortado no vale.
    wallEvent = null
    activity = null

    const note = await tx.get(docPath.note(noteId))
    // DELETE es idempotente: el reintento de un cliente que perdió la respuesta
    // encuentra la nota ya borrada y no es un error ni una segunda devolución.
    if (!note) {
      return { ok: true, id: noteId, kind: 'delete', idempotent: true, deleted: false, freedBytes: 0 }
    }
    if (note.ownerId !== senderUid) return failure(403, 'forbidden')
    if (onlyExpired && !trashExpired(note, now)) return failure(409, 'not-expired')

    let charge = { chargeableWrites: 0, chargeableDeletes: 0, costUsd: 0 }
    let balanceUsd = 0
    let expired = false
    let credits = {}
    let admin = false
    let teamId = null
    let allowanceDay = null
    let agentOpsBefore = 0
    let nextState = null
    const metricInput = { isAgent, senderUid, payerUid: senderUid, claims, now }

    if (isAgent) {
      admin = await isAdminUid(tx, senderUid)
      credits = (await tx.get(docPath.credits(senderUid))) ?? {}
      teamId = attributedTeamId({ payerUid: senderUid, credits })
      expired = creditsExpired(credits, now)
      const balanceBefore = roundUsd(spendableUsd(credits, now))
      allowanceDay = await tx.get(docPath.allowanceDay(senderUid, day))
      agentOpsBefore = agentOpsOf(allowanceDay)
      charge = admin
        ? { chargeableWrites: 0, chargeableDeletes: 0, costUsd: 0 }
        : chargeForAgent({ agentOps: agentOpsBefore, writes: 0, deletes: 1, agentQuota })

      if (charge.costUsd > 0 && balanceBefore < charge.costUsd) {
        const state = balanceBefore <= 0
          ? (Number(credits.totalToppedUpUsd ?? 0) > 0 ? 'pay-exhausted' : 'free-exhausted')
          : 'pay-exhausted'
        wallEvent = {
          uid: senderUid,
          kind: 'agent',
          opsUsed: agentOpsBefore,
          source: normalizeSource(source),
          reason: 'no-funds',
          state: await metricState(tx, { ...metricInput, state }),
        }
        return failure(402, 'no-funds', {
          state,
          balanceUsd: roundUsd(balanceBefore),
          neededUsd: charge.costUsd,
          expired,
          allowance: allowanceOf(day, {
            humanOps: humanOpsOf(allowanceDay),
            agentOps: agentOpsBefore,
            quota: Math.max(0, Number(allowanceDay?.quota ?? FREE_HUMAN_OPS)),
            agentQuota,
            now,
          }),
        })
      }
      balanceUsd = admin ? roundUsd(balanceBefore) : roundUsd(balanceBefore - charge.costUsd)

      const stateOf = (agentOps, balance) =>
        accountState({
          agentOps,
          agentQuota,
          actor: 'agent',
          balanceUsd: balance,
          totalToppedUpUsd: credits.totalToppedUpUsd ?? 0,
          admin,
        })
      nextState = stateOf(agentOpsBefore + 1, balanceUsd)
      // Este borrado crea el documento del día: si no anota la cuenta acá, la
      // próxima escritura ya no es la primera y el día queda sin contarla.
      if (!admin && (!allowanceDay || stateOf(agentOpsBefore, balanceBefore) !== nextState)) {
        activity = { uid: senderUid, state: await metricState(tx, { ...metricInput, state: nextState }) }
      }
    }

    // Una nota escrita antes de que existiera `body/main` lleva el markdown en el
    // propio documento; el stock lo contó igual, así que el borrado lo devuelve.
    const body = await tx.get(docPath.noteBody(noteId))
    const markdown =
      typeof body?.markdown === 'string'
        ? body.markdown
        : typeof note.markdown === 'string'
          ? note.markdown
          : ''
    const freedBytes = utf8Bytes(markdown)
    const allowance = (await tx.get(docPath.allowance(senderUid))) ?? {}
    const storageBefore = Math.max(0, Number(allowance.storageBytes ?? 0))
    const storageBytes = Math.max(0, storageBefore - freedBytes)

    // La nota, su body y su manifest van en la misma transacción que el stock:
    // no hay camino donde la nota desaparezca y los bytes queden cobrados.
    tx.delete(docPath.noteBody(noteId))
    tx.delete(docPath.noteManifest(noteId))
    tx.delete(docPath.note(noteId))
    tx.set(docPath.allowance(senderUid), { storageBytes }, { merge: true })

    if (isAgent) {
      const humanOps = humanOpsOf(allowanceDay)
      const agentOps = agentOpsBefore + 1
      const writesTotal = Math.max(0, Number(allowanceDay?.writes ?? humanOps))
      const deletesTotal = Math.max(0, Number(allowanceDay?.deletes ?? 0)) + 1
      const quota = Math.max(0, Number(allowanceDay?.quota ?? FREE_HUMAN_OPS))
      tx.set(
        docPath.allowanceDay(senderUid, day),
        {
          day,
          humanOps,
          opsUsed: humanOps,
          agentOps,
          writes: writesTotal,
          deletes: deletesTotal,
          quota,
          agentQuota,
          renewsAt: renewalAt(now).toISOString(),
          updatedAt: now.toISOString(),
        },
        { merge: true }
      )

      if (!admin && !expired && charge.costUsd > 0) {
        tx.set(docPath.credits(senderUid), { balanceUsd, updatedAt: now }, { merge: true })
        tx.set(docPath.ledger(senderUid, tx.newId()), {
          kind: 'usage',
          amountUsd: -charge.costUsd,
          noteId,
          opKind: 'delete',
          writes: 0,
          deletes: 1,
          ops: 1,
          day,
          actor: 'agent',
          ...(teamId ? { teamId } : {}),
          at: now.toISOString(),
        })
      }

      return {
        ok: true,
        id: noteId,
        kind: 'delete',
        idempotent: false,
        deleted: true,
        freedBytes,
        chargeUsd: charge.costUsd,
        balanceUsd,
        expired,
        state: nextState,
        allowance: allowanceOf(day, {
          humanOps,
          agentOps,
          writes: writesTotal,
          deletes: deletesTotal,
          quota,
          agentQuota,
          now,
        }),
      }
    }

    return { ok: true, id: noteId, kind: 'delete', idempotent: false, deleted: true, freedBytes }
  })

  await recordOutcome(store, { wallEvent, activity, now })

  // El log, presencia y adjuntos son N documentos: se vacían después del commit.
  if (result?.ok && result.deleted) {
    if (typeof store.listCollection === 'function') {
      const links = await store.listCollection(docPath.noteAttachments(noteId)).catch(() => [])
      for (const link of links) {
        if (!link?.hash) continue
        const ownerUid = link.ownerUid ?? senderUid
        const freed = await store.runTransaction(async (tx) => {
          const metaPath = docPath.attachmentMeta(ownerUid, link.hash)
          const meta = await tx.get(metaPath)
          if (!meta) return null
          const refCount = Math.max(0, Number(meta.refCount ?? 1)) - 1
          if (refCount <= 0) {
            const bytes = Math.max(0, Number(meta.bytes ?? link.bytes ?? 0))
            // La lectura va antes del borrado: Firestore rechaza un `get` después
            // de una escritura y el `catch` de abajo se tragaba ese error.
            const allowance = (await tx.get(docPath.allowance(ownerUid))) ?? {}
            tx.delete(metaPath)
            const before = Math.max(0, Number(allowance.storageBytes ?? 0))
            tx.set(docPath.allowance(ownerUid), { storageBytes: Math.max(0, before - bytes) }, { merge: true })
            return { ownerUid, hash: link.hash, bytes }
          }
          tx.set(metaPath, { refCount }, { merge: true })
          return null
        }).catch(() => null)
        if (freed) {
          result.freedBytes += freed.bytes
          if (blobStore) {
            await blobStore.delete(`attachments/${freed.ownerUid}/${freed.hash}`).catch(() => undefined)
          }
        }
      }
    }
    if (typeof store.deleteCollection === 'function') {
      for (const collection of [
        docPath.noteBlocks(noteId),
        docPath.notePresence(noteId),
        docPath.noteAttachments(noteId),
      ]) {
        await store.deleteCollection(collection).catch(() => undefined)
      }
    }
  }

  return result
}

/** `deletedAt` en ms: `Timestamp` del Admin SDK o `Date`; `null` si no está en la papelera. */
function trashedAtMs(note) {
  const value = note?.deletedAt
  if (typeof value?.toMillis === 'function') return value.toMillis()
  return value instanceof Date ? value.getTime() : null
}

function trashExpired(note, now) {
  const trashedAt = trashedAtMs(note)
  return trashedAt !== null && now.getTime() - trashedAt >= TRASH_RETENTION_MS
}

/**
 * Vacía de la papelera lo que lleva más de 30 días, de todas las cuentas. Corre
 * programado (`server/src/purge.mjs`), así que no depende de que el dueño vuelva
 * a abrir la app. Cada nota pasa por `deleteNoteOperation`: mismo borrado y misma
 * devolución de stock que el manual, y una que falla no frena a las demás.
 *
 * El cursor avanza siempre, también sobre las que fallan: la corrida visita cada
 * nota una vez y termina; las que quedaron las toma la corrida siguiente.
 */
export async function purgeExpiredTrash(
  store,
  { now = new Date(), pageSize = 200, logger = console, blobStore = null } = {}
) {
  const before = new Date(now.getTime() - TRASH_RETENTION_MS)
  const totals = { purged: 0, skipped: 0, failed: 0, freedBytes: 0 }
  let after = null
  for (;;) {
    const page = await store.listTrashedBefore(before, { limit: pageSize, after })
    for (const { id, ownerId } of page) {
      try {
        const result = await deleteNoteOperation(store, {
          senderUid: ownerId,
          noteId: id,
          onlyExpired: true,
          now,
          // Mismo borrado que el manual: los adjuntos sin dueño se van del bucket.
          blobStore,
        })
        if (result.ok && result.deleted) {
          totals.purged += 1
          totals.freedBytes += result.freedBytes
        } else if (result.ok || result.error === 'not-expired') {
          // La borraron o la restauraron entre la consulta y la transacción.
          totals.skipped += 1
        } else {
          throw new Error(result.error)
        }
      } catch (error) {
        totals.failed += 1
        logger.error?.(`papelera: no se pudo borrar ${id}`, error)
      }
    }
    if (page.length < pageSize) return totals
    after = page.at(-1)
  }
}

/** Lo que se muestra en la UI: cuota del día, saldo y estado, sin escribir nada. */
export async function describeAccount(
  store,
  uid,
  { now = new Date(), quota = FREE_HUMAN_OPS, agentQuota = FREE_AGENT_OPS, emailVerified = true } = {}
) {
  const day = dayKey(now)
  const [dayDoc, usageDoc, credits, allowance, adminDoc, profile] = await Promise.all([
    store.readDoc(docPath.allowanceDay(uid, day)),
    store.readDoc(docPath.usageDay(uid, day)),
    store.readDoc(docPath.credits(uid)),
    store.readDoc(docPath.allowance(uid)),
    store.readDoc(docPath.admin(uid)),
    store.readDoc(docPath.profile(uid)),
  ])
  const humanOps = humanOpsOf(dayDoc)
  const agentOps = agentOpsOf(dayDoc)
  const syncEvents = Math.max(0, Number(usageDoc?.syncEvents ?? 0))
  // D3: un saldo vencido se reporta como 0 — no se puede gastar.
  const expired = creditsExpired(credits, now)
  const balanceUsd = roundUsd(spendableUsd(credits, now))
  const admin = adminDoc != null
  const subscribed = subscriptionActiveAt(profile?.subscription, now)
  const effectiveQuota = !admin && !subscribed && !emailVerified ? 0 : quota
  return {
    day,
    teamId: attributedTeamId({ payerUid: uid, credits }),
    humanOps,
    // Alias histórico del mismo contador, para bundles cacheados.
    opsUsed: humanOps,
    agentOps,
    syncEvents,
    writes: Math.max(0, Number(dayDoc?.writes ?? humanOps)),
    deletes: Math.max(0, Number(dayDoc?.deletes ?? 0)),
    quota: effectiveQuota,
    remaining: Math.max(0, effectiveQuota - humanOps),
    agentQuota,
    agentRemaining: Math.max(0, agentQuota - agentOps),
    renewsAt: renewalAt(now).toISOString(),
    storageBytes: Math.max(0, Number(allowance?.storageBytes ?? 0)),
    storageLimit: STORAGE_LIMIT_BYTES,
    balanceUsd,
    /** "2028-11-23T00:00:00.000Z" o null: la UI puede decir cuándo vence. */
    expiresAt: typeof credits?.expiresAt === 'string' ? credits.expiresAt : null,
    expired,
    emailVerified: Boolean(emailVerified),
    admin,
    /** D15: uso humano por suscripción; lo que se muestra cierra por sí solo. */
    subscribed,
    subscription: describeSubscription(profile?.subscription, now),
    mode: collabMode({ admin, subscribed, balanceUsd }),
    state: accountState({
      humanOps,
      quota: effectiveQuota,
      balanceUsd,
      totalToppedUpUsd: credits?.totalToppedUpUsd ?? 0,
      admin,
      subscribed,
      emailVerified,
    }),
  }
}
