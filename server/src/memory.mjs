// In-memory document store con la misma interfaz de transacción que Firestore.
// Existe para probar el core sin emulador y sin red: mismas garantías (la
// transacción ve un snapshot y solo se publica si la operación no fue rechazada).
import { randomUUID } from 'node:crypto'
import { DELETE_FIELD } from './core.mjs'

export function createMemoryStore(seed = {}) {
  const docs = new Map()
  for (const [path, data] of Object.entries(seed)) docs.set(path, structuredClone(data))

  return {
    docs,
    /** Lectura fuera de transacción (UI del saldo, health checks). */
    async readDoc(path) {
      return docs.has(path) ? structuredClone(docs.get(path)) : null
    },
    /** Lista los documentos hijos directos de una colección (adjuntos de una nota). */
    async listCollection(path) {
      const prefix = `${path}/`
      const out = []
      for (const [key, data] of docs.entries()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (!rest.includes('/')) out.push(structuredClone(data))
      }
      return out
    },
    /**
     * Vacía una subcolección entera (el log de un borrado). No transaccional a
     * propósito: el número de documentos no está acotado y la transacción tiene
     * un tope de escrituras.
     */
    async deleteCollection(path) {
      const prefix = `${path}/`
      for (const key of [...docs.keys()]) {
        if (key.startsWith(prefix)) docs.delete(key)
      }
    },
    async runTransaction(fn) {
      const view = new Map([...docs].map(([path, data]) => [path, structuredClone(data)]))
      // Igual que Firestore: una lectura después de una escritura es un error. Sin
      // esto el core pasaba los tests con un orden que en producción falla.
      let wrote = false
      const tx = {
        async get(path) {
          if (wrote) throw new Error(`transacción: lectura de ${path} después de una escritura`)
          return view.has(path) ? structuredClone(view.get(path)) : null
        },
        set(path, data, opts) {
          wrote = true
          const entries = Object.entries(data).filter(([, value]) => value !== DELETE_FIELD)
          if (opts?.merge) {
            const next = { ...structuredClone(view.get(path) ?? {}) }
            for (const [key, value] of entries) next[key] = structuredClone(value)
            view.set(path, next)
            return
          }
          view.set(path, Object.fromEntries(entries.map(([key, value]) => [key, structuredClone(value)])))
        },
        delete(path) {
          wrote = true
          view.delete(path)
        },
        newId() {
          return randomUUID()
        },
      }
      const result = await fn(tx)
      if (!result || result.ok !== false) {
        docs.clear()
        for (const [path, data] of view) docs.set(path, data)
      }
      return result
    },
  }
}
