import { afterEach, describe, expect, it } from 'vitest'
import {
  LOCALE_NAMES,
  LOCALE_STORAGE_KEY,
  browserLocale,
  chooseLocale,
  currentLocale,
  localeTag,
  plural,
  resetI18nForTests,
  saveLocale,
  setLocale,
  startLocale,
  storedLocale,
  t,
} from '../src/i18n/index.ts'
import { en } from '../src/i18n/en.ts'
import { es } from '../src/i18n/es.ts'
import { de } from '../src/i18n/de.ts'
import { fr } from '../src/i18n/fr.ts'
import { it as italian } from '../src/i18n/it.ts'
import { pt } from '../src/i18n/pt.ts'

describe('t', () => {
  it('reads a dot path from the catalogue', () => {
    expect(t('auth.signIn')).toBe('Sign in with Google')
    expect(t('app.loading')).toBe('Loading…')
  })

  it('replaces placeholders and tolerates extra params', () => {
    expect(t('sidebar.noteActions', { title: 'Recipes' })).toBe('Actions for Recipes')
    expect(t('note.deleteTitle', { title: 'Recipes', unused: 1 })).toBe('Delete "Recipes"?')
  })

  it('writes a number the way the language does, and a string as it came', async () => {
    expect(t('notice.importDone', { count: 1234 })).toBe('Imported 1,234 notes.')
    expect(t('note.marginLabel', { version: '1234', date: '2026-12-22' })).toContain('version 1234')
    await setLocale('de')
    expect(t('notice.importDone', { count: 1234 })).toBe('Importierte Notizen: 1.234.')
  })

  it('leaves a placeholder alone when the param is missing, instead of printing undefined', () => {
    expect(t('sidebar.noteActions')).toBe('Actions for {title}')
  })

  it('throws on a missing key in development instead of shipping [missing]', () => {
    // The compiler already blocks unknown keys; this covers a runtime path that
    // reaches the catalogue with a key the types never saw.
    expect(() => t('auth.notAKey' as never)).toThrow(/missing key/)
  })
})

describe('plural', () => {
  it('uses Intl.PluralRules rather than a hand-written suffix', () => {
    const forms = { one: '{count} note', other: '{count} notes' }
    expect(plural(1, forms)).toBe('1 note')
    expect(plural(0, forms)).toBe('0 notes')
    expect(plural(7, forms)).toBe('7 notes')
    expect(plural(1000, forms)).toBe('1,000 notes')
  })
})

describe('locale registry', () => {
  it('starts on English and exposes an Intl tag', () => {
    expect(currentLocale()).toBe('en')
    expect(localeTag()).toBe('en-US')
  })

  it('ignores a switch to the language already active', async () => {
    await setLocale('en')
    expect(currentLocale()).toBe('en')
    expect(t('app.loading')).toBe(en.app.loading)
  })

  it('can be reset for tests', () => {
    resetI18nForTests()
    expect(currentLocale()).toBe('en')
  })
})

describe('Spanish catalogue', () => {
  it('switches every read through `t` without a reload', async () => {
    await setLocale('es')
    expect(currentLocale()).toBe('es')
    expect(localeTag()).toBe('es-ES')
    expect(t('auth.signIn')).toBe('Entrar con Google')
    expect(t('settings.tabs.language')).toBe('Idioma')
    expect(t('sidebar.noteActions', { title: 'Recetas' })).toBe('Acciones de Recetas')

    // Back to English: the same runtime, the other catalogue.
    await setLocale('en')
    expect(t('auth.signIn')).toBe(en.auth.signIn)
  })

  it('pluralises with the Spanish rule', async () => {
    await setLocale('es')
    const forms = { one: '{count} nota', other: '{count} notas' }
    expect(plural(1, forms)).toBe('1 nota')
    expect(plural(3, forms)).toBe('3 notas')
  })

  it('names each language in its own language, outside the catalogue', () => {
    // A selector whose labels come from the catalogue would translate itself:
    // "Spanish" would read "Español" only after switching to it.
    expect(LOCALE_NAMES).toEqual({
      en: 'English',
      es: 'Español',
      de: 'Deutsch',
      fr: 'Français',
      it: 'Italiano',
      pt: 'Português (Brasil)',
    })
  })
})

/**
 * A `localStorage` for the node environment: the app guards for its absence, so
 * the persistence tests have to hand one over instead of reading a real one.
 */
function fakeStorage(): Storage {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
    key: (index: number) => [...items.keys()][index] ?? null,
    get length() {
      return items.size
    },
  } as Storage
}

