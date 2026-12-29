// Core de cobro del proxy (E1-E3) sin emulador ni red: cuota gratuita, débito,
// libro, idempotencia, ACL, pagador por dueño (D7), admin (D11) y muro de
// storage. Es el criterio de aceptación de docs/prepaid-usage-model.md §8.
import { describe, expect, it } from 'vitest'
import {
  CREDIT_PACKS,
  DEFAULT_MAX_MARKDOWN,
  FREE_AGENT_OPS,
  FREE_HUMAN_OPS,
  HARD_MAX_MARKDOWN,
  MAX_TITLE_CHARS,
  PRICES,
  PROXY_OP_TTL_DAYS,
  STORAGE_LIMIT_BYTES,
  accountState,
  aggregateStorage,
  chargeFor,
  creditsExpired,
  dayKey,
  deleteNoteOperation,
  describeAccount,
  executeNoteOperation,
  proxyOpExpiry,
  renewalAt,
  roundUsd,
  spendableUsd,
  validBlock,
  validBody,
  validCompact,
} from '../server/src/core.mjs'
import { creditTopUp, expiryFrom } from '../server/src/billing.mjs'
import { createMemoryStore } from '../server/src/memory.mjs'

const now = new Date('2026-11-23T10:00:00.000Z')
const DAY = '2026-11-23'

const block = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  jid: 1,
  hash: '0123456789ab',
  bytes: 12,
  data: 'AAECAwQFBgcICQoL',
  clientId: 42,
  ...overrides,
})

function noteDoc(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 'owner',
    folderId: null,
    aclSource: 'own',
    memberIds: ['owner'],
    roles: { owner: 'owner' },
    access: 'restricted',
    title: 'Nota',
    ...overrides,
  }
}

function seed(extra: Record<string, unknown> = {}) {
  return createMemoryStore({
    'notes/n1': noteDoc(),
    ...extra,
  })
}

const op = (store: ReturnType<typeof seed>, input: Record<string, unknown> = {}) =>
  executeNoteOperation(store, {
    senderUid: 'owner',
    noteId: 'n1',
    kind: 'block',
    opId: 'op_aaaaaaaaaaaa',
    payload: block(),
    emailVerified: true,
    now,
    ...input,
  })

describe('precio y cuota', () => {
  it('cobra solo la parte que cruza la cuota gratuita', () => {
    expect(chargeFor({ humanOps: 0, writes: 1 }).costUsd).toBe(0)
    expect(chargeFor({ humanOps: FREE_HUMAN_OPS - 1, writes: 1 }).costUsd).toBe(0)
    expect(chargeFor({ humanOps: FREE_HUMAN_OPS, writes: 1 }).costUsd).toBe(PRICES.write)
    expect(chargeFor({ humanOps: FREE_HUMAN_OPS, writes: 3 }).costUsd).toBe(roundUsd(3 * PRICES.write))
  })

  it('la cuota se renueva a las 00:00 UTC del día siguiente', () => {
    expect(dayKey(now)).toBe(DAY)
    expect(renewalAt(now).toISOString()).toBe('2026-11-24T00:00:00.000Z')
  })

  it('estados de la cuenta', () => {
    expect(accountState({ humanOps: 10 })).toBe('free')
    expect(accountState({ humanOps: FREE_HUMAN_OPS })).toBe('free')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 0 })).toBe('free-exhausted')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 0, totalToppedUpUsd: 5 })).toBe('pay-exhausted')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 0.5 })).toBe('low')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 1 })).toBe('paid')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 3 })).toBe('paid')
    expect(accountState({ humanOps: FREE_HUMAN_OPS - 1000, admin: true })).toBe('admin')
  })

  it('un saldo vencido vale 0 (D3)', () => {
    const vencido = { balanceUsd: 5, expiresAt: '2026-11-23T09:00:00.000Z' }
    expect(creditsExpired(vencido, now)).toBe(true)
    expect(spendableUsd(vencido, now)).toBe(0)
    expect(creditsExpired({ balanceUsd: 5 }, now)).toBe(false)
    expect(spendableUsd({ balanceUsd: 5 }, now)).toBe(5)
    // Un `expiresAt` que no parsea no vence: congelaría la cuenta sin motivo.
    expect(creditsExpired({ balanceUsd: 5, expiresAt: 'mañana' }, now)).toBe(false)
    expect(spendableUsd({ balanceUsd: 5, expiresAt: 'mañana' }, now)).toBe(5)
    // El vencimiento exacto ya no deja gastar.
    expect(spendableUsd({ balanceUsd: 5, expiresAt: now.toISOString() }, now)).toBe(0)
    expect(spendableUsd({ balanceUsd: 5, expiresAt: '2026-11-23T10:00:01.000Z' }, now)).toBe(5)
  })

  it('los packs y el mínimo son los del documento', () => {
    expect([...CREDIT_PACKS]).toEqual([5, 20])
    expect(FREE_HUMAN_OPS).toBe(6000)
    expect(FREE_AGENT_OPS).toBe(700)
    expect(STORAGE_LIMIT_BYTES).toBe(100 * 1024 * 1024)
  })

  it('la cuota humana y la de agente son topes distintos', () => {
    // El proxy solo cuenta escritura humana: 700 operaciones de agente no
    // acercan a la cuenta al muro humano.
    expect(chargeFor({ humanOps: FREE_AGENT_OPS, writes: 1 }).costUsd).toBe(0)
    expect(accountState({ humanOps: FREE_AGENT_OPS })).toBe('free')
    // El muro humano llega recién a las 6.000.
    expect(accountState({ humanOps: FREE_HUMAN_OPS })).toBe('free')
    expect(accountState({ humanOps: FREE_HUMAN_OPS + 1, balanceUsd: 0 })).toBe('free-exhausted')
  })
})

// Ticket #16 (P1): `credits/{uid}.expiresAt` se escribía a 24 meses y nadie lo
// miraba. Un saldo vencido no se gasta y se reporta como 0, sin perder el
// documento (el libro sigue explicando de dónde vino).
describe('saldo vencido (P1 #16)', () => {
  const expiredCredits = { balanceUsd: 9, totalToppedUpUsd: 9, expiresAt: '2026-01-01T00:00:00.000Z' }

  it('no se gasta: rechaza con pay-exhausted y no escribe el bloque', async () => {
    const store = seed({
      'credits/owner': expiredCredits,
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const result = await op(store)

    expect(result).toMatchObject({
      ok: false,
      status: 402,
      error: 'no-funds',
      state: 'pay-exhausted',
      balanceUsd: 0,
      expired: true,
    })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(false)
    // El saldo nominal sigue ahí: no se borra plata del libro al vencer.
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 9 })
  })

  it('dentro de la cuota escribe igual y no borra el saldo nominal', async () => {
    const store = seed({ 'credits/owner': expiredCredits })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.balanceUsd).toBe(0)
    expect(result.expired).toBe(true)
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(true)
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 9 })
  })

  it('un reintento idempotente tampoco reporta saldo gastable', async () => {
    const store = seed({ 'credits/owner': expiredCredits })
    await op(store)
    const again = await op(store)

    expect(again).toMatchObject({ ok: true, idempotent: true, balanceUsd: 0, expired: true })
  })
})

