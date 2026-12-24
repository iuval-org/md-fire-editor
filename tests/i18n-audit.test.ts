import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import {
  CATALOGUES as AGENT_CATALOGUES,
  DEFAULT_LOCALE as AGENT_DEFAULT_LOCALE,
  resolveLocale as resolveAgentLocale,
  t as agentT,
} from '../agent/i18n.mjs'
import { es as WEB_ES } from '../src/i18n/es.ts'
import { en as WEB_EN } from '../src/i18n/en.ts'
import {
  currentLocale as webCurrentLocale,
  resetI18nForTests,
  startLocale as webStartLocale,
  t as webT,
} from '../src/i18n/index.ts'
import { catalogueValues, filesUnder, scriptLiterals, spanishLeaks, spanishVocabulary } from './i18n-scan.ts'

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

const DESKTOP_EN = JSON.parse(read('desktop/locales/en.json')) as Record<string, string>

/** Words of `es.ts` that English copy or code also uses. */
const SHARED_WORDS = ['index', 'color', 'vertical', 'individual', 'sale', 'cargo']

const VOCABULARY = spanishVocabulary(
  catalogueValues(WEB_ES),
  [WEB_EN, AGENT_CATALOGUES.en, DESKTOP_EN].flatMap(catalogueValues),
  SHARED_WORDS
)

/**
 * The frozen surface list (`docs/i18n-migration.md`), by directory: a new file on
 * a surface is scanned the day it lands, without anybody adding it here.
 */
const SURFACES: Record<string, string[]> = {
  'web app': [
    // Every non-English catalogue is Spanish, French or Italian on purpose; only the
    // English source and the runtime are scanned for stray Spanish.
    ...filesUnder(ROOT, 'src', ['.ts', '.tsx']).filter(
      (file) =>
        !file.startsWith('src/i18n/') || ['src/i18n/en.ts', 'src/i18n/index.ts'].includes(file)
    ),
    'index.html',
    'vite.config.ts',
  ],
  'CLI and MCP': filesUnder(ROOT, 'agent', ['.mjs']),
  desktop: [
    ...filesUnder(ROOT, 'desktop/src', ['.rs']),
    ...filesUnder(ROOT, 'desktop/ui', ['.js', '.html']),
    'desktop/locales/en.json',
    'desktop/tauri.conf.json',
  ],
  'landing and public pages': [
    'landing/index.html',
    ...filesUnder(ROOT, 'public', ['.html', '.md', '.txt']),
  ],
}

/**
 * Spanish that is data, not copy. Renaming the first two would orphan files that
 * already exist in people's vaults, so they need a migration, not a translation.
 */
const ON_DISK_NAMES = ['.conflicto-', 'sin-titulo']
const ALLOWED: Record<string, string[]> = {
  'agent/vault.mjs': ON_DISK_NAMES,
  'desktop/src/sync.rs': ON_DISK_NAMES,
  'desktop/src/vault.rs': ON_DISK_NAMES,
  'desktop/tauri.conf.json': ON_DISK_NAMES,
  'public/agent.md': ON_DISK_NAMES,
  'public/downloads/index.html': ON_DISK_NAMES,
  // The endonym: the language selector names each language in its own language.
  'src/i18n/index.ts': ['Español'],
  // Persisted preset ids; their visible names come from the catalogue.
  'src/lib/theme.ts': [
    'niebla', 'lino', 'salvia', 'miel', 'consola', 'tinta', 'pizarra', 'bruma', 'oliva', 'tabaco',
  ],
}

function leaksIn(file: string, source = read(file)): string[] {
  return spanishLeaks(file, source, VOCABULARY, ALLOWED[file])
}

/** Phrases that leaked once. The scan does not need them; they pin the history. */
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

