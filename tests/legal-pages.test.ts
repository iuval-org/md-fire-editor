// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { TRASH_RETENTION_MS } from '../server/src/core.mjs'
import { EVENT_RETENTION_DAYS } from '../src/lib/analytics'
import { TEAM_MAX_SEATS } from '../src/lib/team'

/**
 * The public pages are static HTML, so nothing ties what they promise to what
 * the app does. These are the promises that had drifted: the pricing page sold
 * presence and unlimited collaborators on the free tier, and the legal pages
 * predated attachments and the trash.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const text = (page: string) =>
  (
    new DOMParser().parseFromString(
      readFileSync(resolve(ROOT, `public/${page}/index.html`), 'utf8'),
      'text/html'
    ).querySelector('main')?.textContent ?? ''
  ).replace(/\s+/g, ' ')

describe('pricing page: the free tier it describes is the one that ships', () => {
  const page = text('pricing')
  const free = page.slice(page.indexOf('Free $0'), page.indexOf('Monthly plan $5.00'))

  it('states the per-document people cap instead of unlimited collaborators', () => {
    expect(page).not.toContain('Unlimited collaborators')
    expect(free).toContain(`Up to ${TEAM_MAX_SEATS} people per note or folder`)
  })

  it('does not sell presence on the free tier (D1)', () => {
    expect(free).not.toContain('Real-time presence')
    expect(free).toContain('without live cursors')
  })
})

describe('privacy policy: covers what the app stores', () => {
  const page = text('privacy')

  it('names attachments, the trash and connected agents', () => {
    for (const fact of [
      'Attachments:',
      `${TRASH_RETENTION_MS / 86_400_000} days in the trash`,
      'Connected agents:',
    ]) {
      expect(page).toContain(fact)
    }
  })

  it('states the real retention of product events', () => {
    expect(page).toContain(`${EVENT_RETENTION_DAYS} days`)
    expect(page).not.toContain('Kept briefly')
  })

  it('does not claim error messages are stored in shortened form', () => {
    expect(page).not.toContain('a shortened message')
  })
})

describe('terms: only what can be bought', () => {
  const page = text('terms')

  it('does not describe a monthly plan (D20)', () => {
    expect(page).not.toMatch(/monthly plan/i)
  })

  it('does not offer automatic top-up', () => {
    expect(page).not.toMatch(/automatic top-up/i)
  })
})
