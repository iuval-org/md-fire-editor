// The scale, as a test.
//
// `normalize` collapsed the sheet's drift once (17 radii → 3, 17 type sizes → 10,
// five durations → 3). A one-off cleanup is not a system: without a gate the next
// selector that "needs" 9px and the next 250ms fade reintroduce exactly what was
// removed, one defensible exception at a time. This file is that gate.
//
// It reads `src/index.css` as text on purpose: computed styles cannot see a
// declaration that never applies to a mounted element, and most of the sheet is
// dialogs, menus and phones.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')

/** Chrome: label, fact, control, row, section title. Document: body. Display: numbers and headlines. */
const TYPE_SCALE = ['10.5px', '11.5px', '12.5px', '13.5px', '15px', '16px', '20px', '22px', '24px', '28px']

/** controls, panels/cards/menus, pills. `50%` is an avatar, `0` a seam. */
const RADIUS_SCALE = ['4px', '7px', '999px', '50%', '0', '1px', 'inherit']

const MOTION = ['var(--motion-fast)', 'var(--motion-base)', 'var(--motion-slow)', '0s', 'none']

describe('the sheet keeps its scale', () => {
  it('sets no font size outside the ratified ladder', () => {
    const sizes = [...css.matchAll(/font-size: ([^;\n]+)/g)].map((match) => match[1].trim())
    // The editor's own scale is relative (`em`), so it follows the reader's size.
    const literal = sizes.filter((size) => /px$/.test(size))
    expect(literal.length).toBeGreaterThan(100)
    expect([...new Set(literal)].sort()).toEqual([...TYPE_SCALE].sort())
  })

  it('uses three radii, not ten', () => {
    const radii = [...css.matchAll(/border-radius: ([^;\n]+)/g)].map((match) => match[1].trim())
    const allowed = [...RADIUS_SCALE, 'var(--radius-control)', 'var(--radius-panel)']
    const shapes = radii.filter((radius) => !allowed.includes(radius))
    // Corner shorthands are the same tokens in a different order.
    const shorthand = /^(7px 7px 0 0|var\(--radius-control\) var\(--radius-control\) 0 0)$/
    expect(shapes.filter((radius) => !shorthand.test(radius))).toEqual([])
  })

  it('spaces on the 2px ladder, and nothing else', () => {
    // DESIGN §5. Padding, margin and gap had eleven values, with 10px (39 uses)
    // doing the job of 8 or 12. 6px is on the ladder because the frame row is
    // built from it (20px line + 6 + 6 = 32). 1px is the hairline step: optical
    // nudges against a 1px border, never a layout distance. A `var()` fallback
    // is the variable's own value, so it is not counted here.
    const LADDER = ['0', '1', '2', '4', '6', '8', '12', '16', '24', '32', '40']
    const found = new Set<string>()
    for (const match of css.matchAll(/^\s*(?:padding|margin|gap|row-gap|column-gap)(?:-[a-z]+)?:([^;\n]+)/gm)) {
      const value = match[1].replace(/var\([^()]*\)/g, '')
      for (const px of value.matchAll(/(?<![\w.])-?([\d.]+)px/g)) found.add(px[1])
    }
    expect(found.size).toBeGreaterThan(5)
    expect([...found].filter((value) => !LADDER.includes(value))).toEqual([])
  })

  it('measures the text column in rem, never em or ch', () => {
    // `em` resolves against the element's own size (the 29.6px note title got a
    // 1065px cap), and `ch` is the width of a `0`, which overshoots Inter by a fifth.
    expect(css).toMatch(/--measure: 36rem;/)
    expect(css).not.toMatch(/--measure: [0-9.]+(em|ch);/)
  })

  it('animates with the three motion tokens and nothing else', () => {
    const lines = css.split('\n').filter((line) => /transition:/.test(line))
    expect(lines.length).toBeGreaterThan(10)
    for (const line of lines) {
      // `transition: none` and the palette's `color-scheme 0s` stay as they are.
      if (/transition: none/.test(line)) continue
      const durations = [...line.matchAll(/(^|[\s,(])([0-9.]+m?s|cubic-bezier[^,\n]*)/g)].map((m) => m[2])
      for (const value of durations) {
        if (value.startsWith('cubic-bezier')) continue
        expect(MOTION, line.trim()).toContain(value)
      }
    }
  })

  it('keeps one easing for every transition it declares', () => {
    const bare = new Set(['ease', 'ease-in', 'ease-out', 'ease-in-out'])
    const offenders: string[] = []
    for (const line of css.split('\n').filter((l) => /transition:/.test(l))) {
      for (const token of line.replace(/transition:/, '').split(/[\s,]+/)) {
        // `linear` is the spinner; a bare easing name means the token was bypassed.
        if (bare.has(token)) offenders.push(`${token} in ${line.trim()}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('defines the motion tokens as literals, never as references to themselves', () => {
    // A find/replace once rewrote `--motion-fast: 120ms` into
    // `--motion-fast: var(--motion-fast)`, which is valid CSS, resolves to
    // nothing, and silently removed every fade in the app. The text assertions
    // above cannot see that; this one can.
    for (const token of ['--motion-fast', '--motion-base', '--motion-slow', '--ease-out']) {
      const declaration = css.match(new RegExp(`${token}: ([^;\n]+)`))
      expect(declaration, token).not.toBeNull()
      expect(declaration![1].trim(), token).not.toContain('var(')
    }
    expect(css).toMatch(/--motion-fast: 120ms;/)
    expect(css).toMatch(/--motion-base: 160ms;/)
  })

  it('switches every transition off when the reader asks for no motion', () => {
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toMatch(/transition-duration: 0\.01ms !important/)
    expect(block).toMatch(/animation-duration: 0\.01ms !important/)
  })

  it('moves only what a layout pass does not have to re-run', () => {
    // The sidebar is the one exception: the shell's flex line gives its width
    // back, so the collapse has to move a margin, not a transform.
    const layout = css
      .split('\n')
      .filter((line) => /transition:/.test(line))
      .filter((line) => /(margin|padding|width|height|top|left)/.test(line))
      .map((line) => line.trim())
    for (const line of layout) {
      const allowed = /margin-left \S+ |transition: width \S+ |visibility /
      expect(allowed.test(line), line).toBe(true)
    }
  })
})

/**
 * The spacing ladder.
 *
 * `normalize` (P4b) snapped the sheet's spacing to a ladder: 3, 5, 7, 9, 11, 13,
 * 14, 18, 20, 22, 28, 36 and 39 were every one of them within 2px of a step, so
 * they were drift rather than decisions. Two steps survive that the plan's
 * original 2/4/8/12/16/24 did not name, and deliberately:
 *
 *   6px  - 96 declarations, the half-step of the 11.5-12.5px type sizes. Forcing
 *          it to 4 or 8 moves the entire dense UI (menus, tree rows, tables) by
 *          2px for no visual gain.
 *   10px - 36 declarations, the standard row and button padding. Same argument.
 *
 * 1px is a hairline nudge, not a step. 32 and 40 are page gutters. Everything in
 * `clamp()`/`calc()` is fluid by intent and is not a ladder value.
 */
const SPACING_LADDER = [0, 1, 2, 4, 6, 8, 10, 12, 16, 24, 32, 40]

describe('the spacing ladder', () => {
  it('uses no padding, gap or margin outside the ladder', () => {
    const declaration =
      /^\s*(?:padding|padding-top|padding-right|padding-bottom|padding-left|gap|row-gap|column-gap|margin|margin-top|margin-right|margin-bottom|margin-left):\s*([^;]+);/
    const off: string[] = []
    for (const line of css.split('\n')) {
      const match = line.match(declaration)
      if (!match) continue
      // Fluid spacing is a responsive decision, not a one-off value.
      if (/clamp\(|calc\(/.test(match[1])) continue
      for (const found of match[1].matchAll(/(\d+)px/g)) {
        if (!SPACING_LADDER.includes(Number(found[1]))) off.push(line.trim())
      }
    }
    expect(off).toEqual([])
  })

  it('derives the sidebar offsets from its width instead of a number', () => {
    // The collapse moves the sidebar by exactly its own width. A literal 240 here
    // would survive a change to `--sidebar-w` and leave the pane misaligned.
    expect(css).toMatch(/margin-left: calc\(-1 \* var\(--rail-w, 44px\)\);/)
    expect(css).toMatch(/margin-left: calc\(-1 \* var\(--sidebar-w, 240px\)\);/)
  })
})

/**
 * The icon ladder (DESIGN §4, "Icons").
 *
 * Lucide icons had drifted to nine sizes (10 through 18), the same continuum of
 * optical corrections the type scale once was. One step per job, and the
 * container sets the ceiling:
 *
 *   12 - marks or dismisses something inside a dense line: tree marks, chevrons,
 *        the X inside a tab (.tab-close), and the X that clears a filter or
 *        removes a property, even in a 28px icon-btn--sm (PaneBar, NotePanels)
 *   14 - a standalone control: menu items, labelled buttons, standalone 28px
 *        icon-btn--sm buttons, and the X that closes a pane, a band, a notice or
 *        a mobile sheet and the tabs it lists (FirstVisitBand, Sidebar, MobileBar)
 *   16 - a tool: 32px icon buttons (or 30px header ones), the editor toolbar, a
 *        dialog row's leading tile and its trailing chevron
 *   18 - a 44px phone-chrome navigation control: the phone bar's floating buttons
 *        and the mobile settings back button (.settings-back); other touch
 *        targets keep their tier when they grow to 44px
 */
describe('icons keep their ladder', () => {
  const ICON_SIZES = ['12', '14', '16', '18']

  it('sizes every lucide icon on one of four steps', () => {
    const offenders: string[] = []
    let count = 0
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (/\.tsx$/.test(entry.name)) {
          const source = readFileSync(path, 'utf8')
          const icons = new Set<string>()
          for (const imp of source.matchAll(/import\s*(?!type\b)\{([^}]+)\}\s*from\s*['"]lucide-react['"]/g)) {
            for (const spec of imp[1].split(',')) {
              const trimmed = spec.trim()
              if (!trimmed || /^type\s+/.test(trimmed)) continue
              const parts = trimmed.split(/\s+as\s+/)
              icons.add(parts[parts.length - 1].trim())
            }
          }
          if (icons.size === 0) continue
          const names = [...icons].sort((a, b) => b.length - a.length).join('|')
          const startRe = new RegExp(`<(${names})(?=[\\s/>])`, 'g')
          for (const match of source.matchAll(startRe)) {
            const tag = match[1]
            let i = match.index! + match[0].length
            let depth = 0
            let quote: string | null = null
            while (i < source.length) {
              const ch = source[i]
              if (quote) {
                if (ch === '\\') {
                  i += 2
                  continue
                }
                if (ch === quote) quote = null
              } else if (ch === '"' || ch === "'") {
                quote = ch
              } else if (ch === '{') {
                depth++
              } else if (ch === '}') {
                depth = Math.max(0, depth - 1)
              } else if (ch === '>' && depth === 0) {
                break
              }
              i++
            }
            const attrs = source.slice(match.index! + match[0].length, i)
            count++
            const sizeMatch = attrs.match(/\bsize=\{([^}]+)\}/)
            if (!sizeMatch) {
              offenders.push(`${path}: <${tag} /> has no size`)
            } else if (!ICON_SIZES.includes(sizeMatch[1].trim())) {
              offenders.push(`${path}: <${tag} size={${sizeMatch[1]}}>`)
            }
          }
        }
      }
    }
    walk(fileURLToPath(new URL('../src', import.meta.url)))
    expect(count).toBeGreaterThan(150)
    expect(offenders).toEqual([])
  })
})
