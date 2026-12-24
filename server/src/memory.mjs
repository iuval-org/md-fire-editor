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
    /** Misma consulta que el store real: por `deletedAt` y después por id. */
    async listTrashedBefore(before, { limit, after = null }) {
      const order = (a, b) => a.deletedAt - b.deletedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      return [...docs]
        .filter(([path, data]) => /^notes\/[^/]+$/.test(path) && data.deletedAt instanceof Date)
        .map(([path, data]) => ({
          id: path.slice('notes/'.length),
          ownerId: data.ownerId,
          deletedAt: data.deletedAt,
        }))
        .filter((note) => note.deletedAt <= before && (!after || order(note, after) > 0))
        .sort(order)
        .slice(0, limit)
    },
    async runTransaction(fn) {
      const view = new Map([...docs].map(([path, data]) => [path, structuredClone(data)]))
      // Igual que Firestore: una lectura después de una escritura es un error. Sin
      // esto el core pasaba los tests con un orden que en producción falla.
      let wrote = false
      const tx = {
        async get(path) {
          if (wrote) throw new Error(`transacción: lectura de ${path} después de una escritura`)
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
        /** Suma sin leer; mismos mapas anidados que `FieldValue.increment`. */
        increment(path, deltas, fields = {}) {
          wrote = true
          const next = { ...structuredClone(view.get(path) ?? {}), ...structuredClone(fields) }
          view.set(path, addDeltas(next, deltas))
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
