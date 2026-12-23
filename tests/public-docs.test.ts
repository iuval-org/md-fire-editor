import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CREDIT_PACKS, REFUND_WINDOW_DAYS } from '../src/lib/credits'
import { CREDIT_EXPIRY_MONTHS, MAX_TOP_UP_USD } from '../src/lib/usage'

/**
 * The two files an AI agent reads before touching anything: `/llms.txt` (the index) and
 * `/agent.md` (the CLI contract). They were Spanish and told the reader to clone a
 * repository that is private, which is worse than saying nothing.
 *
 * These assertions keep them English, keep the repo URL out, and keep the numbers in line
 * with the code that charges.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const llms = readFileSync(resolve(ROOT, 'public/llms.txt'), 'utf8')
const agent = readFileSync(resolve(ROOT, 'public/agent.md'), 'utf8')
const mcp = readFileSync(resolve(ROOT, 'agent/mcp.mjs'), 'utf8')
const cli = readFileSync(resolve(ROOT, 'agent/cli.mjs'), 'utf8')

/** The tools the MCP server actually advertises, read from its source. The
 * server cannot be imported here: it opens a store at module load. */
const MCP_TOOLS = [...mcp.matchAll(/^ {4}name: '([a-z_]+)'/gm)].map((match) => match[1])
/** Every `case '<command>'` in the CLI, top level and nested under `vault`. */
const CLI_COMMANDS = [...cli.matchAll(/^\s+case '([a-z]+)':/gm)].map((match) => match[1])

interface ArdEntry {
  identifier: string
  displayName: string
  type: string
  url: string
  capabilities: string[]
  description: string
  representativeQueries: string[]
}

const ard = JSON.parse(
  readFileSync(resolve(ROOT, 'public/.well-known/ard.json'), 'utf8')
) as { entries: ArdEntry[] }
const hosting = JSON.parse(readFileSync(resolve(ROOT, 'firebase.json'), 'utf8')) as {
  hosting: { ignore: string[] }
}

/** Words that only show up if a Spanish sentence came back. */
const SPANISH = [
  'Para agentes',
  'Empezá',
  'Instalar',
  'cuota gratuita',
  'saldo prepago',
  'vencimiento',
  'Reglas de oro',
  'Comandos',
  'Códigos de salida',
  'contraseña',
]

describe('public docs: no dead ends', () => {
  it('neither file sends the reader to the private repository', () => {
    for (const [name, body] of [
      ['llms.txt', llms],
      ['agent.md', agent],
    ] as const) {
      expect(body, name).not.toContain('github.com')
      expect(body, name).not.toContain('git clone')
    }
  })

  it('gives an agent a one-command install with no human in the middle', () => {
    // The whole point of the guide: an agent that has only sh, curl and node
    // must be able to get the CLI without asking the user for files.
    const install = 'curl -fsSL https://firemd.app/cli/install.sh | sh'
    expect(agent).toContain(install)
    expect(llms).toContain(install)
    expect(agent).not.toContain('ask the user for the path')
    expect(agent).not.toMatch(/not published to a public registry yet/)
    expect(llms).not.toMatch(/not on a public registry yet/)
  })

  it('is written in English', () => {
    for (const [name, body] of [
      ['llms.txt', llms],
      ['agent.md', agent],
    ] as const) {
      const found = SPANISH.filter((word) => body.includes(word))
      expect(found, name).toEqual([])
    }
  })
})

describe('llms.txt', () => {
  it('follows the llms.txt shape: a title and a blockquote summary', () => {
    expect(llms.startsWith('# FireMD\n')).toBe(true)
    expect(llms).toMatch(/\n> FireMD is a collaborative Markdown notes app/)
  })

  it('points at the guide and the pricing page', () => {
    expect(llms).toContain('https://firemd.app/agent.md')
    expect(llms).toContain('https://firemd.app/pricing')
  })

  it('lists the twelve MCP tools by name', () => {
    expect(MCP_TOOLS).toEqual([
      'notes_list',
      'notes_read',
      'notes_patch',
      'notes_append',
      'notes_search',
      'notes_create',
      'notes_delete',
      'notes_rename',
      'notes_move',
      'tags_list',
      'folders_list',
      'folders_create',
    ])
    expect(llms).toContain('twelve text tools')
    for (const tool of MCP_TOOLS) expect(llms, tool).toContain(tool)
  })

  it('quotes the packs and the expiry the app enforces', () => {
    expect(llms).toContain(`packs of USD ${CREDIT_PACKS.slice(0, -1).join(', ')} and ${CREDIT_PACKS.at(-1)}`)
    expect(llms).toContain(`up to USD ${MAX_TOP_UP_USD}`)
    expect(llms).toContain(`${CREDIT_EXPIRY_MONTHS} months`)
    expect(llms).toContain('Polar')
  })
})

