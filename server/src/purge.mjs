// Vaciado programado de la papelera: un Cloud Run Job con la misma imagen que el
// proxy, disparado por Cloud Scheduler (docs/proxy.md §5.2). Es un job y no una
// ruta HTTP para no abrir un endpoint público que borra notas.
import { purgeExpiredTrash } from './core.mjs'
import { createFirestoreStore } from './firestore.mjs'

const totals = await purgeExpiredTrash(await createFirestoreStore())
console.log(`papelera: ${JSON.stringify(totals)}`)
// Salir con error deja la ejecución en rojo; repetirla es seguro.
if (totals.failed > 0) process.exitCode = 1
