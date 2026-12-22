// In-memory document store con la misma interfaz de transacción que Firestore.
// Existe para probar el core sin emulador y sin red: mismas garantías (la
// transacción ve un snapshot y solo se publica si la operación no fue rechazada).
import { randomUUID } from 'node:crypto'
import { DELETE_FIELD, UPDATE_TIME } from './core.mjs'

function addDeltas(target, deltas) {
  for (const [key, value] of Object.entries(deltas)) {
    target[key] =
      typeof value === 'number' ? (target[key] ?? 0) + value : addDeltas({ ...target[key] }, value)
  }
  return target
}

export function createMemoryStore(seed = {}) {
  const docs = new Map()
  for (const [path, data] of Object.entries(seed)) docs.set(path, structuredClone(data))

  return {
    docs,
    /** Lectura fuera de transacción (UI del saldo, health checks). */
    async readDoc(path) {
      return docs.has(path) ? structuredClone(docs.get(path)) : null
    },
    /** Cuántos documentos directos de la colección tienen `field >= value`. */
    async countSince(path, field, value) {
      const prefix = `${path}/`
      let count = 0
      for (const [key, data] of docs) {
        if (!key.startsWith(prefix) || key.slice(prefix.length).includes('/')) continue
        if (typeof data[field] === typeof value && data[field] >= value) count += 1
      }
      return count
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
      const tx = {
        async get(path) {
          if (!view.has(path)) return null
          const data = structuredClone(view.get(path))
          if (data && typeof data === 'object' && data.updatedAt !== undefined) {
            Object.defineProperty(data, UPDATE_TIME, {
              value: data.updatedAt,
              enumerable: false,
            })
          }
          return data
        },
        set(path, data, opts) {
          const entries = Object.entries(data).filter(([, value]) => value !== DELETE_FIELD)
          if (opts?.merge) {
            const next = { ...structuredClone(view.get(path) ?? {}) }
            for (const [key, value] of entries) next[key] = structuredClone(value)
            view.set(path, next)
            return
          }
          view.set(path, Object.fromEntries(entries.map(([key, value]) => [key, structuredClone(value)])))
        },
        /** Suma sin leer; mismos mapas anidados que `FieldValue.increment`. */
        increment(path, deltas, fields = {}) {
          const next = { ...structuredClone(view.get(path) ?? {}), ...structuredClone(fields) }
          view.set(path, addDeltas(next, deltas))
        },
        delete(path) {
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
