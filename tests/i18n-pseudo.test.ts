import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CATALOGUES as AGENT_CATALOGUES } from '../agent/i18n.mjs'
import { en as WEB_EN } from '../src/i18n/en.ts'

/**
 * Pseudo-localization & length budget test (issue #28).
 *
 * German and Spanish UI labels regularly expand ~35-40% over English. This test
 * pseudo-localizes every catalogue entry (preserving `{placeholders}`) with a
 * +40% expansion and checks fixed-size chrome budgets so a label cannot silently
 * overflow icon buttons, the mobile bar, tabs, menus, or tray items.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP_EN = JSON.parse(
  readFileSync(resolve(ROOT, 'desktop/locales/en.json'), 'utf8')
) as Record<string, string>

/** Flatten nested catalogue objects into dot-path key/value pairs. */
function flatten(node: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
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

const ACCENT_MAP: Record<string, string> = {
  a: 'à',
  e: 'è',
  i: 'ì',
  o: 'ò',
  u: 'ù',
  n: 'ñ',
  c: 'ç',
  A: 'À',
  E: 'È',
  I: 'Ì',
  O: 'Ò',
  U: 'Ù',
  N: 'Ñ',
  C: 'Ç',
}

/**
 * Expands prose by ~40% (rounded up) while leaving `{placeholder}` tokens
 * intact, wrapped in `[!! ... !!]` markers so truncation is immediately obvious.
 */
export function pseudoLocalize(text: string, expansion = 1.4): string {
  const placeholders: string[] = []
  const tokenized = text.replace(/\{\w+\}/g, (match) => {
    placeholders.push(match)
    return `\u0000${placeholders.length - 1}\u0000`
  })
  const accented = tokenized.replace(/[aeiouncAEIOUNC]/g, (ch) => ACCENT_MAP[ch] ?? ch)
  const extraCount = Math.max(0, Math.ceil(text.replace(/\{\w+\}/g, '').length * (expansion - 1)))
  const pad = extraCount > 0 ? 'x'.repeat(extraCount) : ''
  const restored = accented.replace(/\u0000(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)])
  return `[!! ${restored}${pad} !!]`
}

/**
 * Effective visible length of a pseudo-localized string (excluding the `[!! `
 * / ` !!]` sentinel markers), used for fixed-width chrome budgets.
 */
export function expandedLength(text: string, expansion = 1.4): number {
  const raw = text.replace(/\{\w+\}/g, 'X')
  return Math.ceil(raw.length * expansion)
}

/**
 * Fixed-size chrome budgets: max characters after +40% expansion.
 * - Mobile bar labels: compact single-line chips on 320px viewports.
 * - Tray menu items: OS menu width stays scannable.
 * - Menu items: `docs/i18n-migration.md` forbids prose inside menus.
 */
const CHROME_BUDGETS: Array<{ surface: string; prefix: string; maxExpanded: number }> = [
  { surface: 'web mobileBar', prefix: 'mobileBar.', maxExpanded: 36 },
  { surface: 'web settings tabs', prefix: 'settings.tabs.', maxExpanded: 28 },
  { surface: 'desktop tray menu', prefix: 'tray.sync', maxExpanded: 24 },
  { surface: 'desktop tray menu', prefix: 'tray.open', maxExpanded: 24 },
  { surface: 'desktop tray menu', prefix: 'tray.quit', maxExpanded: 16 },
]

function checkBudgets(
  catalogue: Record<string, string>,
  budgets: typeof CHROME_BUDGETS
): string[] {
  const violations: string[] = []
  for (const { surface, prefix, maxExpanded } of budgets) {
    for (const [key, value] of Object.entries(catalogue)) {
      if (!key.startsWith(prefix)) continue
      const len = expandedLength(value)
      if (len > maxExpanded) {
        violations.push(`${surface} ${key}: expanded ${len} > ${maxExpanded} ("${value}")`)
      }
    }
  }
  return violations
}

describe('pseudo-localization helper', () => {
  it('preserves placeholders and expands length by ~40%', () => {
    const input = 'Close {title}'
    const output = pseudoLocalize(input)
    expect(output).toContain('{title}')
    expect(output.startsWith('[!! ')).toBe(true)
    expect(output.endsWith(' !!]')).toBe(true)
    expect(expandedLength('Note')).toBe(6)
    expect(expandedLength('New note')).toBe(12)
  })

  it('fails on a deliberately over-long label', () => {
    const sample = { 'settings.tabs.language': 'Language settings and regional formatting options' }
    const violations = checkBudgets(sample, [
      { surface: 'web settings tabs', prefix: 'settings.tabs.', maxExpanded: 28 },
    ])
    expect(violations.length).toBe(1)
  })
})

describe('fixed-size chrome length budgets (+40% expansion)', () => {
  const webFlat = flatten(WEB_EN)
  const agentFlat = AGENT_CATALOGUES.en

  it('keeps web chrome labels within expanded width budgets', () => {
    expect(
      checkBudgets(
        webFlat,
        CHROME_BUDGETS.filter((b) => b.surface.startsWith('web '))
      )
    ).toEqual([])
  })

  it('keeps desktop tray menu labels within expanded width budgets', () => {
    expect(
      checkBudgets(
        DESKTOP_EN,
        CHROME_BUDGETS.filter((b) => b.surface.startsWith('desktop '))
      )
    ).toEqual([])
  })

  it('keeps every MCP tool description concise (single line, <= 140 chars expanded)', () => {
    const toolEntries = Object.entries(agentFlat).filter(([key]) => key.startsWith('mcp.tools.'))
    expect(toolEntries.length).toBe(12)
    for (const [key, value] of toolEntries) {
      expect(value, key).not.toContain('\n')
      expect(expandedLength(value), key).toBeLessThanOrEqual(140)
    }
  })

  it('can pseudo-localize every key across web, agent, and desktop without losing placeholders', () => {
    for (const [name, flat] of [
      ['web', webFlat],
      ['agent', agentFlat],
      ['desktop', DESKTOP_EN],
    ] as const) {
      for (const [key, value] of Object.entries(flat)) {
        const pseudo = pseudoLocalize(value)
        const expected = [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[0])
        for (const token of expected) {
          expect(pseudo, `${name}:${key}`).toContain(token)
        }
      }
    }
  })
})
