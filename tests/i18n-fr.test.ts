/**
 * What is specific to French (issue #29): three plural categories with a
 * singular zero, `Intl` formatting, typography and the width of fixed chrome.
 * Key and placeholder parity live in `i18n.test.ts` with the other catalogues.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localeTag, plural, resetI18nForTests, setLocale, t } from '../src/i18n/index.ts'
import { en } from '../src/i18n/en.ts'
import { fr } from '../src/i18n/fr.ts'
import { syncDetail } from '../src/lib/syncStatus.ts'
import { formatPropertyValue } from '../src/lib/properties.ts'
import { formatPeriodEnd } from '../src/lib/subscription.ts'
import { formatBytes, formatUsd } from '../src/lib/usage.ts'

const NBSP = '\u00a0'

/** `Intl` separates thousands with U+202F; which space it is does not matter here. */
const spaces = (value: string) => value.replace(/[\u00a0\u202f]/g, ' ')

function flatten(node: unknown, prefix = ''): [string, string][] {
  if (typeof node === 'string') return [[prefix, node]]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    flatten(value, prefix === '' ? key : `${prefix}.${key}`)
  )
}

const FRENCH = flatten(fr)
const ENGLISH = new Map(flatten(en))

beforeEach(() => setLocale('fr'))
afterEach(() => resetI18nForTests())

describe('plural in French', () => {
  const openNotes = (count: number) =>
    spaces(
      plural(count, {
        one: t('mobileBar.openOne'),
        many: t('mobileBar.openMany'),
        other: t('mobileBar.openOther'),
      })
    )

  it('renders zero and one with the singular', () => {
    expect(new Intl.PluralRules(localeTag()).select(0)).toBe('one')
    expect(openNotes(0)).toBe('0 note ouverte')
    expect(openNotes(1)).toBe('1 note ouverte')
  })

  it('renders everyday counts with the plural', () => {
    expect(openNotes(2)).toBe('2 notes ouvertes')
    expect(openNotes(6000)).toBe('6 000 notes ouvertes')
  })

  it('renders an exact million with "de"', () => {
    expect(new Intl.PluralRules(localeTag()).select(1_000_000)).toBe('many')
    expect(openNotes(1_000_000)).toBe('1 000 000 de notes ouvertes')
    expect(openNotes(1_000_001)).toBe('1 000 001 notes ouvertes')
  })

  it('falls back to `other` when a caller has no `many` form', () => {
    expect(spaces(plural(1_000_000, { one: '{count} a', other: '{count} b' }))).toBe('1 000 000 b')
  })

  it('reaches the sync status, which is a real caller', () => {
    const status = { connected: true, pendingWrites: 1 } as Parameters<typeof syncDetail>[0]
    expect(syncDetail(status)).toBe('1 modification pas encore envoyée')
    expect(syncDetail({ ...status, pendingWrites: 3 })).toBe('3 modifications pas encore envoyées')
  })
})

describe('formatting in French', () => {
  it('writes byte counts with a decimal comma and French units', () => {
    expect(spaces(formatBytes(512))).toBe('512 o')
    expect(spaces(formatBytes(2048))).toBe('2,0 Ko')
    expect(spaces(formatBytes(100 * 1024 ** 2))).toBe('100,0 Mo')
  })

  it('writes dollar amounts the French way, keeping fractions of a cent', () => {
    expect(spaces(formatUsd(0))).toBe('0,00 $US')
    expect(spaces(formatUsd(0.0031))).toBe('0,0031 $US')
    expect(spaces(formatUsd(5))).toBe('5,00 $US')
  })

  it('writes dates with French months', () => {
    const subscription = {
      status: 'active',
      currentPeriodEnd: '2026-12-23T12:00:00Z',
    } as unknown as Parameters<typeof formatPeriodEnd>[0]
    expect(formatPeriodEnd(subscription)).toBe('23 déc. 2026')
  })

  it('writes relative times and yes/no properties in French', () => {
    expect(spaces(t('agents.hoursAgo', { count: 3 }))).toBe('il y a 3 h')
    expect(formatPropertyValue({ key: 'done', type: 'checkbox', value: true })).toBe('oui')
  })
})

describe('French typography', () => {
  /** Code and times keep their own punctuation. */
  const prose = (value: string) => value.replace(/`[^`]*`/g, 'x').replace(/\d\d:\d\d/g, '')

  it('puts a non-breaking space before double punctuation and inside quotes', () => {
    const wrong = FRENCH.filter(([, value]) => {
      const text = prose(value)
      return /[^\u00a0][:;?!»%]/.test(text) || /«[^\u00a0]/.test(text)
    }).map(([key]) => key)
    expect(wrong).toEqual([])
  })

  it('keeps a number on the same line as its unit', () => {
    const wrong = FRENCH.filter(([, value]) => /\d (Ko|Mo|\$US|mois|000)/.test(value))
    expect(wrong.map(([key]) => key)).toEqual([])
    expect(fr.error.storageOver).toContain(`100${NBSP}Mo`)
  })

  it('uses French quotes and apostrophes', () => {
    const wrong = FRENCH.filter(([, value]) => /["'“”]/.test(value)).map(([key]) => key)
    expect(wrong).toEqual([])
  })
})

describe('no leftover English', () => {
  /**
   * Every value that is spelled the same in both languages, checked one by one:
   * French words ("Note", "Date"), glossary nouns and pure placeholders. A new
   * entry here is a decision, not a default.
   */
  const SHARED = [
    'note.kind', 'note.canvas',
    'sync.local', 'guest.localBadge',
    'theme.consola.name', 'theme.obsidiana.name', 'theme.oliva.name',
    'property.date',
    'menu.label',
    'settings.version', 'settings.tabs.vault', 'settings.account.facts.notes',
    'settings.account.facts.admin',
    'canvas.surfaceLabel', 'canvas.toolbar.direction',
    'canvas.colour.orange', 'canvas.colour.cyan', 'canvas.colour.violet',
    'canvas.menu.canvas', 'canvas.menu.addNote',
    'usage.badge.admin', 'usage.quota.admin', 'usage.agentOps', 'usage.stat.notes',
    // Duration units: French writes hours and minutes with the same symbols.
    'usage.duration.hours', 'usage.duration.hoursOnly',
    'usage.duration.minutes', 'usage.duration.seconds',
    'auth.subtitleAfter', 'quickSwitch.canvas',
    'themeDialog.typefaceSans', 'themeDialog.typefaceSerif', 'themeDialog.typefaceMono',
    'themeDialog.accent', 'themeDialog.tokenLabels.accent', 'themeDialog.families.accent',
    'themeDialog.tokenLabels.success', 'themeDialog.families.surfaces',
  ]

  it('shares with English only the values decided on purpose', () => {
    const identical = FRENCH.filter(([key, value]) => ENGLISH.get(key) === value).map(([key]) => key)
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
    const long = FRENCH.filter(([key]) => key.startsWith(prefix) && key !== 'editor.openWikilinkHint')
      .map(([key, value]) => [key, value.replace(/\{\w+\}/g, 'X').length] as const)
      .filter(([, length]) => length > max)
    expect(long).toEqual([])
  })
})
