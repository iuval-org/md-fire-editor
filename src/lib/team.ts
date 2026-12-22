import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
  type Firestore,
} from 'firebase/firestore'
import { db } from '../firebase'
import { t, type MessageKey } from '../i18n/index.ts'

/**
 * Plan Equipo: $12/mes hasta 5 personas (D14 de
 * `docs/prepaid-usage-model.md`).
 *
 * Un equipo es un documento `teams/{ownerUid}`: el id es el uid del dueño, así
 * el proxy resuelve la atribución de gasto sin un índice aparte. El dueño paga
 * el uso de todos (D7 ya cobraba al dueño del documento); el plan agrega seats
 * explícitos y el tope de 5. Las reglas de Firestore validan el tope: esta capa
 * existe para dar el mensaje claro antes de escribir y para que la UI muestre
 * quién ocupa cada seat.
 */
export const TEAM_MAX_SEATS = 5
export const TEAM_PRICE_USD = 12
export const TEAM_PLAN = 'team'

export type TeamErrorCode =
  | 'team-missing'
  | 'invalid-uid'
  | 'already-member'
  | 'seat-limit'
  | 'not-a-member'
  | 'owner-seat'
  | 'forbidden'

const ERROR_KEYS: Record<TeamErrorCode, MessageKey> = {
  'team-missing': 'team.error.teamMissing',
  'invalid-uid': 'team.error.invalidUid',
  'already-member': 'team.error.alreadyMember',
  'seat-limit': 'team.error.seatLimit',
  'not-a-member': 'team.error.notMember',
  'owner-seat': 'team.error.ownerSeat',
  forbidden: 'team.error.forbidden',
}

export class TeamError extends Error {
  code: TeamErrorCode

  constructor(code: TeamErrorCode) {
    super(t(ERROR_KEYS[code]))
    this.name = 'TeamError'
    this.code = code
  }
}

export interface TeamSubscription {
  provider: string
  id: string | null
  status: 'active' | 'past_due' | 'canceled' | string
  currentPeriodEnd: string | null
  updatedAt: string
}

export interface Team {
  ownerId: string
  name?: string
  memberIds: string[]
  seatCount: number
  plan: typeof TEAM_PLAN
  priceUsd: number
  maxSeats: number
  subscription?: TeamSubscription | null
}

export interface SeatState {
  seats: number
  maxSeats: number
  remaining: number
  full: boolean
}

export type TeamStatus = 'none' | 'active' | 'past_due' | 'canceled'

/** Seats ocupados y libres. Un equipo nulo es un equipo sin crear. */
export function seatState(team: Team | null): SeatState {
  const members = Array.isArray(team?.memberIds) ? team.memberIds.filter(Boolean) : []
  const seats = new Set(members).size
  return {
    seats,
    maxSeats: TEAM_MAX_SEATS,
    remaining: Math.max(0, TEAM_MAX_SEATS - seats),
    full: seats >= TEAM_MAX_SEATS,
  }
}

/** ¿Se puede sumar `uid`? Espejo de `canAddSeat()` en `server/src/teams.mjs`. */
export function canAddSeat(
  team: Team | null,
  uid: string
): { ok: true } | { ok: false; error: TeamErrorCode } {
  if (!team) return { ok: false, error: 'team-missing' }
  if (!uid) return { ok: false, error: 'invalid-uid' }
  if (team.memberIds.includes(uid)) return { ok: false, error: 'already-member' }
  if (seatState(team).full) return { ok: false, error: 'seat-limit' }
  return { ok: true }
}

/** Devuelve el equipo con el seat ocupado, o lanza `TeamError`. */
export function addSeat(team: Team, uid: string): Team {
  const check = canAddSeat(team, uid)
  if (!check.ok) throw new TeamError(check.error)
  const memberIds = [...team.memberIds, uid]
  return { ...team, memberIds, seatCount: memberIds.length }
}

/** Libera un seat. El dueño no se puede revocar: quedaría sin pagador. */
export function removeSeat(team: Team, uid: string): Team {
  if (!team) throw new TeamError('team-missing')
  if (!uid) throw new TeamError('invalid-uid')
  if (team.ownerId === uid) throw new TeamError('owner-seat')
  if (!team.memberIds.includes(uid)) throw new TeamError('not-a-member')
  const memberIds = team.memberIds.filter((id) => id !== uid)
  return { ...team, memberIds, seatCount: memberIds.length }
}

/** Estado del plan según la suscripción que escribe el webhook del MoR. */
export function teamStatus(team: Team | null): TeamStatus {
  const status = team?.subscription?.status
  if (status === 'active' || status === 'trialing') return 'active'
  if (status === 'past_due') return 'past_due'
  if (status === 'canceled') return 'canceled'
  return 'none'
}

