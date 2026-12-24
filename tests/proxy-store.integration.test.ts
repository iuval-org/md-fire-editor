// Adaptador real del proxy (`server/src/firestore.mjs`) contra un Firestore de
// verdad: transacción, idempotencia, débito, libro, `DELETE_FIELD` del markdown
// y stock de storage. Corre contra el emulador porque el Admin SDK necesita un
// proyecto; con el emulador no hay credenciales de por medio.
//
//   npm run test:proxy:store      (requiere `npm --prefix server install`)
//
// No es un test de rules: el Admin SDK las saltea a propósito. Eso es
// exactamente lo que hay que probar: el proxy escribe lo que el cliente no puede.
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const requireServer = createRequire(resolve(__dirname, '..', 'server', 'package.json'))

let admin: {
  app: { initializeApp: Function; applicationDefault: Function; getApps: Function }
  firestore: { getFirestore: Function }
} | null = null
try {
  admin = {
    app: requireServer('firebase-admin/app'),
    firestore: requireServer('firebase-admin/firestore'),
  }
} catch {
  admin = null
}

const PROJECT = process.env.GCLOUD_PROJECT || 'demo-firemd'

// Sin `firebase-admin` instalado el archivo se saltea entero.
const suite = admin && process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip

suite('store real de Firestore', () => {
  const day = new Date().toISOString().slice(0, 10)
  const uid = `smoke-${Math.random().toString(36).slice(2, 10)}`
  const noteId = `smoke-note-${Math.random().toString(36).slice(2, 10)}`
  const block = { v: 1, jid: 1, hash: '0123456789ab', bytes: 3, data: 'AQID', clientId: 1 }

  let db: any
  let store: any
  let executeNoteOperation: any
  let deleteNoteOperation: any
  let purgeExpiredTrash: any
  let FREE_HUMAN_OPS: number

  const op = (opId: string, kind = 'block', payload: unknown = block) =>
    executeNoteOperation(store, { senderUid: uid, noteId, kind, opId, payload, emailVerified: true })

  beforeAll(async () => {
    admin!.app.initializeApp({ projectId: PROJECT, credential: admin!.app.applicationDefault() })
    db = admin!.firestore.getFirestore()
    ;({ createFirestoreStore: store } = await import('../server/src/firestore.mjs'))
    store = await store()
    ;({ executeNoteOperation, deleteNoteOperation, purgeExpiredTrash, FREE_HUMAN_OPS } = await import(
      '../server/src/core.mjs'
    ))

    await db.doc(`notes/${noteId}`).set({
      ownerId: uid,
      folderId: null,
      aclSource: 'own',
      memberIds: [uid],
      roles: { [uid]: 'owner' },
      access: 'restricted',
      title: 'smoke',
      version: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  })

  afterAll(async () => {
    const refs: any[] = []
    for (const sub of ['updates', 'body']) {
      const snap = await db.collection(`notes/${noteId}/${sub}`).get()
      snap.docs.forEach((doc: any) => refs.push(doc.ref))
    }
    refs.push(db.doc(`notes/${noteId}`))
    for (const path of [`credits/${uid}/ledger`, `credits/${uid}/topups`, `allowance/${uid}/days`]) {
      const snap = await db.collection(path).get()
      snap.docs.forEach((doc: any) => refs.push(doc.ref))
    }
    const ops = await db.collection('proxyOps').where('noteId', '==', noteId).get()
    ops.docs.forEach((doc: any) => refs.push(doc.ref))
    refs.push(db.doc(`credits/${uid}`), db.doc(`allowance/${uid}`))
    for (const ref of refs) await ref.delete().catch(() => undefined)
  })

  it('escribe el bloque, lo cuenta y no cobra dentro de la cuota', async () => {
    const result = await op('op_a1b2c3d4')
    expect(result).toMatchObject({ ok: true, idempotent: false, chargeUsd: 0, state: 'free' })
    expect(result.allowance.opsUsed).toBe(1)

    const stored = (await db.doc(`notes/${noteId}/updates/op_a1b2c3d4`).get()).data()
    expect(stored.hash).toBe(block.hash)
    expect(typeof stored.createdAt.toDate).toBe('function')
  })

  it('el mismo opId no vuelve a contar ni a cobrar', async () => {
    const again = await op('op_a1b2c3d4')
    expect(again).toMatchObject({ ok: true, idempotent: true, chargeUsd: 0 })
    expect(again.allowance.opsUsed).toBe(1)
  })

  it('debita el saldo y escribe el asiento cuando la cuota ya está al tope', async () => {
    await db
      .doc(`allowance/${uid}/days/${day}`)
      .set({ day, humanOps: FREE_HUMAN_OPS, writes: FREE_HUMAN_OPS }, { merge: true })
    await db
      .doc(`credits/${uid}`)
      .set({ balanceUsd: 0.001 }, { merge: true })

    const charged = await op('op_b1b2c3d4')
    expect(charged.chargeUsd).toBeCloseTo(0.000005, 12)

    const credits = (await db.doc(`credits/${uid}`).get()).data()
    expect(credits.balanceUsd).toBeCloseTo(0.000995, 12)
    const ledger = await db.collection(`credits/${uid}/ledger`).get()
    expect(ledger.size).toBe(1)
    expect(ledger.docs[0].data()).toMatchObject({ kind: 'usage', day })
    expect(ledger.docs[0].data().amountUsd).toBeLessThan(0)
  })

  it('guarda el body, migra el markdown fuera de la nota y mueve el stock', async () => {
    const result = await op('op_c1b2c3d4', 'body', { markdown: '# smoke\n\nhola', version: 1 })
    expect(result.ok).toBe(true)

    const body = (await db.doc(`notes/${noteId}/body/main`).get()).data()
    const note = (await db.doc(`notes/${noteId}`).get()).data()
    const allowance = (await db.doc(`allowance/${uid}`).get()).data()
    expect(body.markdown).toBe('# smoke\n\nhola')
    expect(note.markdown).toBeUndefined()
    expect(allowance.storageBytes).toBe(13)
  })

  it('compacta: escribe el manifest y borra los bloques plegados', async () => {
    const result = await op('op_e1b2c3d4', 'compact', {
      blockIds: ['op_a1b2c3d4', 'op_b1b2c3d4'],
      manifest: { epoch: 1, snapshot: 'AAAA', stateVector: 'BBBB', jid: 2, bytes: 3, clientId: 1 },
    })
    expect(result.ok).toBe(true)
    expect(result.allowance.deletes).toBeGreaterThanOrEqual(2)

    expect((await db.doc(`notes/${noteId}/updates/op_a1b2c3d4`).get()).exists).toBe(false)
    expect((await db.doc(`notes/${noteId}/collab/manifest`).get()).data().snapshot).toBe('AAAA')
  })

  it('sin saldo y sobre la cuota rechaza sin escribir', async () => {
    await db.doc(`credits/${uid}`).set({ balanceUsd: 0 }, { merge: true })
    const rejected = await op('op_d1b2c3d4')
    expect(rejected).toMatchObject({ ok: false, status: 402, state: 'free-exhausted' })
    expect((await db.doc(`notes/${noteId}/updates/op_d1b2c3d4`).get()).exists).toBe(false)
  })

  // Ticket #15 (P0): el body sumó 13 bytes al stock y el borrado tiene que sacarlos,
  // con la nota, el body, el manifest y el log en la misma operación.
  it('borra la nota y devuelve los bytes al stock', async () => {
    // Un bloque suelto, escrito sin proxy: es el caso del log que queda colgado.
    await db.doc(`notes/${noteId}/updates/op_z9y8x7w6`).set(block)
    expect((await db.doc(`allowance/${uid}`).get()).data().storageBytes).toBe(13)

    const deleted = await deleteNoteOperation(store, { senderUid: uid, noteId })
    expect(deleted).toMatchObject({
      ok: true,
      id: noteId,
      kind: 'delete',
      idempotent: false,
      deleted: true,
      freedBytes: 13,
    })

    expect((await db.doc(`notes/${noteId}`).get()).exists).toBe(false)
    expect((await db.doc(`notes/${noteId}/body/main`).get()).exists).toBe(false)
    expect((await db.doc(`notes/${noteId}/collab/manifest`).get()).exists).toBe(false)
    expect((await db.collection(`notes/${noteId}/updates`).get()).size).toBe(0)
    expect((await db.doc(`allowance/${uid}`).get()).data().storageBytes).toBe(0)

    const again = await deleteNoteOperation(store, { senderUid: uid, noteId })
    expect(again).toMatchObject({ ok: true, idempotent: true, deleted: false, freedBytes: 0 })
  })

  // Ticket #23: la consulta (rango + cursor) y el `Timestamp` real de `deletedAt`.
  it('la purga programada borra solo lo vencido, página por página', async () => {
    const DAY_MS = 86_400_000
    const now = new Date()
    const ago = (days: number) => new Date(now.getTime() - days * DAY_MS)
    const sameDay = ago(40)
    const trashed: Record<string, Date | null> = {
      [`${noteId}-a`]: sameDay,
      [`${noteId}-b`]: sameDay,
      [`${noteId}-c`]: ago(31),
      [`${noteId}-recent`]: ago(5),
      [`${noteId}-active`]: null,
    }
    for (const [id, deletedAt] of Object.entries(trashed)) {
      await db.doc(`notes/${id}`).set({ ownerId: uid, title: id, ...(deletedAt ? { deletedAt } : {}) })
      await db.doc(`notes/${id}/body/main`).set({ markdown: 'hola' })
    }
    await db.doc(`allowance/${uid}`).set({ storageBytes: 20 })

    // Páginas de 1: dos notas con el mismo `deletedAt` obligan a desempatar por id.
    const totals = await purgeExpiredTrash(store, { now, pageSize: 1 })

    expect(totals).toEqual({ purged: 3, skipped: 0, failed: 0, freedBytes: 12 })
    const left = await db.collection('notes').where('ownerId', '==', uid).get()
    expect(left.docs.map((doc: any) => doc.id).sort()).toEqual([`${noteId}-active`, `${noteId}-recent`])
    expect((await db.doc(`allowance/${uid}`).get()).data().storageBytes).toBe(8)

    for (const id of [`${noteId}-active`, `${noteId}-recent`]) {
      await db.doc(`notes/${id}/body/main`).delete()
      await db.doc(`notes/${id}`).delete()
    }
  })

  // El script tal como lo corre Cloud Run: el arranque (orden de init, bucket) no
  // lo ve ningún test que llame a `purgeExpiredTrash` directo.
  // Asíncrono: `spawnSync` congela la conexión de este proceso con el emulador.
  const runJob = (extra: Record<string, string>) => {
    const { STORAGE_BUCKET: _s, FIREBASE_STORAGE_BUCKET: _f, ...env } = process.env
    return new Promise<{ failed: boolean; output: string }>((done) => {
      execFile(
        process.execPath,
        [resolve(__dirname, '..', 'server', 'src', 'purge.mjs')],
        {
          // El emulador no pide credenciales: sin `none` espera 15 s al servidor de metadatos.
          env: { ...env, GOOGLE_CLOUD_PROJECT: PROJECT, METADATA_SERVER_DETECTION: 'none', ...extra },
          timeout: 30_000,
        },
        (error, stdout, stderr) => done({ failed: error !== null, output: stdout + stderr })
      )
    })
  }

  it('el job arranca con el bucket de adjuntos y termina bien', async () => {
    const { failed, output } = await runJob({ STORAGE_BUCKET: 'demo-firemd.appspot.com' })
    expect(output).toContain('papelera: {"purged":0')
    expect(output).not.toMatch(/adjuntos|default Firebase app/)
    expect(failed).toBe(false)
  }, 40_000)

  it('sin bucket el job falla y no borra: los adjuntos quedarían huérfanos', async () => {
    const ref = db.doc(`notes/${noteId}-nobucket`)
    await ref.set({ ownerId: uid, title: 'x', deletedAt: new Date(Date.now() - 31 * 86_400_000) })
    const { failed, output } = await runJob({})
    expect(failed).toBe(true)
    expect(output).toContain('STORAGE_BUCKET')
    expect((await ref.get()).exists).toBe(true)
    await ref.delete()
  }, 40_000)

  // El agregado es un documento global: muchas cuentas a la vez no pueden
  // abortarse entre sí ni perder incrementos.
  it('métricas: cuentas concurrentes suman exacto sin leer el documento global', async () => {
    const { getMetricsSummary } = await import('../server/src/metrics.mjs')
    const { creditTopUp } = await import('../server/src/billing.mjs')
    // Un día propio, lejos del resto de la suite.
    const now = new Date('2031-05-10T12:00:00.000Z')
    const N = 40
    const accounts = Array.from({ length: N }, (_, i) => `${uid}-m${i}`)
    await Promise.all(
      accounts.map((owner) =>
        db.doc(`notes/${owner}`).set({ ownerId: owner, aclSource: 'own', roles: { [owner]: 'owner' } })
      )
    )
    let attempts = 0
    const counting = {
      ...store,
      runTransaction: (fn: any) => store.runTransaction((tx: any) => (attempts++, fn(tx))),
    }
    const results = await Promise.all(
      accounts.map((owner, i) =>
        executeNoteOperation(counting, {
          senderUid: owner, noteId: owner, kind: 'block', opId: `op_metric_${i}`, payload: block, now, emailVerified: true,
        })
      )
    )
    expect(results.every((result: any) => result.ok)).toBe(true)
    // Una por escritura y una por cuenta: ningún reintento por contención.
    expect(attempts).toBe(2 * N)
    await creditTopUp(store, { uid: accounts[0], amountUsd: 10, eventId: `${uid}-t`, provider: 'test', now })

    const summary = await getMetricsSummary(store, { days: 30, now })
    expect(summary).toMatchObject({ mau: N, paidAccounts: 1, arpu: 10 })
    expect(summary.daily).toHaveLength(1)
    expect(summary.daily[0]).toMatchObject({ activeAccounts: N, paidAccounts: 1, topups: 1 })
    expect(summary.daily[0].accountsByState).toMatchObject({ free: N - 1, paid: 1 })
  })
})