describe('locale preference', () => {
  it('maps the browser tags onto the catalogues that exist', () => {
    expect(browserLocale(['es-AR'])).toBe('es')
    expect(browserLocale(['en-GB', 'es'])).toBe('es')
    expect(browserLocale(['de-AT'])).toBe('de')
    expect(browserLocale(['de', 'es'])).toBe('de')
    expect(browserLocale(['es', 'de'])).toBe('es')
    expect(browserLocale(['fr-FR'])).toBe('fr')
    expect(browserLocale(['fr-CA', 'es'])).toBe('fr')
    expect(browserLocale(['es', 'fr'])).toBe('es')
    expect(browserLocale(['it-CH'])).toBe('it')
    expect(browserLocale(['it', 'fr'])).toBe('it')
    // Lower Sorbian is not German and North Frisian is not French: the whole
    // language subtag has to match.
    expect(browserLocale(['dsb', 'den'])).toBe('en')
    expect(browserLocale(['frr'])).toBe('en')
    expect(browserLocale(['pt-BR'])).toBe('pt')
    // There is one Portuguese catalogue, and it is closer than English.
    expect(browserLocale(['pt-PT'])).toBe('pt')
    expect(browserLocale(['pt', 'es'])).toBe('pt')
    expect(browserLocale(['es', 'pt'])).toBe('es')
    expect(browserLocale(['ja-JP'])).toBe('en')
    expect(browserLocale([])).toBe('en')
  })

  it('remembers the choice and ignores a value from a removed language', () => {
    const storage = fakeStorage()
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })

    expect(storedLocale()).toBeNull()
    saveLocale('es')
    expect(storage.getItem(LOCALE_STORAGE_KEY)).toBe('es')
    expect(storedLocale()).toBe('es')

    storage.setItem(LOCALE_STORAGE_KEY, 'xx')
    expect(storedLocale()).toBeNull()
    delete (globalThis as { localStorage?: Storage }).localStorage
  })

  it('starts on the stored language instead of the browser one', async () => {
    const storage = fakeStorage()
    storage.setItem(LOCALE_STORAGE_KEY, 'es')
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })

    expect(await startLocale()).toBe('es')
    expect(t('auth.signIn')).toBe('Entrar con Google')

    delete (globalThis as { localStorage?: Storage }).localStorage
  })

  it('switching from the selector writes the preference', async () => {
    const storage = fakeStorage()
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })

    await chooseLocale('es')
    expect(currentLocale()).toBe('es')
    expect(storage.getItem(LOCALE_STORAGE_KEY)).toBe('es')

    delete (globalThis as { localStorage?: Storage }).localStorage
  })

  it('runs with no storage at all, which is the case in this environment', () => {
    expect(typeof localStorage).toBe('undefined')
    expect(storedLocale()).toBeNull()
    expect(() => saveLocale('es')).not.toThrow()
  })
})

/** Every dot path in a catalogue, pointing at its value. */
function flatten(node: unknown, prefix = '', out: Record<string, string> = {}) {
  if (typeof node === 'string') {
    out[prefix] = node
    return out
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      flatten(value, prefix === '' ? key : `${prefix}.${key}`, out)
    }
  }
  return out
}

/** The `{name}` params a value expects, sorted, for comparing two catalogues. */
function placeholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
}

describe('catalogue shape', () => {
  it('has no empty values, so a translator cannot silently blank a label', () => {
    const walk = (node: unknown, path: string): string[] => {
      if (typeof node === 'string') return node.trim() === '' ? [path] : []
      if (node && typeof node === 'object') {
        return Object.entries(node).flatMap(([key, value]) => walk(value, `${path}.${key}`))
      }
      return []
    }
    expect(walk(en, 'en')).toEqual([])
    expect(walk(es, 'es')).toEqual([])
    expect(walk(de, 'de')).toEqual([])
    expect(walk(fr, 'fr')).toEqual([])
    expect(walk(italian, 'it')).toEqual([])
    expect(walk(pt, 'pt')).toEqual([])
  })

  it('keeps every key of the English catalogue: `tsc` enforces it, this says where', () => {
    const english = Object.keys(flatten(en)).sort()
    expect(Object.keys(flatten(es)).sort()).toEqual(english)
    expect(Object.keys(flatten(de)).sort()).toEqual(english)
    expect(Object.keys(flatten(fr)).sort()).toEqual(english)
    expect(Object.keys(flatten(italian)).sort()).toEqual(english)
    expect(Object.keys(flatten(pt)).sort()).toEqual(english)
  })

  it.each([
    ['es', es],
    ['de', de],
    ['fr', fr],
    ['it', italian],
    ['pt', pt],
  ])('keeps the placeholders of every value in %s, so no sentence loses its param', (_, messages) => {
    const english = flatten(en)
    const translated = flatten(messages)
    const mismatched = Object.keys(english).filter(
      (key) => placeholders(english[key]).join() !== placeholders(translated[key]).join()
    )
    expect(mismatched).toEqual([])
  })

  it('translates instead of copying the English text', () => {
    const english = flatten(en)
    const spanish = flatten(es)
    // A few values are the same word in both languages on purpose ("Manual",
    // "Local", the theme names), so this is a share, not a list. Measured: 12
    // of 680 when this was written.
    const identical = Object.keys(english).filter((key) => english[key] === spanish[key])
    expect(identical.length).toBeLessThan(Object.keys(english).length * 0.1)
  })
})

afterEach(() => {
  resetI18nForTests()
})
