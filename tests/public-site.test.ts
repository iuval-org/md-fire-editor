// @vitest-environment jsdom
/**
 * The public pages are static HTML that share `public/site/`. Two things break
 * them without any build error: an inline script (the CSP is `script-src
 * 'self'`, so the browser drops it and the page looks fine but does nothing),
 * and a long-lived cache on a stylesheet whose name never changes.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { AGENT_OPS_PRICE_PER_100K, CREDIT_PACKS } from '../src/lib/credits'
import { FREE_TIER } from '../src/lib/quota'
import {
  CREDIT_EXPIRY_MONTHS,
  PRICE_STORAGE_GIB_MONTH,
  PRICE_WRITES_PER_100K,
} from '../src/lib/usage'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')
const PAGES = [
  'landing/index.html',
  ...['pricing', 'downloads', 'terms', 'privacy', 'refund'].map((p) => `public/${p}/index.html`),
]
const parse = (file: string) => new DOMParser().parseFromString(read(file), 'text/html')

describe.each(PAGES)('%s', (file) => {
  const doc = parse(file)

  it('takes its look from the shared stylesheet', () => {
    expect(doc.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe('/site/site.css')
    expect(doc.querySelector('style')).toBeNull()
  })

  it('has no inline script, which the CSP would block', () => {
    const inline = [...doc.querySelectorAll('script:not([src])')].filter(
      (s) => s.getAttribute('type') !== 'application/ld+json'
    )
    expect(inline).toEqual([])
  })

  it('points every local link and asset at something that exists', () => {
    const missing = [...doc.querySelectorAll('[href^="/"], [src^="/"]')]
      .map((el) => (el.getAttribute('href') ?? el.getAttribute('src'))!)
      // The installers are build artifacts; `downloads.test.ts` covers them.
      .filter((url) => !/^\/downloads\/FireMD-Sync-/.test(url) && url !== '/' && url !== '/info/')
      .filter((url) => !existsSync(resolve(ROOT, 'public', url.slice(1))))
    expect(missing).toEqual([])
    const anchors = [...doc.querySelectorAll('a[href^="#"]')].map((a) => a.getAttribute('href')!)
    expect(anchors.filter((href) => !doc.getElementById(href.slice(1)))).toEqual([])
  })

  it('loads the shared motion script', () => {
    expect(doc.querySelector('script[src="/site/site.js"]')).not.toBeNull()
  })

  it('has one h1 and a skip link to the content', () => {
    expect(doc.querySelectorAll('h1')).toHaveLength(1)
    expect(doc.querySelector('.skip')?.getAttribute('href')).toBe('#main')
  })
})

describe('hosting', () => {
  it('revalidates the unhashed stylesheet and scripts instead of pinning them for a year', () => {
    const headers = JSON.parse(read('firebase.json')).hosting.headers as Array<{
      source: string
      headers: Array<{ key: string; value: string }>
    }>
    const pinned = headers.findIndex((h) => h.source === '**/*.@(js|css|woff2|png|svg|webp|ico)')
    const site = headers.findIndex((h) => h.source === '/site/*.@(js|css)')
    // Firebase applies the last match, so the exception has to come after.
    expect(site).toBeGreaterThan(pinned)
    expect(headers[site].headers[0].value).toContain('must-revalidate')
  })
})

describe('the cost estimate on the pricing page', () => {
  const load = () => {
    const dom = new JSDOM(read('public/pricing/index.html'), { runScripts: 'outside-only' })
    dom.window.eval(read('public/site/pricing.js'))
    const doc = dom.window.document
    const set = (id: string, value: number) => {
      const input = doc.getElementById(id) as HTMLInputElement
      input.value = String(value)
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    }
    return { doc, set, total: () => doc.getElementById('estimate-total')!.textContent }
  }

  it('uses the quota and the prices the app charges with', () => {
    const { doc } = load()
    const data = (doc.getElementById('estimate') as HTMLElement).dataset
    expect(Number(data.freeWrites)).toBe(FREE_TIER.humanOpsPerDay)
    expect(Number(data.freeAgent)).toBe(FREE_TIER.agentOpsPerDay)
    expect(Number(data.freeMb)).toBe(FREE_TIER.storageBytes / 1024 ** 2)
    expect(Number(data.priceWrites)).toBe(PRICE_WRITES_PER_100K)
    expect(Number(data.priceAgent)).toBe(AGENT_OPS_PRICE_PER_100K)
    expect(Number(data.priceGb)).toBe(PRICE_STORAGE_GIB_MONTH)
    expect(Number(data.pack)).toBe(CREDIT_PACKS[0])
    expect(Number(data.expiryMonths)).toBe(CREDIT_EXPIRY_MONTHS)
  })

  it('costs nothing at the edge of the free quota', () => {
    const { set, total } = load()
    set('est-writes', 6000)
    set('est-agent', 700)
    set('est-storage', 100)
    expect(total()).toBe('$0.00')
  })

  it('charges only what is above the quota', () => {
    const { set, total } = load()
    set('est-agent', 0)
    set('est-storage', 0)
    set('est-writes', 26000) // 20,000 over, 30 days, $0.50 per 100,000
    expect(total()).toBe('$3.00')
  })
})

describe('the shared note on the explanation page', () => {
  const load = async () => {
    const dom = new JSDOM(read('landing/index.html'), { runScripts: 'outside-only' })
    dom.window.eval(read('public/site/info.js'))
    const doc = dom.window.document
    // The agent's first read finishes before its button is enabled.
    await new Promise((r) => setTimeout(r))
    return { doc, run: doc.getElementById('demo-run') as HTMLButtonElement }
  }
  const settle = () => new Promise((r) => setTimeout(r, 2500))

  it('lands the agent edit when nobody touched the note', async () => {
    const { doc, run } = await load()
    run.click()
    await settle()
    expect(doc.getElementById('demo-log')!.textContent).not.toContain('stale etag')
    expect(doc.querySelectorAll('#demo-tasks li')).toHaveLength(4)
  })

  it('adds the task without rebuilding the list, so the focus stays put', async () => {
    const { doc, run } = await load()
    const box = doc.querySelector<HTMLInputElement>('#demo-tasks input')!
    box.focus()
    run.click()
    await settle()
    expect(doc.querySelectorAll('#demo-tasks li')).toHaveLength(4)
    expect(doc.activeElement).toBe(box)
  })

  it('refuses the stale edit after a person ticks a task, then reads again', async () => {
    const { doc, run } = await load()
    const box = doc.querySelectorAll<HTMLInputElement>('#demo-tasks input')[1]
    box.click()
    run.click()
    await settle()
    const log = doc.getElementById('demo-log')!.textContent!
    expect(log).toMatch(/stale etag \(current 5-[0-9a-f]{12}\)/)
    // The person's tick survived the agent's edit.
    expect(doc.querySelectorAll<HTMLInputElement>('#demo-tasks input')[1].checked).toBe(true)
    expect(doc.querySelectorAll('#demo-tasks li')).toHaveLength(4)
  })
})
