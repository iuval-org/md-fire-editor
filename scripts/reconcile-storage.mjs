#!/usr/bin/env node
// Recalcula `allowance/{uid}.storageBytes` desde las notas reales, para cuando el
// stock quedó desviado.
//
// El proxy mueve el stock en cada `body` (suma) y en cada `DELETE /v1/notes/{id}`
// (resta, ticket #15). Un cliente viejo, un `deleteDoc` directo o una corrida a
// mano pueden dejarlo inflado, y una cuenta inflada en `storage-over` no puede
// escribir por más que borre. Esto reemplaza el número por la suma de verdad en
// lugar de ajustarlo: sumar un delta sobre un valor que ya está mal conserva el
// error.
//
// Se recorren las notas *y* las cuentas con stock, porque el caso que hay que
// arreglar es justamente el que no deja notas: la cuenta cuyos documentos se
// borraron sin pasar por el proxy tiene `storageBytes` > 0 y cero notas.
//
// Regla de bytes: la misma del proxy (`utf8Bytes` en `server/src/core.mjs`), el
// markdown de `notes/{id}/body/main` y, si la nota es anterior a ese documento,
// el `markdown` que quedó en la nota.
//
//   node scripts/reconcile-storage.mjs --dry-run           # solo informa
//   node scripts/reconcile-storage.mjs                     # escribe el stock
//   node scripts/reconcile-storage.mjs --uid <uid>         # una sola cuenta
//   node scripts/reconcile-storage.mjs --project firemd-staging
//
// Requiere credenciales del Admin SDK (`gcloud auth application-default login`).
// firebase-admin es dependencia del proxy (server/), no de la app.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { aggregateStorage, utf8Bytes } from '../server/src/core.mjs'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const flag = (name) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const uid = flag('--uid')
const projectId =
  flag('--project') ??
  JSON.parse(readFileSync(new URL('../.firebaserc', import.meta.url), 'utf8')).projects.default

const require = createRequire(new URL('../server/package.json', import.meta.url))
const { initializeApp, applicationDefault } = require('firebase-admin/app')
const { getFirestore } = require('firebase-admin/firestore')

initializeApp({ credential: applicationDefault(), projectId })
const db = getFirestore()

/** Bytes que el proxy contó para esta nota. */
async function noteBytes(note) {
  const body = await db.doc(`notes/${note.id}/body/main`).get()
  const markdown = body.exists ? body.data().markdown : note.markdown
  return typeof markdown === 'string' ? utf8Bytes(markdown) : 0
}

const notesQuery = uid ? db.collection('notes').where('ownerId', '==', uid) : db.collection('notes')
const notes = (await notesQuery.get()).docs.map((doc) => ({ id: doc.id, ...doc.data() }))
const entries = []
for (const note of notes) entries.push({ ownerId: note.ownerId, bytes: await noteBytes(note) })
const totals = aggregateStorage(entries)

/** Stock que la cuenta tiene escrito hoy. */
const stored = new Map()
const allowanceDocs = uid
  ? [await db.doc(`allowance/${uid}`).get()]
  : (await db.collection('allowance').get()).docs
for (const doc of allowanceDocs) {
  if (!doc.exists) continue
  stored.set(doc.id, Math.max(0, Number(doc.data()?.storageBytes ?? 0)))
}

const accounts = [...new Set([...Object.keys(totals), ...stored.keys()])].sort()
let drifted = 0
let corrected = 0
for (const ownerId of accounts) {
  const before = stored.get(ownerId) ?? 0
  const after = totals[ownerId] ?? 0
  if (before === after) continue
  drifted += 1
  corrected += Math.abs(after - before)
  console.log(`${dryRun ? 'drift' : 'fixed'}\t${ownerId}\t${before}\t${after}\t${after - before}`)
  if (!dryRun) await db.doc(`allowance/${ownerId}`).set({ storageBytes: after }, { merge: true })
}

const scope = uid ? `cuenta ${uid}` : `${accounts.length} cuenta(s)`
console.log(
  `${projectId}: ${scope}, ${drifted} con desvío, ${corrected} byte(s) ` +
    `${dryRun ? 'a corregir (dry-run: no se escribió nada)' : 'corregidos'}`
)
