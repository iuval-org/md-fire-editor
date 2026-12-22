import { useSyncExternalStore } from 'react'
import { en } from './en.ts'

/**
 * Minimal, typed i18n. No dependency, no runtime catalogue fetch for the default
 * language, and every `t()` key is checked by the compiler — a typo is a build
 * error, not a `[missing]` in the UI.
 *
 * Adding a language later:
 *   1. copy `en.ts` to `xx.ts`, translate the values, keep the same keys;
 *   2. type it as `Messages` so a missing key fails `tsc`;
 *   3. add the loader to `LOADERS` (through `import()`, never a static import),
 *      the tag to `LOCALE_TAGS` and the endonym to `LOCALE_NAMES`;
 *   4. `setLocale('xx')` — it loads lazily and re-renders through `useT()`.
 */

/**
 * The catalogue's shape with widened values: `en` is `as const`, so its values
 * are literal types, and a translation holds its own text. The keys stay exact,
 * which is the point — a missing, extra or misspelled key fails `tsc`.
 */
type Widen<T> = { [K in keyof T]: T[K] extends string ? string : Widen<T[K]> }

export type Messages = Widen<typeof en>

type Join<Head extends string, Tail extends string> = `${Head}.${Tail}`
type Paths<T, Prefix extends string = ''> = {
  [K in keyof T & string]: T[K] extends string
    ? Prefix extends ''
      ? K
      : Join<Prefix, K>
    : Paths<T[K], Prefix extends '' ? K : Join<Prefix, K>>
}[keyof T & string]

/** Every valid dot path, e.g. `'auth.signIn'`. */
export type MessageKey = Paths<Messages>

export type Locale = 'en' | 'es' | 'de' | 'fr' | 'it' | 'pt'

/** BCP 47 tags for `Intl` (dates, numbers, relative times). */
export const LOCALE_TAGS: Record<Locale, string> = {
  en: 'en-US',
  es: 'es-ES',
  de: 'de-DE',
  fr: 'fr-FR',
  it: 'it-IT',
  pt: 'pt-BR',
}

/**
 * Each language in its own name, which is the only label a language selector
 * can show without translating itself. Not catalogue values: "Español" is
 * called that in every catalogue.
 */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: 'English',
  es: 'Español',
  de: 'Deutsch',
  fr: 'Français',
  it: 'Italiano',
  pt: 'Português (Brasil)',
}

/**
 * Loaders. Only the default language is in the boot chunk; every other
 * catalogue arrives through `import()`, so `tests/bundle-budget.test.ts` keeps
 * its one-hop exemption (`i18n/index` -> `i18n/en`) and the next language costs
 * nothing until someone picks it.
 */
const LOADERS: Record<Locale, () => Promise<Messages>> = {
  en: async () => en,
  es: async () => (await import('./es.ts')).es,
  de: async () => (await import('./de.ts')).de,
  fr: async () => (await import('./fr.ts')).fr,
  it: async () => (await import('./it.ts')).it,
  pt: async () => (await import('./pt.ts')).pt,
}

/** Lookup helper, so the call site never narrows `LOADERS[next]` to `never`. */
function loaderFor(next: Locale): () => Promise<Messages> {
  return LOADERS[next]
}

let catalog: Messages = en
let locale: Locale = 'en'
const listeners = new Set<() => void>()

export function currentLocale(): Locale {
  return locale
}

export function localeTag(): string {
  return LOCALE_TAGS[locale]
}

export const LOCALE_STORAGE_KEY = 'firemd-locale'

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && value in LOCALE_TAGS
}

/**
 * The language to start in: the first tag this browser asks for that has a
 * translation. Anything else gets English, which is also the fallback for a
 * browser that reports nothing.
 */
export function browserLocale(tags: readonly string[]): Locale {
  for (const tag of tags) {
    const language = tag.toLowerCase().split('-')[0]
    if (language !== 'en' && isLocale(language)) return language
  }
  return 'en'
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** The stored choice, or null when there is none or it is a stale value. */
export function storedLocale(): Locale | null {
  try {
    const raw = storage()?.getItem(LOCALE_STORAGE_KEY)
    return isLocale(raw) ? raw : null
  } catch {
    return null
  }
}

/** A full or blocked storage only costs the preference, never the app. */
export function saveLocale(next: Locale): void {
  try {
    storage()?.setItem(LOCALE_STORAGE_KEY, next)
  } catch {
    // See above: the switch already happened in memory.
  }
}

/** Loads and switches the catalogue; every subscribed component re-renders. */
export async function setLocale(next: Locale): Promise<void> {
  if (next === locale) return
  catalog = await loaderFor(next)()
  locale = next
  // Read out loud by a screen reader and used by the browser for hyphenation,
  // so it follows the catalogue rather than the build.
  if (typeof document !== 'undefined') document.documentElement.lang = LOCALE_TAGS[next]
  for (const listener of Array.from(listeners)) listener()
}

/**
 * Switches and remembers, which is what the language selector does. Separate
 * from `setLocale` so a test (or a future URL-based preview) can switch for one
 * render without writing a preference.
 */
export async function chooseLocale(next: Locale): Promise<void> {
  saveLocale(next)
  await setLocale(next)
}

/**
 * Applies the remembered choice — or the browser's — before the first paint, so
 * a returning visitor never sees a flash of the other language. Resolves at
 * once when the answer is the language already loaded.
 */
export async function startLocale(): Promise<Locale> {
  const tags =
    typeof navigator === 'undefined'
      ? []
      : (navigator.languages ?? [navigator.language]).filter(Boolean)
  const next = storedLocale() ?? browserLocale(tags)
  await setLocale(next)
  return locale
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Reads the catalogue (not the locale) so a switch re-renders: the identity of
 * the object changes when `setLocale` swaps it.
 */
function snapshot(): Messages {
  return catalog
}

export interface Params {
  [name: string]: string | number
}

function read(key: string): string {
  const value = key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog)
  if (typeof value === 'string') return value
  // A missing key is a programming error, and the guard test scans for these.
  if (import.meta.env.DEV) throw new Error(`i18n: missing key "${key}"`)
  return key
}

/**
 * A number is written the way the language writes it ("1.000" in German or
 * Portuguese), so a caller passes the count and never formats it. An identifier
 * that happens to be a number (a version) goes in as a string.
 */
function format(value: string | number): string {
  return typeof value === 'number' ? value.toLocaleString(localeTag()) : value
}

/** Translates a dot path, replacing `{placeholders}`. */
export function t(key: MessageKey, params?: Params): string {
  const template = read(key)
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? format(params[name]) : match
  )
}

/**
 * Plural form for the current locale; `{count}` is the number written the way
 * the language writes it ("1 000 000").
 *
 * `many` is the third CLDR category of French, Italian and Spanish, used for exact
 * millions ("1 000 000 de notes"). A language without it never selects it, and
 * a caller that leaves it out gets `other`.
 */
export function plural(
  count: number,
  forms: { one: string; many?: string; other: string }
): string {
  const rule = new Intl.PluralRules(localeTag()).select(count)
  const template =
    rule === 'one' ? forms.one : rule === 'many' ? (forms.many ?? forms.other) : forms.other
  return template.replace(/\{count\}/g, format(count))
}

/** For components: subscribes to locale changes and returns the same `t`. */
export function useT(): typeof t {
  useSyncExternalStore(subscribe, snapshot, snapshot)
  return t
}

/** Tests only: restores the default catalogue. */
export function resetI18nForTests(): void {
  catalog = en
  locale = 'en'
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LOCALE_STORAGE_KEY)
  } catch {
    // A blocked storage has nothing stored to clean up.
  }
}
