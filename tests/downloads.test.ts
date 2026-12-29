/**
 * The download page and the build step behind it.
 *
 * The installers are build artifacts (Tauri, macOS/Windows) and never live in
 * git, so the page has to work from a manifest and say "no build" when there is
 * nothing to publish. These tests cover the naming, the manifest and the links
 * the rest of the site relies on, not the binaries themselves.
 */
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  INSTALLER_KINDS,
  collectInstallers,
  installerName,
  latestName,
} from '../scripts/downloads.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const page = readFileSync(resolve(ROOT, 'public/downloads/index.html'), 'utf8')
const postbuild = readFileSync(resolve(ROOT, 'scripts/postbuild.mjs'), 'utf8')
const landing = readFileSync(resolve(ROOT, 'landing/index.html'), 'utf8')
const pricing = readFileSync(resolve(ROOT, 'public/pricing/index.html'), 'utf8')
const sitemap = readFileSync(resolve(ROOT, 'public/sitemap.xml'), 'utf8')

function bundle(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'firemd-bundle-'))
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

describe('installer naming', () => {
  it('puts the version and architecture in the versioned file and keeps a stable alias', () => {
    const dmg = INSTALLER_KINDS.find((kind) => kind.dir === 'dmg')!
    expect(installerName('0.1.0', 'aarch64', dmg)).toBe('FireMD-Sync-0.1.0-aarch64.dmg')
    expect(latestName('aarch64', dmg)).toBe('FireMD-Sync-latest-aarch64.dmg')
  })
})

describe('collectInstallers', () => {
  it('describes the bundles that exist, with size and sha256', () => {
    const root = bundle({ 'dmg/FireMD Sync_0.1.0_aarch64.dmg': 'dmg-bytes' })
    const entries = collectInstallers({ version: '0.1.0', bundleRoots: [root] })

    expect(entries).toHaveLength(1)
    const [entry] = entries
    expect(entry.platform).toBe('macOS')
    expect(entry.arch).toBe('Apple Silicon')
    expect(entry.file).toBe('FireMD-Sync-0.1.0-aarch64.dmg')
    expect(entry.latest).toBe('FireMD-Sync-latest-aarch64.dmg')
    expect(entry.size).toBe(9)
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('reads the mac architecture from the bundle name and defaults Windows to x64', () => {
    const root = bundle({
      'dmg/FireMD Sync_0.1.0_x64.dmg': 'intel',
      'nsis/FireMD Sync_0.1.0_x64-setup.exe': 'setup',
      'msi/FireMD Sync_0.1.0_x64_en-US.msi': 'msi',
    })
    const entries = collectInstallers({ version: '0.1.0', bundleRoots: [root] })

    expect(entries.map((entry) => `${entry.platform}/${entry.arch}`)).toEqual([
      'macOS/Intel',
      'Windows/x64',
      'Windows/x64',
    ])
    expect(entries[0].file).toBe('FireMD-Sync-0.1.0-x64.dmg')
    expect(entries[2].file).toBe('FireMD-Sync-0.1.0-x64.msi')
  })

  it('scans the host build and every `--target` build, without duplicates', () => {
    const host = bundle({ 'dmg/FireMD Sync_0.1.0_aarch64.dmg': 'arm' })
    const intel = bundle({
      'dmg/FireMD Sync_0.1.0_x64.dmg': 'intel',
      'dmg/FireMD Sync_0.1.0_aarch64.dmg': 'arm-again',
    })
    const entries = collectInstallers({ version: '0.1.0', bundleRoots: [host, intel] })

    expect(entries.map((entry) => entry.arch)).toEqual(['Apple Silicon', 'Intel'])
    expect(entries.map((entry) => entry.latest)).toEqual([
      'FireMD-Sync-latest-aarch64.dmg',
      'FireMD-Sync-latest-x64.dmg',
    ])
  })

  it('keeps the newest copy when a stale host build and a fresh target build compete', () => {
    const host = bundle({ 'dmg/FireMD Sync_0.1.0_aarch64.dmg': 'old-arm' })
    const fresh = bundle({ 'dmg/FireMD Sync_0.1.0_aarch64.dmg': 'new-arm' })
    // Make the host file older than the per-target one.
    const old = Date.now() - 60_000
    utimesSync(join(host, 'dmg/FireMD Sync_0.1.0_aarch64.dmg'), new Date(old), new Date(old))

    const entries = collectInstallers({ version: '0.1.0', bundleRoots: [host, fresh] })
    expect(entries).toHaveLength(1)
    expect(entries[0].path.startsWith(fresh)).toBe(true)
  })

  it('returns nothing when the desktop app was not built', () => {
    const root = bundle({ 'README.txt': 'no bundles here' })
    expect(collectInstallers({ version: '0.1.0', bundleRoots: [root] })).toEqual([])
  })
})

describe('the build publishes the installers', () => {
  it('runs the download publisher from postbuild', () => {
    expect(postbuild).toContain("publishDownloads")
    expect(postbuild).toContain("./downloads.mjs")
  })
})

describe('the download page', () => {
  it('is a real page with its own canonical, and it is in the sitemap', () => {
    expect(page).toContain('<html lang="en">')
    expect(page).toContain('<link rel="canonical" href="https://firemd.app/downloads/" />')
    expect(sitemap).toContain('<loc>https://firemd.app/downloads/</loc>')
  })

  it('offers the desktop app without requiring the agent path', () => {
    expect(page).toContain('Download FireMD Sync')
    // The manifest is fetched by a file: the CSP drops inline scripts.
    expect(page).toContain('src="/site/downloads.js"')
    expect(readFileSync(resolve(ROOT, 'public/site/downloads.js'), 'utf8')).toContain(
      '/downloads/downloads.json'
    )
    expect(page).toContain('FireMD-Sync-latest-aarch64.dmg')
    expect(page).toContain('FireMD-Sync-latest-x64.dmg')
    expect(page).toContain('FireMD-Sync-latest-x64-setup.exe')
    // The agent guide is offered as a separate choice, not a prerequisite.
    expect(page).toMatch(/Working with an AI agent\?/)
    expect(page).toContain('href="/agent.md"')
    expect(page).not.toMatch(/firemd login/)
  })

  it('explains the phone install, which needs no download', () => {
    expect(page).toContain('Add to Home Screen')
    expect(page).toContain('Install app')
  })

  it('is linked from the explanation page, the pricing footer and the agent guide', () => {
    expect(landing).toContain('href="/downloads/"')
    expect(pricing).toContain('href="/downloads/"')
    // `agent.md` is the other door: it points a user who does not want an agent
    // at the desktop app instead of leaving them without an option.
    const agentDoc = readFileSync(resolve(ROOT, 'public/agent.md'), 'utf8')
    const llms = readFileSync(resolve(ROOT, 'public/llms.txt'), 'utf8')
    expect(agentDoc).toContain('https://firemd.app/downloads/')
    expect(llms).toContain('https://firemd.app/downloads/')
  })

  it('uses no em dashes', () => {
    expect(page.includes('\u2014')).toBe(false)
  })
})
