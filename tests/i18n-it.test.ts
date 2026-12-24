/**
 * What is specific to Italian (issue #32): three plural categories with a
 * plural zero, `Intl` formatting, elision, typography and the width of fixed
 * chrome. Key and placeholder parity live in `i18n.test.ts` with the others.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localeTag, plural, resetI18nForTests, setLocale, t } from '../src/i18n/index.ts'
import { en } from '../src/i18n/en.ts'
import { it as italian } from '../src/i18n/it.ts'
import { syncDetail } from '../src/lib/syncStatus.ts'
import { formatPropertyValue } from '../src/lib/properties.ts'
import { formatPeriodEnd } from '../src/lib/subscription.ts'
import { formatBytes, formatUsd } from '../src/lib/usage.ts'

const NBSP = '\u00a0'

function flatten(node: unknown, prefix = ''): [string, string][] {
  if (typeof node === 'string') return [[prefix, node]]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    flatten(value, prefix === '' ? key : `${prefix}.${key}`)
  )
}

const ITALIAN = flatten(italian)
const ENGLISH = new Map(flatten(en))

/** Keys whose value matches, so a failure names the entry to fix. */
const keysMatching = (pattern: RegExp) =>
  ITALIAN.filter(([, value]) => pattern.test(value)).map(([key]) => key)

beforeEach(() => setLocale('it'))
afterEach(() => resetI18nForTests())

describe('plural in Italian', () => {
  const openNotes = (count: number) =>
    plural(count, {
      one: t('mobileBar.openOne'),
      many: t('mobileBar.openMany'),
      other: t('mobileBar.openOther'),
    })

  it('renders only one with the singular: zero is plural', () => {
    expect(new Intl.PluralRules(localeTag()).select(0)).toBe('other')
    expect(openNotes(0)).toBe('0 note aperte')
    expect(openNotes(1)).toBe('1 nota aperta')
    expect(openNotes(2)).toBe('2 note aperte')
  })

  it('renders an exact million with "di"', () => {
    expect(new Intl.PluralRules(localeTag()).select(1_000_000)).toBe('many')
    expect(openNotes(1_000_000)).toBe('1.000.000 di note aperte')
    expect(openNotes(1_000_001)).toBe('1.000.001 note aperte')
  })

  it('reaches the sync status, which is a real caller', () => {
    const status = { connected: true, pendingWrites: 1 } as Parameters<typeof syncDetail>[0]
    expect(syncDetail(status)).toBe('1 modifica non ancora inviata')
    expect(syncDetail({ ...status, pendingWrites: 3 })).toBe('3 modifiche non ancora inviate')
  })
})

describe('formatting in Italian', () => {
  it('writes byte counts with a decimal comma', () => {
    expect(formatBytes(512)).toBe(`512${NBSP}B`)
    expect(formatBytes(2048)).toBe(`2,0${NBSP}KB`)
    expect(formatBytes(100 * 1024 ** 2)).toBe(`100,0${NBSP}MB`)
  })

  it('writes dollar amounts the Italian way, keeping fractions of a cent', () => {
    expect(formatUsd(0)).toBe(`0,00${NBSP}USD`)
    expect(formatUsd(0.0031)).toBe(`0,0031${NBSP}USD`)
    expect(formatUsd(5)).toBe(`5,00${NBSP}USD`)
  })

  it('writes thousands with a dot', () => {
    expect((12_345).toLocaleString(localeTag())).toBe('12.345')
  })

  it('writes dates, relative times and yes/no properties in Italian', () => {
    const subscription = {
      status: 'active',
      currentPeriodEnd: '2026-12-23T12:00:00Z',
    } as unknown as Parameters<typeof formatPeriodEnd>[0]
    expect(formatPeriodEnd(subscription)).toBe('23 dic 2026')
    expect(t('agents.hoursAgo', { count: 3 })).toBe(`3${NBSP}h fa`)
    expect(formatPropertyValue({ key: 'done', type: 'checkbox', value: true })).toBe('sì')
  })
})

describe('Italian typography', () => {
  it('uses typographic quotes and apostrophes', () => {
    expect(keysMatching(/["'«»]/)).toEqual([])
  })

  it('leaves no space after an elided article', () => {
    expect(keysMatching(/(^|\s)(l|un|dell|all|dall|nell|sull|quell|quest)’\s/i)).toEqual([])
  })

  it('elides before a vowel instead of writing the full article', () => {
    expect(keysMatching(/\b([Ll]o|[Ll]a|[Uu]na|dello|della|allo|alla|dallo|dalla|nello|nella) [aeiou]/)).toEqual([])
  })

  it('never puts an article right before a date: "il 8 dicembre" is wrong', () => {
    expect(keysMatching(/\b(il|al|del|dal|nel|sul) \{date\}/i)).toEqual([])
  })

  it('writes accents as accents, not as apostrophes', () => {
    expect(keysMatching(/\b(e|perche|piu|puo|gia|cosi|proprieta|modalita)’/i)).toEqual([])
    expect(keysMatching(/\b(perche|perchè|piu|puo|gia|cosi|proprieta|modalita)\b(?![’\p{L}])/iu)).toEqual([])
  })

  it('keeps a number on the same line as its unit', () => {
    expect(keysMatching(/(\d|\}) (B|KB|MB|USD|mesi|min|h)\b/)).toEqual([])
    expect(italian.error.storageOver).toContain(`100${NBSP}MB`)
  })
})

describe('no leftover English', () => {
  /**
   * Every value that is spelled the same in both languages, checked one by one:
   * Italian words ("Account", "Menu"), glossary nouns and pure placeholders. A
   * new entry here is a decision, not a default.
   */
  const SHARED = [
    'note.canvas', 'quickSwitch.canvas', 'canvas.surfaceLabel', 'canvas.menu.canvas',
    'canvas.menu.newCard', 'canvas.menu.card',
    'auth.subtitleAfter', 'settings.version',
    'sync.offline', 'property.no', 'menu.label',
    'settings.tabs.account', 'account.label',
    'settings.tabs.team', 'team.heading', 'settings.tabs.vault',
    'settings.account.facts.admin', 'usage.badge.admin', 'usage.quota.admin',
    'usage.group.server',
    'themeDialog.typefaceSans', 'themeDialog.typefaceSerif', 'themeDialog.typefaceMono',
  ]

  it('shares with English only the values decided on purpose', () => {
    const identical = ITALIAN.filter(([key, value]) => ENGLISH.get(key) === value).map(([key]) => key)
    expect(identical.sort()).toEqual([...SHARED].sort())
  })
})

describe('fixed-size chrome', () => {
  // Characters, placeholders counted as one: what fits on one line at 320px.
  it.each([
    ['mobileBar.', 36],
    ['settings.tabs.', 20],
    ['menu.note.', 16],
    ['tabs.', 20],
    ['editor.', 16],
  ])('keeps %s labels within %i characters', (prefix, max) => {
    const long = ITALIAN.filter(([key]) => key.startsWith(prefix) && key !== 'editor.openWikilinkHint')
      .map(([key, value]) => [key, value.replace(/\{\w+\}/g, 'X').length] as const)
      .filter(([, length]) => length > max)
    expect(long).toEqual([])
  })
})
