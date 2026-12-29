// Store real: Firestore con service account (Cloud Run). `firebase-admin` se
// importa en dinámico para que el core y los tests corran sin SDK ni red.
import { DELETE_FIELD, UPDATE_TIME } from './core.mjs'

let cached = null

/** Borrados por batch: el tope de Firestore es 500 escrituras. */
const DELETE_BATCH = 400

async function adminSdk() {
  const { applicationDefault, getApps, initializeApp } = await import('firebase-admin/app')
  const { FieldPath, FieldValue, getFirestore } = await import('firebase-admin/firestore')
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      ...(process.env.GOOGLE_CLOUD_PROJECT ? { projectId: process.env.GOOGLE_CLOUD_PROJECT } : {}),
    })
  }
  return { db: getFirestore(), FieldPath, FieldValue }
}

function toFirestore(value, FieldValue) {
  if (value === DELETE_FIELD) return FieldValue.delete()
  if (Array.isArray(value)) return value.map((item) => toFirestore(item, FieldValue))
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toFirestore(item, FieldValue)])
    )
  }
  return value
}

function toIncrements(deltas, FieldValue) {
  return Object.fromEntries(
    Object.entries(deltas).map(([key, value]) => [
      key,
      typeof value === 'number' ? FieldValue.increment(value) : toIncrements(value, FieldValue),
    ])
  )
}

export async function createFirestoreStore() {
  if (cached) return cached
  const { db, FieldPath, FieldValue } = await adminSdk()

  cached = {
    async readDoc(path) {
      const snap = await db.doc(path).get()
      return snap.exists ? snap.data() : null
    },

    async listCollection(path) {
      const snap = await db.collection(path).get()
      return snap.docs.map((doc) => doc.data())
    },

    /** Cuántos documentos tienen `field >= value`, sin leerlos (agregación). */
    async countSince(path, field, value) {
      const snap = await db.collection(path).where(field, '>=', value).count().get()
      return snap.data().count
    },

    /**
     * Vacía una subcolección entera por lotes (el log Yjs de una nota borrada).
     * Va fuera de la transacción a propósito: no tiene un número acotado de
     * documentos y Firestore cobra un tope de escrituras por transacción.
     */
    async deleteCollection(path) {
      for (;;) {
        const snap = await db.collection(path).limit(DELETE_BATCH).get()
        if (snap.empty) return
        const batch = db.batch()
        snap.docs.forEach((doc) => batch.delete(doc.ref))
        await batch.commit()
      }
    },

    /**
     * Notas en la papelera desde `before` o antes, de la más vieja a la más nueva
     * y por páginas (`after` es la última de la anterior). Ordena por un solo
     * campo más el id: alcanza con el índice automático de `deletedAt`.
     */
    async listTrashedBefore(before, { limit, after = null }) {
      let query = db
        .collection('notes')
        .where('deletedAt', '<=', before)
        .orderBy('deletedAt')
        .orderBy(FieldPath.documentId())
        .select('ownerId', 'deletedAt')
        .limit(limit)
      if (after) query = query.startAfter(after.deletedAt, after.id)
      const snap = await query.get()
      return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }))
    },

    async runTransaction(fn) {
      return db.runTransaction(async (t) =>
        fn({
          async get(path) {
            const snap = await t.get(db.doc(path))
            if (!snap.exists) return null
            const data = snap.data()
            if (snap.updateTime) {
              Object.defineProperty(data, UPDATE_TIME, {
                value: snap.updateTime,
                enumerable: false,
              })
            }
            return data
          },
          set(path, data, opts) {
            const payload = toFirestore(data, FieldValue)
            // `DELETE_FIELD` solo aparece en writes con merge (migrar el body).
            t.set(db.doc(path), payload, opts?.merge ? { merge: true } : {})
          },
          /**
           * Suma `deltas` (números, con mapas anidados) sin leer el documento:
           * no toma lock de lectura, así que dos cuentas no se abortan entre sí.
           */
          increment(path, deltas, fields = {}) {
            t.set(
              db.doc(path),
              { ...toFirestore(fields, FieldValue), ...toIncrements(deltas, FieldValue) },
              { merge: true }
            )
          },
          delete(path) {
            t.delete(db.doc(path))
          },
          newId() {
            return db.collection('_ids').doc().id
          },
        })
      )
    },
  }
  return cached
}

/**
 * Suscribe a los cambios de las notas donde `uid` es miembro (Admin SDK
 * `onSnapshot`). El fanout lo hace Firestore, no la instancia de Cloud Run.
 * Se salta el snapshot inicial para no emitir ni cobrar las notas ya
 * existentes al abrir la conexión.
 */
export function createNotesWatcher() {
  return function watchNotes(uid, { onNote, onError }) {
    let cancelled = false
    let unsubscribe = null

    adminSdk()
      .then(({ db }) => {
        if (cancelled) return
        let initialized = false
        unsubscribe = db
          .collection('notes')
          .where('memberIds', 'array-contains', uid)
          .onSnapshot(
            (snapshot) => {
              if (!initialized) {
                initialized = true
                return
              }
              for (const change of snapshot.docChanges()) {
                if (change.type !== 'added' && change.type !== 'modified') continue
                const data = change.doc.data()
                if (!data || data.deletedAt != null) continue
                onNote({
                  id: change.doc.id,
                  title: data.title ?? '',
                  version: Number(data.version ?? 0),
                  updatedAt: data.updatedAt ?? null,
                })
              }
            },
            (error) => {
              if (!cancelled) onError?.(error)
            }
          )
      })
      .catch((error) => {
        if (!cancelled) onError?.(error)
      })

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }
}
