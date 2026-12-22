import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CATALOGUES as AGENT_CATALOGUES,
  DEFAULT_LOCALE as AGENT_DEFAULT_LOCALE,
  resolveLocale as resolveAgentLocale,
  t as agentT,
} from '../agent/i18n.mjs'
import { currentLocale as webCurrentLocale, resetI18nForTests, t as webT } from '../src/i18n/index.ts'

/**
 * Full-app i18n audit guard (issue #28).
 *
 * Keeps English as the enforced default across every user-visible surface in the
 * frozen list (`docs/i18n-migration.md`) and catches un-catalogued Spanish
 * literals before they can ship.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function read(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

/**
 * High-signal Spanish phrases/words that only appear when user-facing Spanish
 * copy leaks into an English surface or outside a catalogue.
 */
const SPANISH_MARKERS = [
  'Pegá el código',
  'Agentes de IA',
  'Elegí una carpeta',
  'Sincronizar ahora',
  'Abrir ventana',
  'Conectada como',
  'no estás logueado',
  'falta el id de la nota',
  'falta la carpeta',
  'falta el nombre de la carpeta',
  'Lista notas:',
  'Devuelve el markdown crudo',
  'Busca texto en las notas',
  'Cuota gratuita de agentes agotada',
  'Todavía no sincronizó',
  'Ninguna carpeta elegida',
  'Último resultado',
  'Última sincronización',
  'Sin conexión con el motor',
  'Copiar uid',
  'Generar código de agente',
  'Entrar con mi cuenta',
  'Carpeta base',
  'sin subir',
  'no existe la carpeta',
  'no pude abrir la carpeta',
  'no pude esperar el navegador',
  'no encontré',
  'no tenés permiso',
  'el motor de sync no está corriendo',
  'se terminó la cuota gratis',
  'no hay saldo',
  'la nube no acepta',
  'un canvas tiene que ser',
  'la nota supera',
  'el canvas supera',
]

function findSpanishLeaks(source: string): string[] {
  return SPANISH_MARKERS.filter((marker) => source.includes(marker))
}

/** Strip line comments (`//`, `//!`, `///`) so Spanish developer comments are ignored. */
function stripLineComments(source: string): string {
  return source
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n')
}

describe('audit helpers (self-test)', () => {
  it('detects a deliberate Spanish leak outside the catalogue', () => {
    const offending = 'const label = "Sincronizar ahora";'
    expect(findSpanishLeaks(offending)).toEqual(['Sincronizar ahora'])
  })

  it('ignores Spanish developer comments', () => {
    const commented = '// Sincronizar ahora — comentario de desarrollo\nconst ok = "Sync now";'
    expect(findSpanishLeaks(stripLineComments(commented))).toEqual([])
  })
})

describe('web surface (src/)', () => {
  it('defaults to English when no preference is stored', () => {
    resetI18nForTests()
    expect(webCurrentLocale()).toBe('en')
    expect(webT('auth.signIn')).toBe('Sign in with Google')
  })
})

describe('CLI and MCP surface (agent/)', () => {
  it('defaults to English when FIREMD_LANG is unset or unknown', () => {
    expect(AGENT_DEFAULT_LOCALE).toBe('en')
    expect(resolveAgentLocale(undefined)).toBe('en')
    expect(resolveAgentLocale('')).toBe('en')
    expect(resolveAgentLocale('de-DE')).toBe('en')
    expect(resolveAgentLocale('es-AR')).toBe('en')
    expect(resolveAgentLocale('en-US')).toBe('en')
    expect(agentT('mcp.tools.notes_list', undefined, resolveAgentLocale(undefined))).toMatch(/^List notes:/)
  })

  it('keeps every English catalogue value non-empty and free of Spanish', () => {
    const en = AGENT_CATALOGUES.en
    const entries = Object.entries(en)
    expect(entries.length).toBeGreaterThan(20)
    const empty = entries.filter(([, value]) => value.trim() === '').map(([key]) => key)
    expect(empty).toEqual([])
    for (const [key, value] of entries) {
      expect(findSpanishLeaks(value), key).toEqual([])
    }
  })

  it('has no inline Spanish copy left in agent source files', () => {
    for (const file of [
      'agent/cli.mjs',
      'agent/mcp.mjs',
      'agent/agents.mjs',
      'agent/core.mjs',
      'agent/auth.mjs',
      'agent/vault.mjs',
      'agent/rate-limit.mjs',
    ]) {
      const code = stripLineComments(read(file))
      expect(findSpanishLeaks(code), file).toEqual([])
    }
  })
})

