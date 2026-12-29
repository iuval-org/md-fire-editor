// @vitest-environment jsdom
/**
 * The download page builds its buttons from `/downloads/downloads.json`, which
 * the build writes only when a desktop bundle exists. These tests execute the
 * page's script against a fake manifest, so a typo in an id or a class name
 * fails here instead of shipping a page that silently shows nothing.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HTML = readFileSync(resolve(ROOT, 'public/downloads/index.html'), 'utf8')
const SCRIPT = readFileSync(resolve(ROOT, 'public/site/downloads.js'), 'utf8')

const sha = 'a'.repeat(64)
const manifest = {
  version: '0.1.0',
  files: [
    {
      platform: 'macOS',
      arch: 'Apple Silicon',
      label: 'DMG',
      file: 'FireMD-Sync-0.1.0-aarch64.dmg',
      latest: 'FireMD-Sync-latest-aarch64.dmg',
      size: 2 * 1024 * 1024,
      sha256: sha,
    },
    {
      platform: 'Windows',
      arch: 'x64',
      label: 'installer',
      file: 'FireMD-Sync-0.1.0-x64.exe',
      latest: 'FireMD-Sync-latest-x64.exe',
      size: 4 * 1024 * 1024,
      sha256: sha,
    },
  ],
}

function load(fetchImpl: (url: string) => Promise<unknown>) {
  const dom = new JSDOM(HTML, {
    runScripts: 'outside-only',
    url: 'https://firemd.app/downloads/',
    beforeParse(window) {
      // jsdom has no fetch; the page only needs the JSON response.
      window.fetch = fetchImpl as typeof window.fetch
    },
  })
  dom.window.eval(SCRIPT)
  return dom
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('download page rendering', () => {
  it('renders one card per published installer, with a stable download link', async () => {
    const dom = load(async () => ({ ok: true, json: async () => manifest }))
    await tick()

    const cards = [...dom.window.document.querySelectorAll('#installers .card')]
    expect(cards).toHaveLength(2)

    const mac = cards[0]
    expect(mac.textContent).toContain('macOS · Apple Silicon')
    expect(mac.textContent).toContain('Version 0.1.0')
    expect(mac.textContent).toContain('2.0 MB')
    const link = mac.querySelector('a.button')
    expect(link?.getAttribute('href')).toBe('/downloads/FireMD-Sync-latest-aarch64.dmg')
    expect(link?.getAttribute('download')).toBe('FireMD-Sync-0.1.0-aarch64.dmg')
    expect(link?.textContent).toContain('Download DMG')

    expect(cards[1].textContent).toContain('Windows · x64')
  })

  it('says there is no build when the manifest is missing, instead of showing an empty grid', async () => {
    const dom = load(async () => ({ ok: false, status: 404 }))
    await tick()

    expect(dom.window.document.getElementById('no-build')?.hasAttribute('hidden')).toBe(false)
    expect(dom.window.document.querySelectorAll('#installers .card')).toHaveLength(0)
  })
})