describe('audit helpers (self-test)', () => {
  it('flags every phrase that ever leaked', () => {
    const missed = SPANISH_MARKERS.filter(
      (phrase) => leaksIn('sample.mjs', `const label = ${JSON.stringify(phrase)}`).length === 0
    )
    expect(missed).toEqual([])
  })

  it('flags Rust literals the phrase list never named, raw strings and lang="es" included', () => {
    const source = [
      'AppError::Usage(format!("no pude abrir el navegador: {error}"))',
      'AppError::NotFound(format!("la nota {note_id}"))',
      'const PAGE: &str = r#"<!doctype html><html lang="es"><p>ok</p>"#;',
      'let quote = \'"\'; let label = "falta el token";',
    ].join('\n')
    expect(leaksIn('sample.rs', source).map((leak) => leak.split(': ')[0])).toEqual([
      'sample.rs:1',
      'sample.rs:2',
      'sample.rs:3',
      'sample.rs:4',
    ])
  })

  it('flags a lang="es" page even when its text is English', () => {
    expect(leaksIn('sample.html', '<html lang="es"><p>Hello</p></html>')).toHaveLength(1)
    expect(leaksIn('sample.html', '<html lang="en"><p>Hello</p></html>')).toEqual([])
  })

  it('flags JSX text and template chunks', () => {
    expect(leaksIn('sample.tsx', 'const a = <button>Grupo</button>')).toHaveLength(1)
    expect(leaksIn('sample.ts', 'const a = `Preparando ${n}`')).toHaveLength(1)
  })

  it('ignores comments, developer messages and Rust test modules', () => {
    const rust = [
      '//! Un comentario en español con "comillas"',
      '/* otro "comentario" */',
      'run().expect("no pude arrancar");',
      'let ok = "Sync now";',
      '#[cfg(test)]',
      'mod tests { fn t() { assert_eq!(a, "la nota"); let b = "la nota"; } }',
      'const AFTER: &str = "la nota";',
    ].join('\n')
    expect(leaksIn('sample.rs', rust)).toEqual(['sample.rs:7: la nota [la, nota]'])
    const script = '// la nota\nconst ok = "Sync now" /* la nota */\nconsole.log("la nota")'
    expect(leaksIn('sample.mjs', script)).toEqual([])
  })
})

describe('no Spanish outside es.ts, on any frozen surface', () => {
  for (const [surface, files] of Object.entries(SURFACES)) {
    it(surface, () => {
      expect(files.length).toBeGreaterThan(1)
      expect(files.flatMap((file) => leaksIn(file))).toEqual([])
    })
  }
})