export function toTeam(id: string, data: Record<string, unknown>): Team {
  const memberIds = Array.isArray(data.memberIds)
    ? data.memberIds.filter((uid): uid is string => typeof uid === 'string' && uid !== '')
    : []
  const subscription = data.subscription as TeamSubscription | undefined
  return {
    ownerId: typeof data.ownerId === 'string' ? data.ownerId : id,
    ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
    memberIds,
    seatCount: typeof data.seatCount === 'number' ? data.seatCount : memberIds.length,
    plan: TEAM_PLAN,
    priceUsd: typeof data.priceUsd === 'number' ? data.priceUsd : TEAM_PRICE_USD,
    maxSeats: typeof data.maxSeats === 'number' ? data.maxSeats : TEAM_MAX_SEATS,
    subscription: subscription ?? null,
  }
}

function teamRef(teamId: string, firestore: Firestore) {
  return doc(firestore, 'teams', teamId)
}

function rethrow(error: unknown): never {
  // `permission-denied` es la regla del tope o del dueño: el mensaje tiene que
  // decir qué pasó, no mostrar el código de Firestore.
  if ((error as { code?: string })?.code === 'permission-denied') {
    throw new TeamError('forbidden')
  }
  throw error
}

export async function loadTeam(
  teamId: string,
  firestore: Firestore | null = db
): Promise<Team | null> {
  if (!firestore) return null
  const snap = await getDoc(teamRef(teamId, firestore))
  return snap.exists() ? toTeam(snap.id, snap.data()) : null
}

/** El equipo del que `uid` es miembro (dueño o invitado), si existe. */
export async function findTeamFor(
  uid: string,
  firestore: Firestore | null = db
): Promise<Team | null> {
  if (!firestore || !uid) return null
  const snap = await getDocs(
    query(collection(firestore, 'teams'), where('memberIds', 'array-contains', uid), limit(1))
  )
  const first = snap.docs[0]
  return first ? toTeam(first.id, first.data()) : null
}

/** Crea el equipo del dueño con su propio seat, si todavía no existe. */
export async function ensureTeam(
  uid: string,
  name?: string,
  firestore: Firestore | null = db
): Promise<Team> {
  if (!firestore) throw new Error(t('error.firestoreUnavailable'))
  const existing = await loadTeam(uid, firestore)
  if (existing) return existing
  const team: Team = {
    ownerId: uid,
    ...(name ? { name } : {}),
    memberIds: [uid],
    seatCount: 1,
    plan: TEAM_PLAN,
    priceUsd: TEAM_PRICE_USD,
    maxSeats: TEAM_MAX_SEATS,
    subscription: null,
  }
  try {
    await setDoc(teamRef(uid, firestore), {
      ownerId: uid,
      ...(name ? { name } : {}),
      memberIds: [uid],
      seatCount: 1,
      plan: TEAM_PLAN,
      priceUsd: TEAM_PRICE_USD,
      maxSeats: TEAM_MAX_SEATS,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  } catch (error) {
    rethrow(error)
  }
  return team
}

/** Suma un seat. El tope de 5 lo rechaza acá y en las reglas. */
export async function addTeamMember(
  ownerUid: string,
  memberUid: string,
  firestore: Firestore | null = db
): Promise<Team> {
  if (!firestore) throw new Error(t('error.firestoreUnavailable'))
  const team = await loadTeam(ownerUid, firestore)
  if (!team) throw new TeamError('team-missing')
  const next = addSeat(team, memberUid)
  try {
    await setDoc(
      teamRef(ownerUid, firestore),
      { memberIds: next.memberIds, seatCount: next.seatCount, updatedAt: serverTimestamp() },
      { merge: true }
    )
  } catch (error) {
    rethrow(error)
  }
  return next
}

/** Libera un seat. La persona conserva el acceso a lo compartido con ella. */
export async function removeTeamMember(
  ownerUid: string,
  memberUid: string,
  firestore: Firestore | null = db
): Promise<Team> {
  if (!firestore) throw new Error(t('error.firestoreUnavailable'))
  const team = await loadTeam(ownerUid, firestore)
  if (!team) throw new TeamError('team-missing')
  const next = removeSeat(team, memberUid)
  try {
    await setDoc(
      teamRef(ownerUid, firestore),
      { memberIds: next.memberIds, seatCount: next.seatCount, updatedAt: serverTimestamp() },
      { merge: true }
    )
  } catch (error) {
    rethrow(error)
  }
  return next
}

/** El equipo del que `uid` es miembro, en vivo (seats y estado del plan). */
export function subscribeTeam(
  uid: string,
  onChange: (team: Team | null) => void,
  onError: (message: string) => void,
  firestore: Firestore | null = db
): () => void {
  if (!firestore || !uid) return () => undefined
  return onSnapshot(
    query(collection(firestore, 'teams'), where('memberIds', 'array-contains', uid), limit(1)),
    (snap) => {
      const first = snap.docs[0]
      onChange(first ? toTeam(first.id, first.data()) : null)
    },
    (error) => onError(error.message)
  )
}