describe('desktop surface (desktop/)', () => {
  it('ships a valid, non-empty English JSON catalogue free of Spanish', () => {
    const raw = read('desktop/locales/en.json')
    const catalogue = JSON.parse(raw) as Record<string, string>
    const entries = Object.entries(catalogue)
    expect(entries.length).toBeGreaterThan(20)
    const empty = entries.filter(([, value]) => value.trim() === '').map(([key]) => key)
    expect(empty).toEqual([])
    for (const [key, value] of entries) {
      expect(findSpanishLeaks(value), key).toEqual([])
    }
  })

  it('routes Rust user-facing messages through desktop/src/i18n.rs with no inline Spanish', () => {
    const files = [
      'desktop/src/lib.rs',
      'desktop/src/auth.rs',
      'desktop/src/backend.rs',
      'desktop/src/commands.rs',
      'desktop/src/engine.rs',
      'desktop/src/error.rs',
      'desktop/src/sync.rs',
    ]
    for (const file of files) {
      const code = stripLineComments(read(file))
      expect(findSpanishLeaks(code), file).toEqual([])
    }
    expect(read('desktop/src/lib.rs')).toContain('pub mod i18n;')
    expect(read('desktop/src/lib.rs')).toContain('i18n::t("tray.syncNow")')
    expect(read('desktop/src/engine.rs')).toContain('i18n::t("engine.chooseFolder")')
  })

  it('serves the desktop WebView UI in English', () => {
    const html = read('desktop/ui/index.html')
    const js = stripLineComments(read('desktop/ui/app.js'))
    expect(html).toContain('<html lang="en">')
    expect(findSpanishLeaks(html)).toEqual([])
    expect(findSpanishLeaks(js)).toEqual([])
  })
})

describe('landing and public pages SEO & legal authority', () => {
  const pages = [
    { file: 'landing/index.html', url: 'https://firemd.app/info/' },
    { file: 'public/downloads/index.html', url: 'https://firemd.app/downloads/' },
    { file: 'public/pricing/index.html', url: 'https://firemd.app/pricing/' },
    { file: 'public/privacy/index.html', url: 'https://firemd.app/privacy/' },
    { file: 'public/refund/index.html', url: 'https://firemd.app/refund/' },
    { file: 'public/terms/index.html', url: 'https://firemd.app/terms/' },
  ]

  it('declares lang="en", canonical, and hreflang alternates on every public HTML page', () => {
    for (const { file, url } of pages) {
      const html = read(file)
      expect(html, file).toContain('<html lang="en">')
      expect(html, file).toContain(`<link rel="canonical" href="${url}" />`)
      expect(html, file).toContain(`<link rel="alternate" hreflang="en" href="${url}" />`)
      expect(html, file).toContain(`<link rel="alternate" hreflang="x-default" href="${url}" />`)
    }
  })

  it('states the governing-language rule on all legal pages', () => {
    for (const file of [
      'public/privacy/index.html',
      'public/terms/index.html',
      'public/refund/index.html',
    ]) {
      const html = read(file)
      expect(html, file).toContain('id="language"')
      expect(html, file).toMatch(/English is the authoritative, legally binding version/i)
      expect(html, file).toMatch(/English text\s+governs/i)
    }
  })

  it('emits xhtml:link hreflang alternates for every URL in public/sitemap.xml', () => {
    const sitemap = read('public/sitemap.xml')
    expect(sitemap).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"')
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
    expect(locs.length).toBeGreaterThanOrEqual(7)
    for (const loc of locs) {
      expect(sitemap, loc).toContain(`<xhtml:link rel="alternate" hreflang="en" href="${loc}" />`)
      expect(sitemap, loc).toContain(
        `<xhtml:link rel="alternate" hreflang="x-default" href="${loc}" />`
      )
    }
  })
})
