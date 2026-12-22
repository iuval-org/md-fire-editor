// Structured data, as a test.
//
// JSON-LD is invisible. Nothing renders it, so nothing fails when it drifts from
// the code that charges money: a price change would leave the search engine
// advertising the old one, and no page would look wrong. These assertions pin
// every shipped block to `src/lib/credits.ts` and to the desktop version the
// installers are built from.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CREDIT_PACKS } from '../src/lib/credits'
import { SUBSCRIPTION_PRICE_USD } from '../src/lib/subscription'
import { MAX_TOP_UP_USD, MIN_TOP_UP_USD } from '../src/lib/usage'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Every page that publishes a block, and whether it describes the app or the
 * desktop helper. The legal pages carry none: they are not a product listing. */
const APP_PAGES = ['index.html', 'landing/index.html', 'public/pricing/index.html']
const SYNC_PAGE = 'public/downloads/index.html'
const ALL_PAGES = [...APP_PAGES, SYNC_PAGE]

type Block = {
  '@context': string
  '@type': string
  name: string
  url: string
  offers?: Array<Record<string, unknown>>
  softwareVersion?: string
  aggregateRating?: unknown
}

function blocksOf(file: string): Block[] {
  const html = readFileSync(resolve(ROOT, file), 'utf8')
  const raw = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  return raw.map((match) => JSON.parse(match[1]) as Block)
}

describe('the structured data search engines read', () => {
  it('every product page ships exactly one parseable block', () => {
    for (const file of ALL_PAGES) {
      const blocks = blocksOf(file)
      expect(blocks.length, file).toBe(1)
    }
  })

  it('uses the schema.org context and a real type, on our own canonical host', () => {
    for (const file of ALL_PAGES) {
      const [block] = blocksOf(file)
      expect(block['@context'], file).toBe('https://schema.org')
      expect(block['@type'], file).toBe('SoftwareApplication')
      expect(block.name.length, file).toBeGreaterThan(0)
      expect(block.url, file).toMatch(/^https:\/\/firemd\.app\//)
    }
  })

  it('quotes the prepaid range the code actually enforces', () => {
    // A pricing change in credits.ts/usage.ts has to reach the markup, or the
    // search result keeps advertising the old price.
    for (const file of APP_PAGES) {
      const [block] = blocksOf(file)
      const offers = block.offers ?? []
      const free = offers.find((offer) => offer['@type'] === 'Offer')
      const prepaid = offers.find((offer) => offer['@type'] === 'AggregateOffer')
      expect(free, file).toBeDefined()
      expect(free?.price, file).toBe('0')
      expect(free?.priceCurrency, file).toBe('USD')
      expect(prepaid, file).toBeDefined()
      expect(prepaid?.lowPrice, file).toBe(String(MIN_TOP_UP_USD))
      expect(prepaid?.highPrice, file).toBe(String(MAX_TOP_UP_USD))
      expect(prepaid?.offerCount, file).toBe(CREDIT_PACKS.length)
      expect(prepaid?.priceCurrency, file).toBe('USD')
      // El plan mensual (D15) también es una oferta del producto: si cambia el
      // precio en `subscription.ts`, el resultado de búsqueda no puede mentir.
      const plan = offers.find((offer) => offer.name === 'Monthly plan')
      expect(plan, file).toBeDefined()
      expect(plan?.price, file).toBe(SUBSCRIPTION_PRICE_USD.toFixed(2))
      expect(plan?.priceCurrency, file).toBe('USD')
      expect(plan?.priceSpecification?.billingDuration, file).toBe('P1M')
    }
  })

  it('quotes the desktop version the installers are built from', () => {
    const tauri = JSON.parse(readFileSync(resolve(ROOT, 'desktop/tauri.conf.json'), 'utf8')) as {
      version: string
    }
    const [block] = blocksOf(SYNC_PAGE)
    expect(block.softwareVersion).toBe(tauri.version)
  })

  it('invents no reviews or ratings', () => {
    // Fabricated `aggregateRating` is a rich-results violation, and this product
    // has no ratings to report.
    for (const file of ALL_PAGES) {
      const [block] = blocksOf(file)
      expect(block.aggregateRating, file).toBeUndefined()
      expect(readFileSync(resolve(ROOT, file), 'utf8'), file).not.toContain('aggregateRating')
    }
  })

  it('stays in the same plain voice as the rest of the public surfaces', () => {
    // The site rule is no em dashes; JSON-LD is copy too, and it is the copy a
    // search engine quotes back at the reader.
    for (const file of ALL_PAGES) {
      const html = readFileSync(resolve(ROOT, file), 'utf8')
      const jsonLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map((match) => match[1])
        .join('\n')
      expect(jsonLd, file).not.toContain('—')
    }
  })
})
