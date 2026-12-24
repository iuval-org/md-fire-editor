// Vaciado programado de la papelera: un Cloud Run Job con la misma imagen que el
// proxy, disparado por Cloud Scheduler (docs/proxy.md §5.2). Es un job y no una
// ruta HTTP para no abrir un endpoint público que borra notas.
import { purgeExpiredTrash } from './core.mjs'
import { createFirestoreStore } from './firestore.mjs'
import { createGcsBlobStore } from './attachments.mjs'

// Igual que el servicio: sin bucket los adjuntos quedan huérfanos en GCS, que es
// peor que no vaciar la papelera, así que se avisa en el log.
let blobStore = null
const bucketName = process.env.STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET
if (bucketName) {
  try {
    const { getStorage } = await import('firebase-admin/storage')
    blobStore = createGcsBlobStore(getStorage().bucket(bucketName))
  } catch (error) {
    console.warn(`adjuntos deshabilitados: ${error.message}`)
  }
} else {
  console.warn('sin STORAGE_BUCKET: los adjuntos de las notas vaciadas no se borran')
}

const totals = await purgeExpiredTrash(await createFirestoreStore(), { blobStore })
console.log(`papelera: ${JSON.stringify(totals)}`)
// Salir con error deja la ejecución en rojo; repetirla es seguro.
if (totals.failed > 0) process.exitCode = 1