describe('operación dentro de la cuota', () => {
  it('escribe el bloque y no toca el saldo', async () => {
    const store = seed({ 'credits/owner': { balanceUsd: 5 } })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(0)
    expect(result.balanceUsd).toBe(5)
    expect(result.state).toBe('free')
    expect(result.allowance).toMatchObject({ day: DAY, humanOps: 1, opsUsed: 1, quota: FREE_HUMAN_OPS, remaining: FREE_HUMAN_OPS - 1 })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(true)
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: 1, opsUsed: 1 })
    // Sin débito no hay asiento: el libro solo registra plata que se movió.
    expect([...store.docs.keys()].some((path) => path.includes('/ledger/'))).toBe(false)
  })

  it('un guardado de body cuesta 3 ops y mueve el stock de storage', async () => {
    const store = seed()
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodyaaaaaaaa',
      payload: { markdown: 'hola mundo', title: 'T', version: 2 },
      emailVerified: true,
      now,
    })

    expect(result.ok).toBe(true)
    expect(result.allowance.humanOps).toBe(3)
    expect(store.docs.get('notes/n1/body/main')).toMatchObject({ markdown: 'hola mundo' })
    expect(store.docs.get('notes/n1')).toMatchObject({ title: 'T', version: 2 })
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: 10 })
  })
})

describe('precondición de versión del push de escritorio', () => {
  const bodyOp = (store: ReturnType<typeof seed>, payload: Record<string, unknown>, opId = 'op_bodyprecond') =>
    executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId,
      payload: { markdown: 'editado', version: 1, ...payload },
      emailVerified: true,
      now,
    })

  it('escribe cuando la versión esperada es la del documento', async () => {
    const store = seed()
    const result = await bodyOp(store, { expectedVersion: 0 })

    expect(result.ok).toBe(true)
    expect(store.docs.get('notes/n1/body/main')).toMatchObject({ markdown: 'editado', version: 1 })
    expect(store.docs.get('notes/n1')).toMatchObject({ version: 1 })
  })

  it('rechaza con 409 y no escribe cuando el remoto ya cambió', async () => {
    const store = seed({ 'notes/n1': noteDoc({ version: 5 }) })
    const result = await bodyOp(store, { expectedVersion: 2 })

    expect(result).toMatchObject({ ok: false, status: 409, error: 'version-conflict', version: 5 })
    // Nada se escribió: ni cuerpo, ni versión, ni cuota.
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
    expect(store.docs.get('notes/n1')).toMatchObject({ version: 5 })
    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)
    expect([...store.docs.keys()].some((path) => path.startsWith('proxyOps/'))).toBe(false)
  })

  it('un reintento del mismo opId sigue siendo idempotente, no un conflicto', async () => {
    const store = seed()
    const first = await bodyOp(store, { expectedVersion: 0 })
    expect(first.ok).toBe(true)

    // El reintento llega con la nota ya en la versión siguiente.
    const second = await bodyOp(store, { expectedVersion: 0 })
    expect(second).toMatchObject({ ok: true, idempotent: true })
    expect(store.docs.get('notes/n1')).toMatchObject({ version: 1 })
  })

  it('sin expectedVersion el body se aplica como siempre', async () => {
    const store = seed({ 'notes/n1': noteDoc({ version: 5 }) })
    const result = await bodyOp(store, {})

    expect(result.ok).toBe(true)
    expect(store.docs.get('notes/n1')).toMatchObject({ version: 1 })
  })
})

describe('idempotencia', () => {
  it('reenviar el mismo bloque no vuelve a cobrar ni a contar', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 1 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const first = await op(store)
    expect(first.ok).toBe(true)
    expect(first.idempotent).toBe(false)
    expect(first.chargeUsd).toBe(PRICES.write)

    const second = await op(store)
    expect(second.ok).toBe(true)
    expect(second.idempotent).toBe(true)
    expect(second.chargeUsd).toBe(0)
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS + 1 })
  })

  it('un body reintentado no duplica ni el débito ni el libro', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 1 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const input = {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodybbbbbbbb',
      payload: { markdown: 'texto' },
      emailVerified: true,
      now,
    }
    const first = await executeNoteOperation(store, input)
    const second = await executeNoteOperation(store, input)

    expect(first.ok).toBe(true)
    expect(second.idempotent).toBe(true)
    expect(second.balanceUsd).toBe(first.balanceUsd)
    expect(
      [...store.docs.keys()].filter((path) => path.startsWith('credits/owner/ledger/'))
    ).toHaveLength(1)
  })
})

describe('pasada la cuota', () => {
  it('debita el saldo y escribe un asiento negativo', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 2 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(PRICES.write)
    expect(result.balanceUsd).toBe(roundUsd(2 - PRICES.write))
    expect(result.state).toBe('paid')

    const ledger = [...store.docs.entries()].filter(([path]) => path.startsWith('credits/owner/ledger/'))
    expect(ledger).toHaveLength(1)
    expect(ledger[0][1]).toMatchObject({
      kind: 'usage',
      amountUsd: -PRICES.write,
      day: DAY,
      opId: 'op_aaaaaaaaaaaa',
    })
  })

  it('sin saldo rechaza con free-exhausted y no escribe el bloque', async () => {
    const store = seed({ [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS } })
    const result = await op(store)

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ status: 402, error: 'no-funds', state: 'free-exhausted' })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(false)
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS })
  })

  it('con saldo pero insuficiente rechaza con pay-exhausted y no deja saldo negativo', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 0.000001, totalToppedUpUsd: 5 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const result = await op(store)

    expect(result).toMatchObject({ ok: false, status: 402, state: 'pay-exhausted' })
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 0.000001 })
  })

  it('no crea recargas solo: el saldo bajo solo cambia el estado', async () => {
    const store = seed({
      // A legacy doc may still carry the old auto top-up fields: they are inert.
      'credits/owner': { balanceUsd: 0.5, thresholdUsd: 1, topUpUsd: 15, autoTopUp: true },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.autoTopUp).toBeUndefined()
    expect(result.state).toBe('low')
    const topup = [...store.docs.entries()].find(([path]) => path.startsWith('credits/owner/topups/'))
    expect(topup).toBeUndefined()
  })
})

