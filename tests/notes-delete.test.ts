// El borrado de una nota tiene que pasar por el proxy cuando está configurado
// (ticket #15): es el único que sabe cuánto pesaba el body y el único que puede
// devolver los bytes a `allowance/{uid}.storageBytes`. Un `deleteDoc` directo
// dejaba el stock inflado para siempre.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// `proxyEnabled` se decide al importar el módulo, así que la URL tiene que
// existir antes de que se evalúe `src/lib/proxy.ts`. `vi.hoisted` corre antes.
vi.hoisted(() => {
  vi.stubEnv('VITE_PROXY_URL', 'https://proxy.test')
})

vi.mock('../src/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'token' } },
  db: {},
  getAppCheckToken: async () => 'appcheck-token',
}))

// El camino directo a Firestore no tiene que ejecutarse nunca en este archivo:
// si `deleteDoc` se llama, el test falla.
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(() => ({})),
  deleteField: vi.fn(() => 'delete-field'),
  deleteDoc: vi.fn(async () => undefined),
  doc: vi.fn(() => ({})),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => undefined })),
  getDocs: vi.fn(async () => ({ docs: [] })),
  onSnapshot: vi.fn(() => () => undefined),
  orderBy: vi.fn(),
  query: vi.fn((ref: unknown) => ref),
  serverTimestamp: vi.fn(() => 'ts'),
  setDoc: vi.fn(async () => undefined),
  updateDoc: vi.fn(async () => undefined),
  where: vi.fn(),
  writeBatch: vi.fn(),
}))

import { deleteDoc } from 'firebase/firestore'
import { deleteNote } from '../src/lib/notes'
import { ProxyError } from '../src/lib/proxy'

const receipt = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  id: 'n1',
  kind: 'delete',
  idempotent: false,
  deleted: true,
  freedBytes: 13,
  ...overrides,
})

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify(receipt()), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  )
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const lastCall = () => {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit]
  return { url, init }
}

describe('borrar una nota con el proxy configurado', () => {
  it('borra por DELETE /v1/notes/{id} con el token del usuario', async () => {
    await deleteNote('n1')

    const { url, init } = lastCall()
    expect(url).toBe('https://proxy.test/v1/notes/n1')
    expect(init.method).toBe('DELETE')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token')
    // La marca + App Check que lo cuenta como escritura humana y no de agente.
    expect((init.headers as Record<string, string>)['X-FireMD-Client']).toBe('web')
    expect((init.headers as Record<string, string>)['X-Firebase-AppCheck']).toBe('appcheck-token')
  })

  it('no toca Firestore: el proxy es el único escritor', async () => {
    await deleteNote('n1')
    expect(deleteDoc).not.toHaveBeenCalled()
  })

  it('un borrado repetido no es un error', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(receipt({ idempotent: true, deleted: false, freedBytes: 0 })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await expect(deleteNote('n1')).resolves.toBeUndefined()
  })

  it('un fallo del proxy no cae al borrado directo', async () => {
    // Si cayera, la nota desaparecería sin devolver los bytes: el mismo bug que
    // este ticket cierra, escondido detrás de un catch.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'internal-error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await expect(deleteNote('n1')).rejects.toBeInstanceOf(ProxyError)
    expect(deleteDoc).not.toHaveBeenCalled()
  })
})
