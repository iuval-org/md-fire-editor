/**
 * The installer, executed for real: `curl` is replaced by a local server that
 * serves the same bundle the build publishes, and the result is run with an
 * environment that has no `FIREMD_API_KEY` in it.
 *
 * This is the end-to-end proof of the contract the guide makes: one command on a
 * machine that only has sh, curl and node is enough to get a working `firemd`,
 * and the public key is found without the user exporting anything.
 *
 * Every child process here is spawned asynchronously. The server answering
 * `curl` lives in this same process, so a `spawnSync` would block the event loop
 * that has to answer the request: the installer would wait forever and the test
 * would hang instead of fail.
 */
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { publishCli } from '../scripts/cli-bundle.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const API_KEY = 'AIzaSyPublicWebKeyForInstallTest'

let server: Server | null = null

afterEach(() => {
  server?.closeAllConnections()
  server?.close()
  server = null
})

/** Runs a command and resolves with its output, never throwing on a non-zero exit. */
function run(command: string, args: string[], options: { env: Record<string, string>; cwd?: string }) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => done({ status: null, stdout, stderr: `${stderr}${error.message}` }))
    child.on('close', (status) => done({ status, stdout, stderr }))
  })
}

/** Serves `<dir>/<name>` under `/cli/<name>`, with an optional byte swap. */
async function serve(dir: string, tamper?: { name: string; bytes: Buffer }): Promise<number> {
  const created = createServer((request, response) => {
    const name = (request.url ?? '').replace(/^\/cli\//, '').replace(/\?.*$/, '')
    if (!name || name.includes('/')) {
      response.writeHead(404).end('not found')
      return
    }
    if (tamper && tamper.name === name) {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(tamper.bytes)
      return
    }
    try {
      const body = readFileSync(join(dir, name))
      response.writeHead(200, { 'Content-Length': String(body.length) }).end(body)
    } catch {
      response.writeHead(404).end('not found')
    }
  })
  await new Promise<void>((done) => created.listen(0, '127.0.0.1', done))
  server = created
  const address = created.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'firemd-install-'))
  return {
    home,
    data: join(home, 'data'),
    config: join(home, 'config'),
    bin: join(home, '.local', 'bin'),
    cli: join(home, 'data', 'firemd', 'cli'),
    env: {
      HOME: home,
      PATH: process.env.PATH ?? '',
      XDG_DATA_HOME: join(home, 'data'),
      XDG_CONFIG_HOME: join(home, 'config'),
      NODE_OPTIONS: '',
    } as Record<string, string>,
  }
}

async function install({ tamper }: { tamper?: { name: string; bytes: Buffer } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'firemd-cli-serve-'))
  publishCli({ outDir: dir, apiKey: API_KEY, baseUrl: 'https://example.test/cli', version: '1.0.0' })
  const port = await serve(dir, tamper)
  const box = sandbox()
  const env = { ...box.env, FIREMD_CLI_BASE: `http://127.0.0.1:${port}/cli` }
  const result = await run('sh', [join(dir, 'install.sh')], { env })
  return { dir, box, env, result }
}

describe('install.sh, from a machine with nothing but sh and node', () => {
  it('installs a working firemd and the key it needs', async () => {
    const { box, result } = await install()
    expect(result.stderr).not.toContain('checksum mismatch')
    expect(result.status, result.stderr).toBe(0)

    expect(readdirSync(box.cli).sort()).toEqual(
      expect.arrayContaining(['cli.mjs', 'auth.mjs', 'core.mjs', 'vault.mjs', 'mcp.mjs'])
    )

    const launcher = join(box.bin, 'firemd')
    expect(statSync(launcher).mode & 0o777).toBe(0o755)

    const envFile = join(box.config, 'firemd', '.env')
    expect(readFileSync(envFile, 'utf8')).toBe(`FIREMD_API_KEY=${API_KEY}\n`)
    expect(statSync(envFile).mode & 0o777).toBe(0o600)

    const help = await run('node', [join(box.cli, 'cli.mjs'), '--help'], { env: box.env })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('firemd - FireMD notes from the terminal')
  })

  it('finds the public key with nothing exported', async () => {
    const { box } = await install()
    const auth = pathToFileURL(join(box.cli, 'auth.mjs')).href
    // cwd outside the checkout and no FIREMD_API_KEY: only the installed .env
    // can supply the key, which is exactly the case the guide promises.
    const probe = await run(
      'node',
      ['--input-type=module', '-e', `import('${auth}').then((m) => process.stdout.write(m.apiKey()))`],
      { env: box.env, cwd: box.home }
    )
    expect(probe.stderr).toBe('')
    expect(probe.stdout).toBe(API_KEY)
  })

  it('can be run twice', async () => {
    const { dir, box, env } = await install()
    const second = await run('sh', [join(dir, 'install.sh')], { env })
    expect(second.status, second.stderr).toBe(0)
    expect(readdirSync(box.cli)).toContain('cli.mjs')
  })

  it('rejects a tampered download and installs nothing', async () => {
    const { box, result } = await install({
      tamper: { name: 'core.mjs', bytes: Buffer.from('// gotcha\n') },
    })
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain('checksum mismatch')
    let installed: string[] = []
    try {
      installed = readdirSync(box.cli)
    } catch {
      installed = []
    }
    expect(installed).toEqual([])
  })
})