describe('ACL y pagador', () => {
  it('un extraño no puede escribir', async () => {
    const store = seed()
    const result = await op(store, { senderUid: 'intruso' })
    expect(result).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(false)
  })

  it('un viewer de link no escribe; un link-editor sí', async () => {
    const viewer = seed({ 'notes/n1': noteDoc({ access: 'link-view' }) })
    expect((await op(viewer, { senderUid: 'lector' })).status).toBe(403)

    const editor = seed({ 'notes/n1': noteDoc({ access: 'link-edit' }) })
    expect((await op(editor, { senderUid: 'lector' })).ok).toBe(true)
  })

  it('paga el dueño del documento, no quien escribe (D7)', async () => {
    const store = seed({
      'notes/n1': noteDoc({ memberIds: ['owner', 'guest'], roles: { owner: 'owner', guest: 'editor' } }),
      'credits/owner': { balanceUsd: 3 },
      'credits/guest': { balanceUsd: 99 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
    })
    const result = await op(store, { senderUid: 'guest' })

    expect(result.ok).toBe(true)
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: roundUsd(3 - PRICES.write) })
    expect(store.docs.get('credits/guest')).toMatchObject({ balanceUsd: 99 })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS + 1 })
  })

  it('la carpeta manda cuando la nota hereda su ACL', async () => {
    const store = createMemoryStore({
      'notes/n1': noteDoc({ aclSource: 'folder', folderId: 'f1' }),
      'folders/f1': { ownerId: 'owner', memberIds: ['owner'], roles: { owner: 'owner' }, access: 'link-view' },
    })
    const result = await op(store, { senderUid: 'lector' })
    expect(result.status).toBe(403)
  })

  it('el admin no paga ni tiene tope (D11)', async () => {
    const store = seed({
      'admins/owner': { createdAt: '2026-11-01T00:00:00.000Z' },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS - 1000 },
    })
    const result = await op(store)

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(0)
    expect(result.state).toBe('admin')
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS - 999 })
    expect([...store.docs.keys()].some((path) => path.includes('/ledger/'))).toBe(false)
  })
})

describe('validación y muro de storage', () => {
  it('un bloque mal formado no se cobra', async () => {
    const store = seed()
    const result = await op(store, { payload: block({ hash: 'ZZZ' }) })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-hash' })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(false)
  })

  it('rechaza la escritura que cruza los 100 MB y no borra nada', async () => {
    const store = seed({
      'allowance/owner': { storageBytes: STORAGE_LIMIT_BYTES - 4 },
    })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodycccccccc',
      payload: { markdown: 'x'.repeat(10) },
      emailVerified: true,
      now,
    })
    expect(result).toMatchObject({ ok: false, status: 402, error: 'storage-over', state: 'storage-over' })
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: STORAGE_LIMIT_BYTES - 4 })
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
  })

  it('una cuenta con saldo escribe por encima de los 100 MB', async () => {
    const store = seed({
      'allowance/owner': { storageBytes: STORAGE_LIMIT_BYTES },
      'credits/owner': { balanceUsd: 1 },
    })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodystoraggg',
      payload: { markdown: 'x'.repeat(10) },
      emailVerified: true,
      now,
    })

    // El muro es antabuso de la cuenta gratis, no facturación (P1 #16).
    expect(result.ok).toBe(true)
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: STORAGE_LIMIT_BYTES + 10 })
  })

  it('un saldo vencido no abre el muro', async () => {
    const store = seed({
      'allowance/owner': { storageBytes: STORAGE_LIMIT_BYTES },
      'credits/owner': { balanceUsd: 5, expiresAt: '2026-01-01T00:00:00.000Z' },
    })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodyvencidx',
      payload: { markdown: 'x'.repeat(10) },
      emailVerified: true,
      now,
    })

    expect(result).toMatchObject({ ok: false, status: 402, state: 'storage-over' })
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: STORAGE_LIMIT_BYTES })
  })

  it('acepta la escritura que entra justo bajo el muro', async () => {
    const store = seed({ 'allowance/owner': { storageBytes: STORAGE_LIMIT_BYTES - 10 } })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodydddddddd',
      payload: { markdown: 'x'.repeat(10) },
      emailVerified: true,
      now,
    })
    expect(result.ok).toBe(true)
    expect(store.docs.get('allowance/owner')).toMatchObject({ storageBytes: STORAGE_LIMIT_BYTES })
  })
})

describe('validación del body (P0: topes alineados con firestore.rules)', () => {
  const saveBody = (store: ReturnType<typeof seed>, payload: Record<string, unknown>) =>
    executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodyeeeeeeee',
      payload,
      emailVerified: true,
      now,
    })

  it('un maxChars gigante no sube el techo: manda el límite duro', async () => {
    const store = seed()
    const result = await saveBody(store, {
      markdown: 'x'.repeat(HARD_MAX_MARKDOWN + 1),
      maxChars: 9_999_999,
    })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-markdown-length' })
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
    // Rechazar tampoco cobra: la cuota del día queda intacta.
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toBeUndefined()
  })

  it('el cliente puede bajar el techo, nunca subirlo', async () => {
    const store = seed()
    const result = await saveBody(store, { markdown: 'x'.repeat(11), maxChars: 10 })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-markdown-length' })
  })

  it('un canvas entra hasta el techo duro y se cobra', async () => {
    const store = seed()
    const result = await saveBody(store, {
      markdown: 'x'.repeat(HARD_MAX_MARKDOWN),
      maxChars: HARD_MAX_MARKDOWN,
    })
    expect(result.ok).toBe(true)
    expect(result.allowance.humanOps).toBe(3)
    expect(store.docs.get('notes/n1')).toMatchObject({ markdownBytes: HARD_MAX_MARKDOWN })
  })

  it('una nota normal sigue cortando en el tope por defecto', async () => {
    const store = seed()
    const result = await saveBody(store, { markdown: 'x'.repeat(DEFAULT_MAX_MARKDOWN + 1) })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-markdown-length' })
  })

  it('acepta un título de 300 caracteres y rechaza 301', async () => {
    const store = seed()
    const largo = await saveBody(store, { markdown: 'hola', title: 't'.repeat(301) })
    expect(largo).toMatchObject({ ok: false, status: 400, error: 'invalid-title' })
    expect(store.docs.get('notes/n1')).toMatchObject({ title: 'Nota' })

    const justo = await saveBody(store, {
      markdown: 'hola',
      title: 't'.repeat(MAX_TITLE_CHARS),
      opId: 'op_bodyffffffff',
    })
    expect(justo.ok).toBe(true)
    expect(store.docs.get('notes/n1')).toMatchObject({ title: 't'.repeat(MAX_TITLE_CHARS) })
  })

  it('acepta 30 tags y rechaza 31', async () => {
    const store = seed()
    const tags = Array.from({ length: 31 }, (_, i) => `tag${i}`)
    const result = await saveBody(store, { markdown: 'hola', tags })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-tags' })
    expect((await saveBody(store, { markdown: 'hola', tags: tags.slice(0, 30) })).ok).toBe(true)
  })
})

