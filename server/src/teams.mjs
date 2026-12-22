// Modelo de seats del plan Equipo (D14 de docs/prepaid-usage-model.md).
//
// Un equipo es un documento `teams/{ownerUid}`: el id es el uid del dueño, así
// el proxy resuelve la atribución de gasto con los datos que ya lee (el saldo
// del pagador) y no hay que mantener un índice `profiles/{uid}.teamId`. El tope
// de 5 seats es el mismo tope de personas por documento (§2.4), dueño incluido.
//
// Lógica pura: sin SDK, sin HTTP y sin reloj propio. La usan el proxy, las
// reglas (espejo en firestore.rules) y el cliente (`src/lib/team.ts`).

/** Tope de seats del plan: dueño + 4 miembros. Coincide con D7. */
export const TEAM_MAX_SEATS = 5
/** Precio plano del plan, en USD por mes. */
export const TEAM_PRICE_USD = 12
export const TEAM_PLAN = 'team'

const UID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_NAME_CHARS = 80

/** Códigos de rechazo; el cliente los traduce a un mensaje. */
export const SEAT_ERRORS = {
  teamMissing: 'team-missing',
  invalidUid: 'invalid-uid',
  alreadyMember: 'already-member',
  seatLimit: 'seat-limit',
  notMember: 'not-a-member',
  ownerSeat: 'owner-seat',
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUid(value) {
  return typeof value === 'string' && UID.test(value)
}

/**
 * Invariantes del documento. Devuelve el código del primer incumplimiento o
 * `null` si es válido. Es el espejo de `validTeam()` en `firestore.rules`: si
 * cambia una, cambia la otra (el test de reglas cubre los mismos casos).
 */
export function validTeam(team) {
  if (!isPlainObject(team)) return 'invalid-team'
  if (!isUid(team.ownerId)) return 'invalid-owner'
  if (!Array.isArray(team.memberIds) || team.memberIds.length === 0) return 'invalid-members'
  if (team.memberIds.length > TEAM_MAX_SEATS) return SEAT_ERRORS.seatLimit
  if (team.memberIds.some((uid) => !isUid(uid))) return 'invalid-member'
  if (new Set(team.memberIds).size !== team.memberIds.length) return 'duplicate-member'
  if (!team.memberIds.includes(team.ownerId)) return 'owner-not-member'
  if (team.seatCount !== team.memberIds.length) return 'invalid-seat-count'
  if (team.plan !== TEAM_PLAN) return 'invalid-plan'
  if (team.priceUsd !== TEAM_PRICE_USD) return 'invalid-price'
  if (team.maxSeats !== TEAM_MAX_SEATS) return 'invalid-max-seats'
  if (team.name !== undefined && (typeof team.name !== 'string' || team.name.length > MAX_NAME_CHARS)) {
    return 'invalid-name'
  }
  return null
}

/** Seats ocupados y libres. Un team nulo es un equipo sin crear. */
export function seatState(team) {
  const members = Array.isArray(team?.memberIds)
    ? team.memberIds.filter((uid) => isUid(uid))
    : []
  const seats = new Set(members).size
  return {
    seats,
    maxSeats: TEAM_MAX_SEATS,
    remaining: Math.max(0, TEAM_MAX_SEATS - seats),
    full: seats >= TEAM_MAX_SEATS,
  }
}

/**
 * ¿Se puede sumar `uid`? El tope se chequea acá y en las reglas: la UI sola no
 * es una frontera (el cliente escribe el documento).
 */
export function canAddSeat(team, uid) {
  if (!team) return { ok: false, error: SEAT_ERRORS.teamMissing }
  if (!isUid(uid)) return { ok: false, error: SEAT_ERRORS.invalidUid }
  if (Array.isArray(team.memberIds) && team.memberIds.includes(uid)) {
    return { ok: false, error: SEAT_ERRORS.alreadyMember }
  }
  const state = seatState(team)
  if (state.full) return { ok: false, error: SEAT_ERRORS.seatLimit, ...state }
  return { ok: true, ...state }
}

/** Devuelve el equipo con el seat ocupado, o el rechazo. No muta la entrada. */
export function addSeat(team, uid) {
  const check = canAddSeat(team, uid)
  if (!check.ok) return check
  const memberIds = [...team.memberIds, uid]
  return { ok: true, team: { ...team, memberIds, seatCount: memberIds.length } }
}

/**
 * Libera un seat. El dueño no se puede revocar: el equipo quedaría sin pagador
 * y sin nadie que pueda volver a invitar.
 */
export function removeSeat(team, uid) {
  if (!team) return { ok: false, error: SEAT_ERRORS.teamMissing }
  if (!isUid(uid)) return { ok: false, error: SEAT_ERRORS.invalidUid }
  if (team.ownerId === uid) return { ok: false, error: SEAT_ERRORS.ownerSeat }
  if (!Array.isArray(team.memberIds) || !team.memberIds.includes(uid)) {
    return { ok: false, error: SEAT_ERRORS.notMember }
  }
  const memberIds = team.memberIds.filter((id) => id !== uid)
  return { ok: true, team: { ...team, memberIds, seatCount: memberIds.length } }
}

/**
 * Atribución por operación, sin leer `teams/{id}`: el proxy escribe
 * `credits/{ownerUid}.teamId` al activar el plan, y el saldo ya se lee en cada
 * operación. Una lectura extra por operación costaba más que el margen del plan
 * (docs/prepaid-usage-model.md §2.6).
 */
export function attributedTeamId({ payerUid, credits } = {}) {
  if (!isUid(payerUid)) return null
  return credits?.teamId === payerUid ? payerUid : null
}
