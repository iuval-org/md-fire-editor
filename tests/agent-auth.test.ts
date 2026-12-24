/**
 * Piezas puras de `agent/auth.mjs`. El handshake por loopback no se prueba acá:
 * necesita un navegador real. Su equivalente en Rust sí tiene tests
 * (`desktop/src/link.rs`).
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apiKey, siteUrl } from '../agent/auth.mjs'
import { t as agentT } from '../agent/i18n.mjs'

const original = process.env.FIREMD_SITE
const originalKey = process.env.FIREMD_API_KEY
const cwd = process.cwd()

afterEach(() => {
  if (original === undefined) delete process.env.FIREMD_SITE
  else process.env.FIREMD_SITE = original
  process.chdir(cwd)
  if (originalKey === undefined) delete process.env.FIREMD_API_KEY
  else process.env.FIREMD_API_KEY = originalKey
})

describe('siteUrl', () => {
  it('usa el sitio de producción por defecto', () => {
    delete process.env.FIREMD_SITE
    expect(siteUrl()).toBe('https://firemd.app')
  })

  it('respeta FIREMD_SITE', () => {
    process.env.FIREMD_SITE = 'http://localhost:5173'
    expect(siteUrl()).toBe('http://localhost:5173')
  })

  it('saca la barra final para no armar //', () => {
    process.env.FIREMD_SITE = 'http://localhost:5173/'
    expect(siteUrl()).toBe('http://localhost:5173')
  })
})

describe('apiKey', () => {
  it('usa FIREMD_API_KEY cuando está definida', () => {
    process.env.FIREMD_API_KEY = 'from-env'
    expect(apiKey()).toBe('from-env')
  })

  it('cae al .env del directorio de trabajo cuando la variable no está definida', () => {
    // `firemd login` es el primer paso documentado: tiene que funcionar sin
    // exportar nada, leyendo el .env que Vite ya usa para la app.
    const dir = mkdtempSync(join(tmpdir(), 'firemd-env-'))
    writeFileSync(join(dir, '.env'), 'VITE_FIREBASE_API_KEY=x\nFIREMD_API_KEY=from-dotenv\n')
    delete process.env.FIREMD_API_KEY
    process.chdir(dir)

    expect(apiKey()).toBe('from-dotenv')
  })

  it('trata la variable vacía como ausente, sin caer al archivo', () => {
    // El test del handshake usa FIREMD_API_KEY='' para cortar antes de la red.
    process.env.FIREMD_API_KEY = ''
    expect(() => apiKey()).toThrow(agentT('auth.missingApiKey'))
  })
})
