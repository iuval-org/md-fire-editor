import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

/**
 * The uptime probe looks for literal text in the live files. When the text
 * changed and the probe did not, a healthy deploy read as an outage.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')
const probe = read('scripts/check-site.mjs')

it.each([
  ['index.html', 'FireMD is a notes app for Markdown'],
  ['landing/index.html', 'shared Markdown workspace for people and AI agents'],
  ['agent/cli.mjs', 'firemd — token-lean CLI'],
])('the uptime probe looks for text that %s still has', (file, marker) => {
  expect(probe).toContain(marker)
  expect(read(file)).toContain(marker)
})