// Ticket #16 (P1): el recibo de idempotencia no tenía vencimiento y se
// acumulaba para siempre. `expireAt` + la política TTL de `firestore.indexes.json`
// lo borran a los 7 días.
describe('TTL de proxyOps (P1 #16)', () => {
  it('el recibo de un body vence a los 7 días', async () => {
    const store = seed()
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_bodytttttttt',
      payload: { markdown: 'hola' },
      emailVerified: true,
      now,
    })

    expect(result.ok).toBe(true)
    const receipt = store.docs.get('proxyOps/owner_op_bodytttttttt')
    expect(receipt).toMatchObject({ kind: 'body', writes: 3, deletes: 0, ops: 3, id: 'op_bodytttttttt' })
    expect(receipt?.expireAt).toBeInstanceOf(Date)
    expect(receipt?.expireAt.getTime()).toBe(now.getTime() + PROXY_OP_TTL_DAYS * 24 * 60 * 60 * 1000)
    expect(proxyOpExpiry(now).getTime()).toBe(receipt?.expireAt.getTime())
  })

  it('el recibo de una compactación cuenta los borrados', async () => {
    const store = seed({ 'notes/n1/updates/b1': { v: 1, jid: 1 } })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'compact',
      opId: 'op_compactttttt',
      payload: {
        blockIds: ['b1'],
        manifest: { epoch: 1, snapshot: 'AAAA', stateVector: 'BBBB', jid: 1, bytes: 1, clientId: 1 },
      },
      emailVerified: true,
      now,
    })

    expect(result.ok).toBe(true)
    expect(store.docs.get('proxyOps/owner_op_compactttttt')).toMatchObject({ ops: 2, writes: 1, deletes: 1 })
  })
})

describe('recargas (E6)', () => {
  it('acredita saldo, escribe el libro y vence a 24 meses', async () => {
    const store = seed()
    const result = await creditTopUp(store, {
      uid: 'owner',
      amountUsd: 15,
      eventId: 'evt_1',
      provider: 'lemonsqueezy',
      now,
    })

    expect(result).toMatchObject({ ok: true, idempotent: false, balanceUsd: 15 })
    expect(store.docs.get('credits/owner')).toMatchObject({
      balanceUsd: 15,
      totalToppedUpUsd: 15,
      expiresAt: expiryFrom(now).toISOString(),
    })
    expect(expiryFrom(now).toISOString()).toBe('2028-11-23T00:00:00.000Z')
    const ledger = [...store.docs.entries()].filter(([path]) => path.startsWith('credits/owner/ledger/'))
    expect(ledger[0][1]).toMatchObject({ kind: 'topup', amountUsd: 15, provider: 'lemonsqueezy' })
  })

  it('el mismo evento dos veces no duplica la plata', async () => {
    const store = seed()
    await creditTopUp(store, { uid: 'owner', amountUsd: 5, eventId: 'evt_2', now })
    const again = await creditTopUp(store, { uid: 'owner', amountUsd: 5, eventId: 'evt_2', now })

    expect(again.idempotent).toBe(true)
    expect(store.docs.get('credits/owner')).toMatchObject({ balanceUsd: 5, totalToppedUpUsd: 5 })
    expect(
      [...store.docs.keys()].filter((path) => path.startsWith('credits/owner/ledger/'))
    ).toHaveLength(1)
  })

  it('rechaza un monto bajo el mínimo o sin uid', async () => {
    const store = seed()
    // El pack más barato es $5: por debajo de eso no hay acreditación.
    await expect(creditTopUp(store, { uid: 'owner', amountUsd: 0.5, eventId: 'e', now })).rejects.toThrow(
      'amount-below-minimum'
    )
    await expect(creditTopUp(store, { uid: 'owner', amountUsd: 1, eventId: 'e1', now })).rejects.toThrow(
      'amount-below-minimum'
    )
    await expect(creditTopUp(store, { uid: 'owner', amountUsd: 4.99, eventId: 'e2', now })).rejects.toThrow(
      'amount-below-minimum'
    )
    await expect(creditTopUp(store, { uid: 'owner', amountUsd: 5, eventId: 'e3', now })).resolves.toMatchObject({
      balanceUsd: 5,
    })
    await expect(creditTopUp(store, { uid: '', amountUsd: 5, eventId: 'e', now })).rejects.toThrow(
      'missing-uid'
    )
  })
})

describe('lectura del estado', () => {
  it('describe la cuenta sin escribir nada', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 1.25 },
      'allowance/owner': { storageBytes: 2048 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 3 },
    })
    const account = await describeAccount(store, 'owner', { now })

    expect(account).toMatchObject({
      day: DAY,
      humanOps: 3,
      opsUsed: 3,
      remaining: FREE_HUMAN_OPS - 3,
      storageBytes: 2048,
      balanceUsd: 1.25,
      expiresAt: null,
      expired: false,
      state: 'free',
      admin: false,
    })
  })

  it('reporta 0 y `expired` cuando el saldo venció (P1 #16)', async () => {
    const store = seed({
      'credits/owner': { balanceUsd: 4, expiresAt: '2026-11-01T00:00:00.000Z' },
    })
    const account = await describeAccount(store, 'owner', { now })

    // Es el criterio de aceptación: no se puede gastar y `/v1/account` dice 0.
    expect(account).toMatchObject({
      balanceUsd: 0,
      expired: true,
      expiresAt: '2026-11-01T00:00:00.000Z',
      state: 'free',
    })
  })
})

