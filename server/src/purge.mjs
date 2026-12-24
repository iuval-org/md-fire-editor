// Vaciado programado de la papelera: un Cloud Run Job con la misma imagen que el
// proxy, disparado por Cloud Scheduler (docs/proxy.md §5.2). Es un job y no una
// ruta HTTP para no abrir un endpoint público que borra notas.
import { purgeExpiredTrash } from './core.mjs'
import { createFirestoreStore } from './firestore.mjs'
import { createGcsBlobStore } from './attachments.mjs'

// Sin bucket no se borra nada: la nota se iría y sus adjuntos quedarían huérfanos
// en GCS para siempre. Fallar deja la ejecución en rojo y la papelera intacta.
const bucketName = process.env.STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET
if (!bucketName) throw new Error('falta STORAGE_BUCKET: no se vacía la papelera')

// El store va primero: es el que inicializa la app de Firebase que usa `getStorage`.
const store = await createFirestoreStore()
const { getStorage } = await import('firebase-admin/storage')
const blobStore = createGcsBlobStore(getStorage().bucket(bucketName))

const totals = await purgeExpiredTrash(store, { blobStore })
console.log(`papelera: ${JSON.stringify(totals)}`)
// Salir con error deja la ejecución en rojo; repetirla es seguro.
if (totals.failed > 0) process.exitCode = 1
