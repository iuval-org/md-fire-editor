/**
 * What is specific to German (issue #30): the two plural categories, `Intl`
 * formatting, typography and the width of fixed chrome, where German is the
 * longest of the languages. Key and placeholder parity live in `i18n.test.ts`
 * with the other catalogues.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localeTag, plural, resetI18nForTests, setLocale, t } from '../src/i18n/index.ts'
import { en } from '../src/i18n/en.ts'
import { de } from '../src/i18n/de.ts'
import { formatPropertyValue } from '../src/lib/properties.ts'
import { FREE_TIER } from '../src/lib/quota.ts'
import { formatPeriodEnd } from '../src/lib/subscription.ts'
import { syncDetail } from '../src/lib/syncStatus.ts'
import { formatBytes, formatUsd } from '../src/lib/usage.ts'

const NBSP = '\u00a0'

function flatten(node: unknown, prefix = ''): [string, string][] {
  if (typeof node === 'string') return [[prefix, node]]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    flatten(value, prefix === '' ? key : `${prefix}.${key}`)
  )
}

const GERMAN = flatten(de)
const ENGLISH = new Map(flatten(en))
const keysWhere = (wrong: (value: string) => boolean) =>
  GERMAN.filter(([, value]) => wrong(value)).map(([key]) => key)

beforeEach(() => setLocale('de'))
afterEach(() => resetI18nForTests())

describe('plural in German', () => {
  const openNotes = (count: number) =>
    plural(count, { one: t('mobileBar.openOne'), other: t('mobileBar.openOther') })

  it('has two categories, so the two-form runtime is enough', () => {
    const rules = new Intl.PluralRules(localeTag())
    expect(rules.resolvedOptions().pluralCategories.sort()).toEqual(['one', 'other'])
    expect(rules.select(0)).toBe('other')
  })

  it('renders note counts: zero is plural, one is singular', () => {
    expect(openNotes(0)).toBe('0 geöffnete Notizen')
    expect(openNotes(1)).toBe('1 geöffnete Notiz')
    expect(openNotes(2)).toBe('2 geöffnete Notizen')
    expect(openNotes(1_000_000)).toBe('1.000.000 geöffnete Notizen')
  })

  it('groups thousands when the caller passes the count through `t` first', () => {
    const count = 1234
    expect(
      plural(count, {
        one: t('note.renamedTag', { count }),
        other: t('note.renamedTagOther', { count }),
      })
    ).toBe('Tag in 1.234 Notizen umbenannt.')
  })

  it('reaches the sync status, which is a real caller', () => {
    const status = { connected: true, pendingWrites: 1 } as Parameters<typeof syncDetail>[0]
    expect(syncDetail(status)).toBe('1 Änderung noch nicht gesendet')
    expect(syncDetail({ ...status, pendingWrites: 3 })).toBe('3 Änderungen noch nicht gesendet')
  })
})

describe('formatting in German', () => {
  it('writes the operations a day with a dot', () => {
    expect(
      t('quotaBand.freeExhausted', { quota: FREE_TIER.humanOpsPerDay, utc: '', local: '' })
    ).toContain('die 6.000 kostenlosen Änderungen')
  })

  it('writes byte counts with a decimal comma', () => {
    expect(formatBytes(0)).toBe(`0${NBSP}B`)
    expect(formatBytes(1)).toBe(`1${NBSP}B`)
    expect(formatBytes(2048)).toBe(`2,0${NBSP}KB`)
    expect(formatBytes(100 * 1024 ** 2)).toBe(`100,0${NBSP}MB`)
  })

  it('writes dollar amounts with the sign after, keeping fractions of a cent', () => {
    expect(formatUsd(0)).toBe(`0,00${NBSP}$`)
    expect(formatUsd(0.0031)).toBe(`0,0031${NBSP}$`)
    expect(formatUsd(0.05)).toBe(`0,050${NBSP}$`)
    expect(formatUsd(5)).toBe(`5,00${NBSP}$`)
  })

  it('writes dates with German months', () => {
    const subscription = {
      status: 'active',
      currentPeriodEnd: '2026-12-23T12:00:00Z',
    } as unknown as Parameters<typeof formatPeriodEnd>[0]
    expect(formatPeriodEnd(subscription)).toBe('23. Dez. 2026')
  })

  it('writes relative times and yes/no properties in German', () => {
    expect(t('agents.hoursAgo', { count: 3 })).toBe(`vor 3${NBSP}Std.`)
    expect(t('agents.daysAgo', { count: 2 })).toBe('vor 2 Tagen')
    expect(formatPropertyValue({ key: 'done', type: 'checkbox', value: true })).toBe('ja')
  })
})

describe('German typography and glossary', () => {
  it('uses German quotes and a spaced en dash', () => {
    expect(keysWhere((value) => /["'”’«»—]/.test(value))).toEqual([])
    // Every „ is closed by “, in that order.
    expect(keysWhere((value) => value.replace(/„[^„“]*“/g, '').match(/[„“]/) !== null)).toEqual([])
  })

  it('keeps a number on the same line as its unit', () => {
    expect(keysWhere((value) => /[\d}] (B\b|KB|MB|\$|%|Min\.|Std\.|Monate)|z\. B\./.test(value))).toEqual([])
    expect(de.error.storageOver).toContain(`100${NBSP}MB`)
  })

  it('has one noun for sync and one form of address', () => {
    expect(keysWhere((value) => /abgleich/i.test(value))).toEqual([])
    expect(keysWhere((value) => /\b(Ihre?[mnrs]?|Ihnen)\b/.test(value))).toEqual([])
    expect(keysWhere((value) => /Leinwand|Tresor|Schlagwort/.test(value))).toEqual([])
  })
})

describe('no leftover English', () => {
  /**
   * Every value that is spelled the same in both languages, checked one by one:
   * German words ("Name", "Text"), glossary nouns and pure placeholders. A new
   * entry here is a decision, not a default.
   */
  const SHARED = [
    'canvas.colour.cyan', 'canvas.colour.orange', 'canvas.menu.canvas', 'canvas.surfaceLabel',
    'note.canvas', 'quickSwitch.canvas',
    'editor.toolbar', 'folder.nameLabel', 'property.text', 'sync.offline', 'theme.oliva.name',
    'menu.folder.tags', 'sidebar.tags',
    'settings.account.facts.admin', 'settings.tabs.team', 'settings.tabs.vault', 'settings.version',
    'share.emailPlaceholder', 'team.addPlaceholder', 'team.heading',
    'themeDialog.families.text', 'themeDialog.tokenLabels.text',
    'themeDialog.typefaceHybrid', 'themeDialog.typefaceMono',
    'usage.badge.admin', 'usage.badge.prepaid', 'usage.cost.backup', 'usage.group.server',
  ]

  it('shares with English only the values decided on purpose', () => {
    const identical = GERMAN.filter(([key, value]) => ENGLISH.get(key) === value).map(([key]) => key)
    expect(identical.sort()).toEqual([...SHARED].sort())
  })
})

describe('fixed-size chrome', () => {
  // Characters, placeholders counted as one: what fits on one line at 320px.
  it.each([
    ['mobileBar.', 36],
    ['settings.tabs.', 20],
    ['menu.note.', 16],
    ['menu.folder.', 16],
    ['tabs.', 20],
    ['editor.', 16],
    ['usage.tabs.', 12],
  ])('keeps %s labels within %i characters', (prefix, max) => {
    // The delete confirmation is a dialog, not a menu row.
    const long = GERMAN.filter(
      ([key]) => key.startsWith(prefix) && !/delete(Title|Body)$/.test(key) && key !== 'editor.openWikilinkHint'
    )
      .map(([key, value]) => [key, value.replace(/\{\w+\}/g, 'X').length] as const)
      .filter(([, length]) => length > max)
    expect(long).toEqual([])
  })
})