describe('compactación por el proxy (E5)', () => {
  const manifest = {
    epoch: 1,
    snapshot: 'AAAA',
    stateVector: 'BBBB',
    jid: 3,
    bytes: 3,
    clientId: 9,
  }
  const blockDoc = (jid: number) => ({
    v: 1,
    jid,
    hash: '0123456789ab',
    bytes: 3,
    data: 'AQID',
    clientId: 1,
    createdAt: now,
  })

  const compact = (store: ReturnType<typeof seed>, input: Record<string, unknown> = {}) =>
    executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'compact',
      opId: 'op_compactaaaaa',
      payload: { blockIds: ['b1', 'b2'], manifest },
      emailVerified: true,
      now,
      ...input,
    })

  it('escribe el manifest y borra solo los ids plegados en el snapshot', async () => {
    const store = seed({
      'notes/n1/updates/b1': blockDoc(1),
      'notes/n1/updates/b2': blockDoc(2),
      'notes/n1/updates/b3': blockDoc(3),
    })
    const result = await compact(store)

    expect(result.ok).toBe(true)
    // 1 escritura (manifest) + 2 borrados.
    expect(result.allowance.humanOps).toBe(3)
    expect(result.chargeUsd).toBe(0)
    expect(store.docs.has('notes/n1/updates/b1')).toBe(false)
    expect(store.docs.has('notes/n1/updates/b2')).toBe(false)
    expect(store.docs.has('notes/n1/updates/b3')).toBe(true)
    expect(store.docs.get('notes/n1/collab/manifest')).toMatchObject({
      epoch: 1,
      snapshot: 'AAAA',
      jid: 3,
    })
  })

  it('pasada la cuota cobra los borrados a $0,10/100k', async () => {
    const store = seed({
      'notes/n1/updates/b1': blockDoc(1),
      'notes/n1/updates/b2': blockDoc(2),
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS - 1, writes: FREE_HUMAN_OPS - 1, deletes: 0 },
      'credits/owner': { balanceUsd: 1 },
    })
    const result = await compact(store)

    expect(result.ok).toBe(true)
    // Quedaba 1 op gratis: la paga el manifest, los 2 borrados se cobran.
    expect(result.chargeUsd).toBe(roundUsd(2 * PRICES.delete))
    expect(result.allowance).toMatchObject({ humanOps: FREE_HUMAN_OPS + 2, writes: FREE_HUMAN_OPS, deletes: 2 })
  })

  it('rechaza más de 400 ids y no borra nada', async () => {
    const store = seed({ 'notes/n1/updates/b1': blockDoc(1) })
    const ids = Array.from({ length: 401 }, (_, i) => `b${i + 1}`)
    const result = await compact(store, { payload: { blockIds: ids, manifest } })

    expect(result).toMatchObject({ ok: false, status: 400, error: 'too-many-block-ids' })
    expect(store.docs.has('notes/n1/updates/b1')).toBe(true)
  })

  it('un manifest inválido no borra ni cobra', async () => {
    const store = seed({ 'notes/n1/updates/b1': blockDoc(1) })
    const result = await compact(store, {
      payload: { blockIds: ['b1'], manifest: { ...manifest, epoch: 2 } },
    })

    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid-epoch' })
    expect(store.docs.has('notes/n1/updates/b1')).toBe(true)
    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)
  })

  it('un viewer no compacta: borra datos', async () => {
    const store = seed({
      'notes/n1': noteDoc({ access: 'link-view' }),
      'notes/n1/updates/b1': blockDoc(1),
    })
    const result = await compact(store, { senderUid: 'lector' })

    expect(result).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
    expect(store.docs.has('notes/n1/updates/b1')).toBe(true)
  })

  it('el asiento de una compactación suma escrituras y borrados', async () => {
    const store = seed({
      'notes/n1/updates/b1': blockDoc(1),
      'notes/n1/updates/b2': blockDoc(2),
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS - 1 },
      'credits/owner': { balanceUsd: 1 },
    })
    const result = await compact(store)

    expect(result.ok).toBe(true)
    const ledger = [...store.docs.entries()].filter(([path]) => path.startsWith('credits/owner/ledger/'))
    expect(ledger).toHaveLength(1)
    // 1 escritura (manifest) + 2 borrados, no solo `writes` (P1 #16).
    expect(ledger[0][1]).toMatchObject({ kind: 'usage', opKind: 'compact', writes: 1, deletes: 2, ops: 3 })
  })

  it('el mismo opId no vuelve a borrar ni a cobrar', async () => {
    const store = seed({
      'notes/n1/updates/b1': blockDoc(1),
      'notes/n1/updates/b2': blockDoc(2),
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: FREE_HUMAN_OPS },
      'credits/owner': { balanceUsd: 1 },
    })
    const first = await compact(store)
    const second = await compact(store)

    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: true, idempotent: true, chargeUsd: 0 })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS + 3 })
  })
})

