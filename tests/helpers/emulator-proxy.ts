// In-process prepaid proxy server backed by `@firebase/rules-unit-testing`
// (`withSecurityRulesDisabled`) so `test:agent` and `test:vault` run against
// the real Firestore emulator with `config/proxy.enforced == true` without
// needing `firebase-admin` installed in `server/`.

import http from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  increment,
  runTransaction,
} from 'firebase/firestore'
import { createProxyHandler } from '../../server/src/http.mjs'
import { DELETE_FIELD, UPDATE_TIME } from '../../server/src/core.mjs'

function toWebFirestore(value: unknown): unknown {
  if (value === DELETE_FIELD) return deleteField()
  if (Array.isArray(value)) return value.map(toWebFirestore)
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, toWebFirestore(v)])
    )
  }
  return value
}

/** Mapas de números → `increment()`, como `toIncrements` del store real. */
function toIncrements(deltas: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(deltas).map(([key, value]) => [
      key,
      typeof value === 'number' ? increment(value) : toIncrements(value as Record<string, unknown>),
    ])
  )
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const part = token.split('.')[1]
    if (!part) return null
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export async function startEmulatorProxy(env: RulesTestEnvironment) {
  /**
   * `updateTime` del documento, que el SDK web no expone en su snapshot (el Admin
   * SDK sí). Se lee por REST después de `t.get`: si el documento cambió entre las
   * dos lecturas, el commit de la transacción falla y se reintenta.
   */
  async function updateTimeOf(path: string): Promise<string | undefined> {
    const { host, port } = env.emulators.firestore!
    const response = await fetch(
      `http://${host}:${port}/v1/projects/${env.projectId}/databases/(default)/documents/${path}`,
      { headers: { Authorization: 'Bearer owner' } }
    )
    if (!response.ok) return undefined
    return ((await response.json()) as { updateTime?: string }).updateTime
  }

  const store = {
    async readDoc(path: string) {
      let data: Record<string, unknown> | null = null
      await env.withSecurityRulesDisabled(async (ctx) => {
        const snap = await getDoc(doc(ctx.firestore(), path))
        data = snap.exists() ? (snap.data() as Record<string, unknown>) : null
      })
      return data
    },

    async deleteCollection(path: string) {
      await env.withSecurityRulesDisabled(async (ctx) => {
        const snap = await getDocs(collection(ctx.firestore(), path))
        for (const d of snap.docs) await deleteDoc(d.ref)
      })
    },

    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      let result!: T
      await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore()
        result = await runTransaction(db, async (t) =>
          fn({
            async get(path: string) {
              const snap = await t.get(doc(db, path))
              if (!snap.exists()) return null
              const data = snap.data()
              // Como el store real (server/src/firestore.mjs): el updateTime
              // del documento es lo que compara expectedUpdateTime. Sin él, el
              // proxy falla cerrado y el CLI recibe E_ETAG.
              const updateTime = await updateTimeOf(path)
              if (updateTime) {
                Object.defineProperty(data, UPDATE_TIME, { value: updateTime, enumerable: false })
              }
              return data
            },
            set(path: string, data: Record<string, unknown>, opts?: { merge?: boolean }) {
              const payload = toWebFirestore(data) as Record<string, unknown>
              t.set(doc(db, path), payload, opts?.merge ? { merge: true } : {})
            },
            increment(
              path: string,
              deltas: Record<string, unknown>,
              fields: Record<string, unknown> = {}
            ) {
              t.set(
                doc(db, path),
                { ...(toWebFirestore(fields) as Record<string, unknown>), ...toIncrements(deltas) },
                { merge: true }
              )
            },
            delete(path: string) {
              t.delete(doc(db, path))
            },
            newId() {
              return randomUUID().replace(/-/g, '').slice(0, 20)
            },
          })
        )
      })
      return result
    },
  }

  const handler = createProxyHandler({
    store,
    verifyIdToken: async (token: string) => {
      const payload = decodeJwtPayload(token)
      const uid = (payload?.user_id ?? payload?.sub) as string | undefined
      if (!uid) return null
      return {
        uid,
        email: (payload?.email as string | undefined) ?? null,
        claims: payload,
      }
    },
    logger: { error: () => undefined },
  })

  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/api`

  return {
    url,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
