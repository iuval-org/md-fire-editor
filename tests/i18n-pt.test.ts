/**
 * What is specific to Brazilian Portuguese (issue #31): three plural categories
 * with a singular zero, `Intl` formatting, the glossary and the width of fixed
 * chrome. Key and placeholder parity live in `i18n.test.ts` with the others.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localeTag, plural, resetI18nForTests, setLocale, t } from '../src/i18n/index.ts'
import { en } from '../src/i18n/en.ts'
import { pt } from '../src/i18n/pt.ts'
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

const PORTUGUESE = flatten(pt)
const ENGLISH = new Map(flatten(en))
const keysWhere = (wrong: (value: string) => boolean) =>
  PORTUGUESE.filter(([, value]) => wrong(value)).map(([key]) => key)

beforeEach(() => setLocale('pt'))
afterEach(() => resetI18nForTests())

describe('plural in Portuguese', () => {
  const openNotes = (count: number) =>
    plural(count, {
      one: t('mobileBar.openOne'),
      many: t('mobileBar.openMany'),
      other: t('mobileBar.openOther'),
    })

  it('has the three categories the catalogue is written for', () => {
    const rules = new Intl.PluralRules(localeTag())
    expect(rules.resolvedOptions().pluralCategories.sort()).toEqual(['many', 'one', 'other'])
    expect([0, 1, 2, 1_000_000].map((count) => rules.select(count))).toEqual([
      'one', 'one', 'other', 'many',
    ])
  })

  it('renders note counts: zero is singular, an exact million takes "de"', () => {
    expect(openNotes(0)).toBe('0 nota aberta')
    expect(openNotes(1)).toBe('1 nota aberta')
    expect(openNotes(2)).toBe('2 notas abertas')
    expect(openNotes(6000)).toBe('6.000 notas abertas')
    expect(openNotes(1_000_000)).toBe('1.000.000 de notas abertas')
    expect(openNotes(1_000_001)).toBe('1.000.001 notas abertas')
  })

  it('reaches the sync status, which is a real caller', () => {
    const status = { connected: true, pendingWrites: 1 } as Parameters<typeof syncDetail>[0]
    expect(syncDetail(status)).toBe('1 alteração ainda não enviada')
    expect(syncDetail({ ...status, pendingWrites: 3 })).toBe('3 alterações ainda não enviadas')
  })
})

describe('formatting in Portuguese', () => {
  it('writes the operations a day with a dot', () => {
    expect(
      t('gate.freeQuota', {
        storage: formatBytes(100 * 1024 ** 2),
        human: FREE_TIER.humanOpsPerDay,
        agent: FREE_TIER.agentOpsPerDay,
      })
    ).toContain(`100,0${NBSP}MB de armazenamento, 6.000 ações de escrita e 700 operações`)
  })

  it('formats a count that `t` receives as a number', () => {
    expect(t('notice.importDone', { count: 1234 })).toBe('Notas importadas: 1.234.')
  })

  it('writes byte counts with a decimal comma', () => {
    expect(formatBytes(0)).toBe(`0${NBSP}B`)
    expect(formatBytes(1)).toBe(`1${NBSP}B`)
    expect(formatBytes(2048)).toBe(`2,0${NBSP}KB`)
  })

  it('writes dollar amounts as US$, keeping fractions of a cent', () => {
    expect(formatUsd(0)).toBe(`US$${NBSP}0,00`)
    expect(formatUsd(0.0031)).toBe(`US$${NBSP}0,0031`)
    expect(formatUsd(5)).toBe(`US$${NBSP}5,00`)
  })

  it('writes dates with Portuguese months', () => {
    const subscription = {
      status: 'active',
      currentPeriodEnd: '2026-12-23T12:00:00Z',
    } as unknown as Parameters<typeof formatPeriodEnd>[0]
    expect(formatPeriodEnd(subscription)).toBe('23 de dez. de 2026')
  })

  it('writes relative times and yes/no properties in Portuguese', () => {
    expect(t('agents.hoursAgo', { count: 3 })).toBe(`há 3${NBSP}h`)
    expect(t('agents.daysAgo', { count: 2 })).toBe('há 2 dias')
    expect(formatPropertyValue({ key: 'done', type: 'checkbox', value: true })).toBe('sim')
  })
})

describe('Portuguese typography and glossary', () => {
  it('uses curly quotes only', () => {
    expect(keysWhere((value) => /["'«»]/.test(value))).toEqual([])
    expect(keysWhere((value) => /[“”]/.test(value.replace(/“[^“”]*”/g, '')))).toEqual([])
  })

  it('keeps a number on the same line as its unit', () => {
    expect(keysWhere((value) => /[\d}] (B\b|KB|MB|min\b|h\b|meses)|US\$ /.test(value))).toEqual([])
    expect(pt.error.storageOver).toContain(`100${NBSP}MB`)
  })

  it('writes money and thousands the Brazilian way', () => {
    expect(keysWhere((value) => /(?<!US)\$|\d,\d{3}/.test(value))).toEqual([])
  })

  it('has no European Portuguese and no form of address other than "você"', () => {
    // `\b` is ASCII-only, so the edges are written out for accented words.
    const european =
      /(?<!\p{L})(ficheiros?|guardar|ecrã|utilizador(es)?|telemóvel|partilhar|equipa|eliminar|definições|ligação|palavra-passe|tu|teus?|tuas?|vós|está a \p{L}+r)(?!\p{L})/iu
    expect(keysWhere((value) => european.test(value))).toEqual([])
  })

  it('keeps one noun per concept', () => {
    const rejected =
      /(?<!\p{L})(vaults?|tags?|assentos?|quota|apagar|deletar|diretórios?|agents?|folders?)(?!\p{L})/iu
    // Commands (`firemd login --agent`) and `{folder}` params are not prose.
    const prose = (value: string) => value.replace(/`[^`]*`|\{\w+\}/g, '')
    expect(keysWhere((value) => rejected.test(prose(value)))).toEqual([])
  })
})

describe('no leftover English', () => {
  /**
   * Every value that is spelled the same in both languages, checked one by one:
   * glossary nouns, shared words and pure placeholders. A new entry here is a
   * decision, not a default.
   */
  const SHARED = [
    'note.canvas', 'quickSwitch.canvas', 'canvas.surfaceLabel', 'canvas.menu.canvas',
    'auth.subtitleAfter', 'settings.version',
    'sync.local', 'guest.localBadge',
    'sort.manual', 'menu.label',
    'settings.account.facts.admin', 'usage.badge.admin',
    'usage.cost.backup',
    'themeDialog.typefaceMono',
  ]

  it('shares with English only the values decided on purpose', () => {
    const identical = PORTUGUESE.filter(([key, value]) => ENGLISH.get(key) === value)
      .map(([key]) => key)
      .filter((key) => !key.startsWith('units.'))
    expect(identical.sort()).toEqual([...SHARED].sort())
  })
})

describe('fixed-size chrome', () => {
  // Characters, placeholders counted as one: what fits on one line at 320px.
  it.each([
    ['mobileBar.', 36],
    ['settings.tabs.', 24],
    ['menu.note.', 16],
    ['menu.folder.', 16],
    ['tabs.', 20],
    ['editor.', 16],
    ['usage.tabs.', 12],
  ])('keeps %s labels within %i characters', (prefix, max) => {
    // The delete confirmation is a dialog, not a menu row.
    const long = PORTUGUESE.filter(
      ([key]) => key.startsWith(prefix) && !/delete(Title|Body)$/.test(key) && key !== 'editor.openWikilinkHint'
    )
      .map(([key, value]) => [key, value.replace(/\{\w+\}/g, 'X').length] as const)
      .filter(([, length]) => length > max)
    expect(long).toEqual([])
  })
})