// Ticket #15 (P0): borrar una nota tiene que devolver el stock. Antes solo el
// `body` movía `allowance/{uid}.storageBytes`, así que una cuenta que borraba
// notas se quedaba cobrando bytes que ya no existían — y en `storage-over` no
// había forma de salir.
describe('borrar una nota (P0 #15)', () => {
  const resolveStock = (store: ReturnType<typeof seed>) => store.docs.get('allowance/owner')?.storageBytes

  const remove = (store: ReturnType<typeof seed>, input: Record<string, unknown> = {}) =>
    deleteNoteOperation(store, { senderUid: 'owner', noteId: 'n1', ...input })

  const saveBody = (store: ReturnType<typeof seed>, noteId: string, markdown: string, opId: string) =>
    executeNoteOperation(store, {
      senderUid: 'owner',
      noteId,
      kind: 'body',
      opId,
      payload: { markdown },
      emailVerified: true,
      now,
    })

  it('borra la nota con su cuerpo y devuelve los bytes al stock', async () => {
    const store = seed({
      'notes/n1/body/main': { markdown: '# hola\n', chars: 7, version: 1 },
      'notes/n1/collab/manifest': { epoch: 1, snapshot: 'AAAA', stateVector: 'BBBB', jid: 3 },
      'notes/n1/updates/b1': { v: 1, jid: 1, hash: '0123456789ab', bytes: 3, data: 'AQID', clientId: 1 },
      'notes/n1/presence/owner': { userId: 'owner', clientId: 1 },
      'allowance/owner': { storageBytes: 100 },
    })
    const result = await remove(store)

    expect(result).toMatchObject({
      ok: true,
      id: 'n1',
      kind: 'delete',
      idempotent: false,
      deleted: true,
      freedBytes: 7,
    })
    expect(store.docs.has('notes/n1')).toBe(false)
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
    expect(store.docs.has('notes/n1/collab/manifest')).toBe(false)
    // El log y la presencia son N documentos: se vacían después del commit.
    expect(store.docs.has('notes/n1/updates/b1')).toBe(false)
    expect(store.docs.has('notes/n1/presence/owner')).toBe(false)
    expect(resolveStock(store)).toBe(93)
  })

  it('cuenta una nota vieja que todavía lleva el markdown en el documento', async () => {
    const store = seed({
      // 2 caracteres, 4 bytes UTF-8: el stock se mide en bytes, no en caracteres.
      'notes/n1': noteDoc({ markdown: 'áé' }),
      'allowance/owner': { storageBytes: 10 },
    })
    const result = await remove(store)

    expect(result.freedBytes).toBe(4)
    expect(resolveStock(store)).toBe(6)
  })

  it('nunca deja el stock bajo cero', async () => {
    const store = seed({
      // El stock se desvió (o la nota se escribió antes del proxy): 10 bytes en
      // una cuenta con 3 sería un stock negativo, y el stock negativo es saldo.
      'notes/n1/body/main': { markdown: '0123456789' },
      'allowance/owner': { storageBytes: 3 },
    })
    const result = await remove(store)

    expect(result.freedBytes).toBe(10)
    expect(resolveStock(store)).toBe(0)
  })

  it('solo el dueño borra: el editor invitado no hace desaparecer la nota', async () => {
    const store = seed({
      'notes/n1': noteDoc({
        ownerId: 'otro',
        memberIds: ['otro', 'owner'],
        roles: { otro: 'owner', owner: 'editor' },
      }),
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/otro': { storageBytes: 4 },
    })
    const result = await remove(store)

    expect(result).toMatchObject({ ok: false, status: 403, error: 'forbidden' })
    expect(store.docs.has('notes/n1')).toBe(true)
    expect(store.docs.has('notes/n1/body/main')).toBe(true)
    expect(store.docs.get('allowance/otro')).toMatchObject({ storageBytes: 4 })
  })

  it('un borrado repetido responde idempotente y no descuenta dos veces', async () => {
    const store = seed({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 10 },
    })
    const first = await remove(store)
    const again = await remove(store)

    expect(first).toMatchObject({ ok: true, idempotent: false, deleted: true })
    expect(again).toMatchObject({ ok: true, idempotent: true, deleted: false, freedBytes: 0 })
    expect(resolveStock(store)).toBe(6)
  })

  it('una cuenta en storage-over borra y vuelve a escribir en el acto', async () => {
    const store = seed({
      'notes/n2': noteDoc(),
      'notes/n1/body/main': { markdown: '0123456789' },
      'allowance/owner': { storageBytes: STORAGE_LIMIT_BYTES },
    })

    // Con el muro arriba, cualquier byte nuevo se rechaza.
    const blocked = await saveBody(store, 'n2', 'x', 'op_bodyffffffff')
    expect(blocked).toMatchObject({ ok: false, status: 402, state: 'storage-over' })

    const removed = await remove(store)
    expect(removed.freedBytes).toBe(10)
    expect(resolveStock(store)).toBe(STORAGE_LIMIT_BYTES - 10)

    // Y el borrado destraba la escritura sin que pase nada más.
    const written = await saveBody(store, 'n2', 'x', 'op_bodyffffffff')
    expect(written.ok).toBe(true)
    expect(resolveStock(store)).toBe(STORAGE_LIMIT_BYTES - 9)
  })

  it('borrar no consume cuota ni cobra: es el camino de salida', async () => {
    const store = seed({
      'notes/n1/body/main': { markdown: 'hola' },
      [`allowance/owner/days/${DAY}`]: {
        day: DAY,
        humanOps: FREE_HUMAN_OPS,
        writes: FREE_HUMAN_OPS,
        quota: FREE_HUMAN_OPS,
      },
      'credits/owner': { balanceUsd: 0 },
    })
    const result = await remove(store)

    // Sin saldo y con la cuota agotada el borrado pasa igual: si costara una
    // operación, la cuenta quedaría encerrada justo cuando necesita salir.
    expect(result).toMatchObject({ ok: true, deleted: true, freedBytes: 4 })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: FREE_HUMAN_OPS })
    expect([...store.docs.keys()].some((path) => path.includes('/ledger/'))).toBe(false)
  })

  it('valida el id y la sesión antes de tocar nada', async () => {
    const store = seed({ 'allowance/owner': { storageBytes: 10 } })
    expect(await remove(store, { senderUid: '' })).toMatchObject({ ok: false, status: 401 })
    expect(await remove(store, { noteId: 'n1/collab/manifest' })).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid-note',
    })
    expect(store.docs.has('notes/n1')).toBe(true)
    expect(resolveStock(store)).toBe(10)
  })

  it('la reconciliación suma los bytes de cada nota por dueño', () => {
    // La regla del proxy (`utf8Bytes`), aplicada por `scripts/reconcile-storage.mjs`:
    // las notas sin dueño y los bytes inválidos no inventan stock.
    expect(
      aggregateStorage([
        { ownerId: 'a', bytes: 10 },
        { ownerId: 'b', bytes: 4 },
        { ownerId: 'a', bytes: 5 },
        { ownerId: '', bytes: 99 },
        { bytes: 7 },
        { ownerId: 'c', bytes: -3 },
      ])
    ).toEqual({ a: 15, b: 4, c: 0 })
  })
})