describe('agent.md', () => {
  it('documents every command the CLI implements, including the etag flow', () => {
    // A command that exists but is undocumented is a dead end for the agent; a
    // command that is documented but missing is worse. Both are caught here.
    expect(CLI_COMMANDS).toEqual(
      expect.arrayContaining(['login', 'whoami', 'agents', 'name', 'logout', 'ls', 'folders', 'cat'])
    )
    for (const command of CLI_COMMANDS) expect(agent, command).toContain(`firemd ${command}`)
    expect(agent).toContain('--etag')
  })

  it('documents every MCP tool the server exposes, with the right count', () => {
    expect(agent).toContain('twelve text tools')
    for (const tool of MCP_TOOLS) expect(agent, tool).toContain(`\`${tool}\``)
  })

  it('keeps the exit-code contract intact', () => {
    for (const code of ['E_ETAG', 'E_NOT_FOUND', 'E_AMBIGUOUS', 'E_QUOTA', 'E_USAGE', 'E_CANVAS']) {
      expect(agent).toContain(code)
    }
    expect(agent).toMatch(/\| 64 \|/)
    expect(agent).toMatch(/\| 75 \|/)
    // The quota wall has its own exit code: a missing note and a paywall must
    // never look the same to an agent that only reads `$?`.
    expect(agent).toMatch(/\| 5 \| `E_QUOTA`/)
    expect(cli).toContain('E_QUOTA: 5')
    expect(cli).toContain('E_NOT_FOUND: 3')
  })

  it('names the conflict copy the vault writes, and how it prunes', () => {
    expect(agent).toContain('.conflicto-YYYYMMDDhhmm.md')
    expect(agent).toMatch(/--prune/)
  })

  it('gives an agent with no browser a way to sign in, and forbids asking for a password', () => {
    // The handoff prompt only tells the agent to follow this page, so the
    // browserless path and the boundary of what it may ask for live here.
    expect(agent).toContain('firemd login --agent')
    expect(agent).toContain('~/.config/firemd/credentials.json')
    expect(agent).toMatch(/`FIREMD_ID_TOKEN` is for tests/)
    expect(agent).toMatch(/Never ask the user for their Google password/)
  })

  it('says how the CLI finds the public Firebase key', () => {
    // `firemd login` is the first documented step: it must not require an
    // export the reader was never told about.
    expect(agent).toContain('FIREMD_API_KEY')
    expect(agent).toContain('.env')
  })

  it('warns that permissions are the user’s, not something to work around', () => {
    expect(agent).toContain('PERMISSION_DENIED')
    expect(agent).toMatch(/Do not try to work around it/)
  })
})

describe('public surfaces stay plain', () => {
  it('uses no em dashes, in the copy or in the titles', () => {
    const files = [
      'index.html',
      'public/pricing/index.html',
      'public/privacy/index.html',
      'public/terms/index.html',
      'public/refund/index.html',
      'landing/index.html',
      'public/llms.txt',
      'public/agent.md',
      'public/downloads/index.html',
    ]
    for (const file of files) {
      const body = readFileSync(resolve(ROOT, file), 'utf8')
      // The character itself, not the intent: a stray U+2014 is the tell.
      expect(body.includes('\u2014'), file).toBe(false)
    }
  })
})

describe('privacy policy', () => {
  const privacy = readFileSync(resolve(ROOT, 'public/privacy/index.html'), 'utf8')
  const sitemap = readFileSync(resolve(ROOT, 'public/sitemap.xml'), 'utf8')

  it('is served as a real page, in English, with its own canonical', () => {
    expect(privacy).toContain('<html lang="en">')
    expect(privacy).toContain('<link rel="canonical" href="https://firemd.app/privacy/" />')
    expect(privacy).toContain('<link rel="alternate" hreflang="en"')
    expect(sitemap).toContain('<loc>https://firemd.app/privacy/</loc>')
  })

  it('names the processors the app actually uses', () => {
    for (const party of ['Google Cloud', 'Firebase', 'Polar']) {
      expect(privacy).toContain(party)
    }
  })

  it('answers the questions a policy has to answer', () => {
    for (const section of ['What is stored', 'Why it is stored', 'How long it is kept', 'What you can do']) {
      expect(privacy).toContain(section)
    }
    // Export and delete are real features, not promises: both must be described.
    expect(privacy).toMatch(/exports every note as Markdown/)
    expect(privacy).toMatch(/deleting a note removes it and its content/)
    // A contact route that actually exists: the domain has no mailbox yet.
    expect(privacy).toMatch(/mailto:iuvalgoldansky@gmail\.com/)
  })

  it('does not promise an inbox the domain cannot receive', () => {
    // `firemd.app` has no MX records, so privacy@firemd.app would bounce.
    expect(privacy).not.toContain('privacy@firemd.app')
  })

  it('is reachable from the pricing page footer', () => {
    const pricing = readFileSync(resolve(ROOT, 'public/pricing/index.html'), 'utf8')
    expect(pricing).toContain('href="/privacy/"')
  })
})