describe('web surface (src/)', () => {
  it('defaults to English when no preference is stored', async () => {
    resetI18nForTests()
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'languages')
    Object.defineProperty(navigator, 'languages', {
      value: ['es-ES', 'es'],
      configurable: true,
    })
    try {
      expect(await webStartLocale()).toBe('en')
      expect(webCurrentLocale()).toBe('en')
      expect(webT('auth.signIn')).toBe('Sign in with Google')
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'languages', descriptor)
      else delete (navigator as { languages?: readonly string[] }).languages
    }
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

  it('keeps every English catalogue value non-empty', () => {
    const en = AGENT_CATALOGUES.en
    const entries = Object.entries(en)
    expect(entries.length).toBeGreaterThan(20)
    const empty = entries.filter(([, value]) => value.trim() === '').map(([key]) => key)
    expect(empty).toEqual([])
  })

  it('only asks for keys the catalogue has, and has no key nobody asks for', () => {
    const literals = filesUnder(ROOT, 'agent', ['.mjs'])
      .filter((file) => file !== 'agent/i18n.mjs')
      .map(read)
    const used = literals.flatMap((code) =>
      [...code.matchAll(/\bt\(\s*'([\w.]+)'/g)].map((match) => match[1])
    )
    const keys = Object.keys(AGENT_CATALOGUES.en)
    expect(used.filter((key) => !keys.includes(key))).toEqual([])
    const code = literals.join('\n')
    expect(keys.filter((key) => !code.includes(`'${key}'`))).toEqual([])
  })
})

describe('desktop surface (desktop/)', () => {
  it('ships a valid, non-empty English JSON catalogue', () => {
    const raw = read('desktop/locales/en.json')
    const catalogue = JSON.parse(raw) as Record<string, string>
    const entries = Object.entries(catalogue)
    expect(entries.length).toBeGreaterThan(20)
    const empty = entries.filter(([, value]) => value.trim() === '').map(([key]) => key)
    expect(empty).toEqual([])
  })

  it('only asks for keys the catalogue has, and has no key nobody asks for', () => {
    const rust = filesUnder(ROOT, 'desktop/src', ['.rs']).map(read).join('\n')
    const used = [...rust.matchAll(/i18n::tf?\(\s*"([\w.]+)"/g)].map((match) => match[1])
    expect(used.filter((key) => !(key in DESKTOP_EN))).toEqual([])
    const unused = Object.keys(DESKTOP_EN).filter(
      (key) => !key.startsWith('ui.') && !rust.includes(`"${key}"`)
    )
    expect(unused).toEqual([])
  })
})

describe('desktop window (desktop/ui/)', () => {
  const html = read('desktop/ui/index.html')
  const js = read('desktop/ui/app.js')
  const page = () => new JSDOM(html, { runScripts: 'outside-only', url: 'https://tauri.localhost/' })
  /** Not translatable: the brand, file extensions and the zeroed counters. */
  const NOT_COPY = ['FireMD Sync', '.md', '.canvas', '0']

  const visibleText = (document: Document) => {
    const found: string[] = []
    const walk = (node: ChildNode) => {
      if (node.nodeName === 'SCRIPT') return
      const text = node.nodeType === 3 ? (node.textContent ?? '').trim() : ''
      if (text) found.push(text)
      node.childNodes.forEach(walk)
    }
    walk(document.body)
    return found
  }

  it('asks only for keys in en.json, and en.json has no ui.* key nobody asks for', () => {
    const markup = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1])
    const script = scriptLiterals(js)
      .map(({ text }) => text)
      .filter((text) => text.startsWith('ui.'))
      .flatMap((key) => (`${key}.other` in DESKTOP_EN ? [`${key}.one`, `${key}.other`] : [key]))
    const used = new Set([...markup, ...script])
    expect(markup.length).toBeGreaterThan(25)
    expect([...used].filter((key) => !(key in DESKTOP_EN))).toEqual([])
    const ui = Object.keys(DESKTOP_EN).filter((key) => key.startsWith('ui.'))
    expect(ui.filter((key) => !used.has(key))).toEqual([])
  })

  it('has a slot in the HTML for every placeholder, and the other way round', () => {
    for (const node of page().window.document.querySelectorAll<HTMLElement>('[data-i18n]')) {
      const key = node.dataset.i18n!
      const slots = [...node.querySelectorAll<HTMLElement>('[data-i18n-slot]')]
      const placeholders = [...DESKTOP_EN[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1])
      expect(slots.map((slot) => slot.dataset.i18nSlot).sort(), key).toEqual(placeholders.sort())
    }
  })

  it('carries no copy of its own in the HTML', () => {
    const inline = visibleText(page().window.document).filter((text) => !NOT_COPY.includes(text))
    expect(inline).toEqual([])
  })

  /** Boots the real page against a catalogue where every string is marked with «». */
  const boot = async (status: Record<string, unknown>) => {
    const { window } = page()
    const strings = Object.fromEntries(
      Object.entries(DESKTOP_EN)
        .filter(([key]) => key.startsWith('ui.'))
        .map(([key, value]) => [key, `«${value}»`])
    )
    const replies: Record<string, unknown> = {
      get_strings: { locale: 'de', strings },
      app_info: { version: '1.2.3' },
      status,
    }
    Object.assign(window, {
      __TAURI__: { core: { invoke: async (command: string) => replies[command] } },
      setInterval: () => 0,
    })
    window.eval(js)
    await new Promise((done) => setTimeout(done, 20))
    return window.document
  }
  const signedOut = { logged_in: false, auto: true, interval_secs: 15, pending: 0 }

  it.each([
    ['signed out', signedOut],
    [
      'out of quota, with an account',
      {
        ...signedOut,
        logged_in: true,
        account: true,
        email: 'a@b.c',
        last_sync: 1_760_000_000_000,
        pending: 2,
        paused: { state: 'free-exhausted', renews_at: '2026-11-24T00:00:00.000Z' },
      },
    ],
  ])('paints every string from get_strings: %s', async (_name, status) => {
    const document = await boot(status)
    expect(document.documentElement.lang).toBe('de')
    expect(document.documentElement.classList.contains('i18n-pending')).toBe(false)
    // Text around a slot is one sentence split in two nodes: strip the marked runs first.
    const sentences = visibleText(document).join(' ')
    const unmarked = sentences.replace(/«[^«»]*(?:«[^«»]*»[^«»]*)*»/g, ' ').split(/\s{2,}/)
    const leftovers = unmarked
      .map((text) => text.replace(/FireMD Sync|v1\.2\.3|\b\d+\b/g, '').trim())
      .filter(Boolean)
    expect(leftovers).toEqual([])
  })

  it('keeps the markup inside a translated sentence and picks the plural form', async () => {
    const document = await boot({
      ...signedOut,
      pending: 1,
      paused: { state: 'storage-over' },
    })
    expect(document.querySelector('.agent .hint')!.innerHTML).toMatch(/under <strong[^>]*>«AI agents»<\/strong> on that folder/)
    expect(document.getElementById('notice')!.textContent).toBe(
      '«Account reached the 100 MB limit.» «1 file pending upload.»'
    )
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