describe('operaciones de agente (Stage E4)', () => {
  it('cuenta agentOps en allowance sin tocar humanOps', async () => {
    const store = seed({ 'notes/n1': noteDoc({ version: 2 }) })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_agent000001',
      actor: 'agent',
      payload: { markdown: '# agente', version: 3, expectedVersion: 2 },
      now,
    })

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(0)
    expect(result.state).toBe('free')
    expect(result.allowance).toMatchObject({
      day: DAY,
      humanOps: 0,
      agentOps: 1,
      agentQuota: FREE_AGENT_OPS,
      agentRemaining: FREE_AGENT_OPS - 1,
    })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({
      humanOps: 0,
      agentOps: 1,
    })

    const account = await describeAccount(store, 'owner', { now })
    expect(account).toMatchObject({
      humanOps: 0,
      agentOps: 1,
      agentQuota: FREE_AGENT_OPS,
      agentRemaining: FREE_AGENT_OPS - 1,
    })
  })

  it('el plan humano (D15) no cubre operaciones de agente', async () => {
    const store = seed({
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: FREE_AGENT_OPS },
      'credits/owner': { balanceUsd: 0 },
    })
    const claims = {
      subscription: true,
      subscriptionUntil: Math.floor(now.getTime() / 1000) + 86_400,
    }

    const rejected = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_agent_sub_01',
      actor: 'agent',
      claims,
      emailVerified: true,
      payload: { markdown: 'hola' },
      now,
    })

    expect(rejected).toMatchObject({
      ok: false,
      status: 402,
      error: 'no-funds',
      state: 'free-exhausted',
    })
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
  })

  it('pasada la cuota de agente debita del saldo prepago y registra actor: agent', async () => {
    const store = seed({
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: FREE_AGENT_OPS },
      'credits/owner': { balanceUsd: 2, totalToppedUpUsd: 5 },
    })

    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_agent_pay_01',
      actor: 'agent',
      payload: { markdown: 'contenido pago' },
      now,
    })

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(roundUsd(3 * PRICES.write))
    expect(result.balanceUsd).toBe(roundUsd(2 - 3 * PRICES.write))
    expect(result.state).toBe('paid')
    expect(result.allowance).toMatchObject({ humanOps: 0, agentOps: FREE_AGENT_OPS + 1 })

    const ledger = [...store.docs.entries()].filter(([path]) =>
      path.startsWith('credits/owner/ledger/')
    )
    expect(ledger).toHaveLength(1)
    expect(ledger[0][1]).toMatchObject({
      kind: 'usage',
      actor: 'agent',
      amountUsd: -roundUsd(3 * PRICES.write),
    })
  })

  it('rechaza con 409 precondition-failed sin cobrar cuando expectedVersion o expectedUpdateTime no coinciden', async () => {
    const updatedAt = new Date('2026-11-23T09:00:00.000Z')
    const store = seed({ 'notes/n1': noteDoc({ version: 4, updatedAt }) })

    const staleVersion = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_stale_ver_01',
      actor: 'agent',
      payload: { markdown: 'nuevo', version: 4, expectedVersion: 3 },
      now,
    })
    expect(staleVersion).toMatchObject({
      ok: false,
      status: 409,
      error: 'precondition-failed',
      currentVersion: 4,
    })

    const staleTime = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_stale_time_1',
      actor: 'agent',
      payload: {
        markdown: 'nuevo',
        version: 5,
        expectedVersion: 4,
        expectedUpdateTime: '2026-11-23T08:00:00.000Z',
      },
      now,
    })
    expect(staleTime).toMatchObject({ ok: false, status: 409, error: 'precondition-failed' })
    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)

    // Matching preconditions succeed, and replaying the same opId is idempotent
    // even though the note version has now advanced to 5.
    const okInput = {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_good_cas_001',
      actor: 'agent',
      payload: {
        markdown: 'nuevo',
        version: 5,
        expectedVersion: 4,
        expectedUpdateTime: updatedAt.toISOString(),
      },
      now,
    }
    const first = await executeNoteOperation(store, okInput)
    expect(first.ok).toBe(true)
    const replay = await executeNoteOperation(store, okInput)
    expect(replay).toMatchObject({ ok: true, idempotent: true, chargeUsd: 0 })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ agentOps: 1 })
  })

  it('falla cerrado si expectedUpdateTime no puede verificarse (store sin updateTime)', async () => {
    // Sin updatedAt/updateTime el store no puede comparar: antes se aceptaba la escritura.
    const store = seed({ 'notes/n1': noteDoc({ version: 4 }) })
    const result = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_no_updtime_01',
      actor: 'agent',
      payload: {
        markdown: 'no debe escribirse',
        version: 5,
        expectedVersion: 4,
        expectedUpdateTime: '1999-01-01T00:00:00.000000Z',
      },
      now,
    })
    expect(result).toMatchObject({ ok: false, status: 409, error: 'precondition-failed' })
    expect(store.docs.has('notes/n1/body/main')).toBe(false)
    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)
  })

  it('cobra y frena el borrado de agente al alcanzar agentQuota (B1)', async () => {
    const storeUnderCap = seed({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
    })
    const freeDel = await deleteNoteOperation(storeUnderCap, {
      senderUid: 'owner',
      noteId: 'n1',
      actor: 'agent',
      now,
    })
    expect(freeDel).toMatchObject({
      ok: true,
      deleted: true,
      chargeUsd: 0,
      freedBytes: 4,
      allowance: { humanOps: 0, agentOps: 1, deletes: 1 },
    })
    expect(storeUnderCap.docs.has('notes/n1')).toBe(false)
    expect(storeUnderCap.docs.get('allowance/owner')).toMatchObject({ storageBytes: 0 })

    // Al tope de cuota sin saldo: 402 y la nota permanece intacta.
    const storeAtCap = seed({
      'notes/n1/body/main': { markdown: 'no borrar' },
      'allowance/owner': { storageBytes: 9 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: FREE_AGENT_OPS },
      'credits/owner': { balanceUsd: 0 },
    })
    const blocked = await deleteNoteOperation(storeAtCap, {
      senderUid: 'owner',
      noteId: 'n1',
      actor: 'agent',
      now,
    })
    expect(blocked).toMatchObject({
      ok: false,
      status: 402,
      error: 'no-funds',
      state: 'free-exhausted',
    })
    expect(storeAtCap.docs.has('notes/n1')).toBe(true)
    expect(storeAtCap.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({
      agentOps: FREE_AGENT_OPS,
    })
    expect(storeAtCap.docs.get('allowance/owner')).toMatchObject({ storageBytes: 9 })

    // Al tope con saldo: borra, incrementa agentOps y debita PRICES.delete.
    const storePaid = seed({
      'notes/n1/body/main': { markdown: 'pago' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: FREE_AGENT_OPS },
      'credits/owner': { balanceUsd: 2, totalToppedUpUsd: 5 },
    })
    const paid = await deleteNoteOperation(storePaid, {
      senderUid: 'owner',
      noteId: 'n1',
      actor: 'agent',
      now,
    })
    expect(paid).toMatchObject({
      ok: true,
      deleted: true,
      chargeUsd: roundUsd(PRICES.delete),
      balanceUsd: roundUsd(2 - PRICES.delete),
      state: 'paid',
      allowance: { humanOps: 0, agentOps: FREE_AGENT_OPS + 1, deletes: 1 },
    })
    expect(storePaid.docs.has('notes/n1')).toBe(false)
    const ledger = [...storePaid.docs.entries()].filter(([path]) =>
      path.startsWith('credits/owner/ledger/')
    )
    expect(ledger).toHaveLength(1)
    expect(ledger[0][1]).toMatchObject({
      kind: 'usage',
      opKind: 'delete',
      actor: 'agent',
      writes: 0,
      deletes: 1,
      ops: 1,
      amountUsd: -roundUsd(PRICES.delete),
    })
  })

  it('el claim verificado agent: true no se puede evadir omitiendo actor (B2)', async () => {
    const store = seed({
      'notes/n1/body/main': { markdown: 'hola' },
      'allowance/owner': { storageBytes: 4 },
      [`allowance/owner/days/${DAY}`]: { day: DAY, humanOps: 0, agentOps: FREE_AGENT_OPS },
      'credits/owner': { balanceUsd: 0 },
    })
    const agentClaims = {
      agent: true,
      firebase: { sign_in_provider: 'google.com' },
      subscription: true,
      subscriptionUntil: Math.floor(now.getTime() / 1000) + 86_400,
    }

    const writeBlocked = await executeNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      kind: 'body',
      opId: 'op_agent_claim_01',
      claims: agentClaims,
      emailVerified: true,
      payload: { markdown: 'bypass' },
      now,
    })
    expect(writeBlocked).toMatchObject({
      ok: false,
      status: 402,
      error: 'no-funds',
      state: 'free-exhausted',
    })
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({
      humanOps: 0,
      agentOps: FREE_AGENT_OPS,
    })

    const deleteBlocked = await deleteNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      claims: agentClaims,
      now,
    })
    expect(deleteBlocked).toMatchObject({
      ok: false,
      status: 402,
      error: 'no-funds',
      state: 'free-exhausted',
    })
    expect(store.docs.has('notes/n1')).toBe(true)
  })
})