describe('terms of service and refund policy', () => {
  const terms = readFileSync(resolve(ROOT, 'public/terms/index.html'), 'utf8')
  const refund = readFileSync(resolve(ROOT, 'public/refund/index.html'), 'utf8')
  const sitemap = readFileSync(resolve(ROOT, 'public/sitemap.xml'), 'utf8')
  const pricing = readFileSync(resolve(ROOT, 'public/pricing/index.html'), 'utf8')

  it('both are real pages, in English, canonical and in the sitemap', () => {
    for (const [name, body, url] of [
      ['terms', terms, 'https://firemd.app/terms/'],
      ['refund', refund, 'https://firemd.app/refund/'],
    ] as const) {
      expect(body, name).toContain('<html lang="en">')
      expect(body, name).toContain(`<link rel="canonical" href="${url}" />`)
      expect(sitemap, name).toContain(`<loc>${url}</loc>`)
    }
  })

  it('the terms cover what a prepaid service has to cover', () => {
    for (const topic of [
      'Acceptable use',
      'Your content',
      'Prepaid credit',
      'Payments and taxes',
      'Liability',
      'Governing law',
    ]) {
      expect(terms).toContain(topic)
    }
    expect(terms).toContain('Polar')
    expect(terms).toContain('merchant of record')
    // Credit never becomes money, and it expires: both statements must exist.
    expect(terms).toMatch(/cannot be transferred, gifted, resold or exchanged for\s+cash/)
    expect(terms).toContain(`${CREDIT_EXPIRY_MONTHS} months`)
  })

  it('the refund page states the window the code uses, and how to claim it', () => {
    expect(refund).toContain(`within ${REFUND_WINDOW_DAYS} days`)
    expect(refund).toMatch(new RegExp(`${REFUND_WINDOW_DAYS} day window`))
    expect(refund).toMatch(/mailto:iuvalgoldansky@gmail\.com/)
    expect(refund).toMatch(/Duplicate or unauthorised charge/)
    // Statutory rights must survive the policy, in both documents.
    expect(refund).toMatch(/statutory rights/i)
    expect(terms).toMatch(/mandatory consumer law/)
  })

  it('the pricing page links both, next to privacy', () => {
    for (const href of ['/terms/', '/privacy/', '/refund/']) {
      expect(pricing).toContain(`href="${href}"`)
    }
  })

  it('no page invents a mailbox the domain cannot receive', () => {
    for (const body of [terms, refund]) {
      expect(body).not.toContain('@firemd.app')
    }
  })
})

/**
 * The manifest Lighthouse fetches at `/.well-known/ard.json` to score agentic
 * browsing.
 *
 * It is easy to lose silently, which is why it is tested here rather than trusted:
 * the hosting config carried a catch-all dotfile glob, so the whole `.well-known/`
 * directory was dropped from the upload. Nothing failed. The path simply fell through to the
 * SPA shell, and the audit read `<!doctype` where JSON belonged, scoring the
 * manifest invalid while the file sat in the repository looking correct.
 */
describe('the ARD manifest agents discover us through', () => {
  it('keeps the hosting config from dropping it again', () => {
    // `**/.*` matches `.well-known/ard.json` and silently excludes it.
    expect(hosting.hosting.ignore).not.toContain('**/.*')
    for (const glob of hosting.hosting.ignore) {
      expect(glob, 'ignore patterns match dotfiles').not.toMatch(/^\*\*\/\.\*$/)
    }
  })

  it('has entries the spec will accept', () => {
    expect(ard.entries.length).toBeGreaterThan(0)
    for (const entry of ard.entries) {
      // urn:air:<domain>:<namespace>:<agent-name>
      expect(entry.identifier, 'identifier').toMatch(
        /^urn:air:[a-z0-9.-]+:[a-z0-9-]+:[a-z0-9-]+$/
      )
      expect(entry.displayName.length, 'displayName').toBeGreaterThan(0)
      expect(entry.type.length, 'type').toBeGreaterThan(0)
      expect(entry.description.length, 'description').toBeGreaterThan(0)
      // The spec asks for 2-5 queries, phrased in the searcher's own words.
      expect(entry.representativeQueries.length).toBeGreaterThanOrEqual(2)
      expect(entry.representativeQueries.length).toBeLessThanOrEqual(5)
    }
  })

  it('claims exactly the tools the MCP server advertises', () => {
    // Drift guard: adding a tool to the server must update the manifest, or the
    // manifest is advertising a capability set that no longer exists.
    expect(ard.entries[0].capabilities).toEqual(MCP_TOOLS)
  })

  it('points only at files this repository actually publishes', () => {
    for (const entry of ard.entries) {
      expect(entry.url, 'url is on our own domain').toMatch(/^https:\/\/firemd\.app\//)
      const path = entry.url.replace('https://firemd.app/', '')
      expect(() => readFileSync(resolve(ROOT, 'public', path)), entry.url).not.toThrow()
    }
  })
})