describe('emailVerified para cuota gratuita (#20)', () => {
  it('una cuenta sin email verificado no reclama cuota gratis y no escribe', async () => {
    const store = seed()
    const result = await op(store, { emailVerified: false })

    expect(result).toMatchObject({
      ok: false,
      status: 403,
      error: 'email-not-verified',
      state: 'email-unverified',
      allowance: { quota: 0, remaining: 0 },
    })
    expect(store.docs.has('notes/n1/updates/op_aaaaaaaaaaaa')).toBe(false)
    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)
  })

  it('una cuenta sin email verificado puede escribir en un doc ajeno pagado por el dueño (D7)', async () => {
    const store = seed({
      'notes/n1': noteDoc({
        ownerId: 'owner',
        memberIds: ['owner', 'guest'],
        roles: { owner: 'owner', guest: 'editor' },
      }),
    })
    const result = await op(store, { senderUid: 'guest', emailVerified: false })

    expect(result.ok).toBe(true)
    expect(result.state).toBe('free')
    expect(store.docs.get(`allowance/owner/days/${DAY}`)).toMatchObject({ humanOps: 1 })
  })

  it('una cuenta sin email verificado con saldo pago paga su propia operación', async () => {
    const store = seed({ 'credits/owner': { balanceUsd: 1 } })
    const result = await op(store, { emailVerified: false })

    expect(result.ok).toBe(true)
    expect(result.chargeUsd).toBe(PRICES.write)
    expect(store.docs.get('credits/owner')).toMatchObject({
      balanceUsd: roundUsd(1 - PRICES.write),
    })
  })

  it('describeAccount informa emailVerified=false y cuota 0', async () => {
    const store = seed()
    const account = await describeAccount(store, 'owner', { now, emailVerified: false })
    expect(account).toMatchObject({
      emailVerified: false,
      quota: 0,
      remaining: 0,
      state: 'email-unverified',
    })
  })
})

describe('encrypted notes guards (fmd1)', () => {
  const makeFmd1 = (flags = 0, payloadBytes = 16) => {
    const buf = Buffer.alloc(3 + 4 + 12 + payloadBytes + 16, 0xab)
    buf[0] = 1
    buf[1] = flags
    buf[2] = 4
    return buf.toString('base64')
  }

  const encryptedNote = () =>
    noteDoc({
      title: '',
      encryption: { v: 1 },
      encryptedMeta: makeFmd1(0, 64),
    })

  it('validBlock/validBody/validCompact rechazan plaintext cuando encrypted=true', () => {
    expect(validBlock(block(), { encrypted: true })).toBe('invalid-encrypted-data')
    expect(validBlock(block({ data: makeFmd1(0, 16) }), { encrypted: true })).toBeNull()

    expect(validBody({ markdown: '# plaintext' }, { encrypted: true })).toBe('invalid-encrypted-markdown')
    expect(validBody({ markdown: makeFmd1(1, 32), title: 'Secret' }, { encrypted: true })).toBe(
      'plaintext-title-forbidden'
    )
    expect(validBody({ markdown: makeFmd1(1, 32), tags: ['work'] }, { encrypted: true })).toBe(
      'plaintext-tags-forbidden'
    )
    expect(
      validBody({ markdown: makeFmd1(1, 32), encryptedMeta: 'plain-title' }, { encrypted: true })
    ).toBe('invalid-encrypted-meta')
    expect(
      validBody(
        { markdown: makeFmd1(1, 32), title: '', tags: [], encryptedMeta: makeFmd1(0, 400) },
        { encrypted: true }
      )
    ).toBeNull()

    expect(
      validCompact(
        {
          blockIds: ['b1'],
          manifest: { epoch: 1, snapshot: 'plain-snap', stateVector: '', jid: 1, bytes: 10, clientId: 1 },
        },
        { encrypted: true }
      )
    ).toBe('invalid-encrypted-snapshot')
    expect(
      validCompact(
        {
          blockIds: ['b1'],
          manifest: { epoch: 1, snapshot: makeFmd1(1, 32), stateVector: '', jid: 1, bytes: 67, clientId: 1 },
        },
        { encrypted: true }
      )
    ).toBeNull()
  })

  it('executeNoteOperation rechaza body, block, manifest y title en texto plano sin cobrar', async () => {
    const store = seed({ 'notes/e1': encryptedNote() })

    const bodyRes = await op(store, {
      noteId: 'e1',
      kind: 'body',
      opId: 'op_enc_body_1',
      payload: { markdown: '# secret plaintext' },
    })
    expect(bodyRes).toMatchObject({ ok: false, status: 400, error: 'invalid-encrypted-markdown' })

    const titleRes = await op(store, {
      noteId: 'e1',
      kind: 'body',
      opId: 'op_enc_title_1',
      payload: { markdown: makeFmd1(1, 32), title: 'Readable title' },
    })
    expect(titleRes).toMatchObject({ ok: false, status: 400, error: 'plaintext-title-forbidden' })

    const blockRes = await op(store, {
      noteId: 'e1',
      kind: 'block',
      opId: 'op_enc_block_1',
      payload: block(),
    })
    expect(blockRes).toMatchObject({ ok: false, status: 400, error: 'invalid-encrypted-data' })

    const compactRes = await op(store, {
      noteId: 'e1',
      kind: 'compact',
      opId: 'op_enc_compact_1',
      payload: {
        blockIds: ['b1'],
        manifest: { epoch: 1, snapshot: 'plain-snap', stateVector: 'sv', jid: 1, bytes: 10, clientId: 1 },
      },
    })
    expect(compactRes).toMatchObject({ ok: false, status: 400, error: 'invalid-encrypted-snapshot' })

    expect(store.docs.has(`allowance/owner/days/${DAY}`)).toBe(false)
  })

  it('executeNoteOperation acepta escrituras fmd1 y preserva la marca encryption', async () => {
    const store = seed({ 'notes/e1': encryptedNote() })
    const meta = makeFmd1(0, 400)
    const body = makeFmd1(1, 64)

    const bodyRes = await op(store, {
      noteId: 'e1',
      kind: 'body',
      opId: 'op_enc_ok_body',
      payload: { markdown: body, title: '', tags: [], encryptedMeta: meta, version: 2 },
    })
    expect(bodyRes.ok).toBe(true)
    expect(store.docs.get('notes/e1')).toMatchObject({
      encryption: { v: 1 },
      encryptedMeta: meta,
      title: '',
      version: 2,
    })
    expect(store.docs.get('notes/e1/body/main')).toMatchObject({ markdown: body })

    const blockRes = await op(store, {
      noteId: 'e1',
      kind: 'block',
      opId: 'op_enc_ok_block',
      payload: block({ data: makeFmd1(0, 24) }),
    })
    expect(blockRes.ok).toBe(true)

    const compactRes = await op(store, {
      noteId: 'e1',
      kind: 'compact',
      opId: 'op_enc_ok_compact',
      payload: {
        blockIds: ['op_enc_ok_block'],
        manifest: { epoch: 1, snapshot: makeFmd1(1, 48), stateVector: '', jid: 1, bytes: 83, clientId: 42 },
      },
    })
    expect(compactRes.ok).toBe(true)
  })

  it('mantiene las notas en texto plano sin cambios', async () => {
    const store = seed()
    const bodyRes = await op(store, {
      noteId: 'n1',
      kind: 'body',
      opId: 'op_plain_body_1',
      payload: { markdown: '# hello plaintext', title: 'Plain', tags: ['a'] },
    })
    expect(bodyRes.ok).toBe(true)
    expect((await op(store, { noteId: 'n1', kind: 'block', opId: 'op_plain_block_1' })).ok).toBe(true)
  })
})
