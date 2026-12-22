/**
 * The CLI as the agent actually runs it: a child process, a fake session, and
 * no network. `/agent.md` documents these entry points, so the shape of the
 * argument parsing is part of the published contract.
 *
 * `firemd vault pull` was once parsed from the wrong positional index and every
 * documented vault command exited 64 (usage) instead of running. The first test
 * below is the regression guard for that.
 */
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROXY_URL, resolveProxyUrl } from '../agent/proxy.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'cli.mjs')
const MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'mcp.mjs')

/** A JWT-shaped token with a user id, enough for `openStore` to have an identity. */
function fakeToken(uid = 'cli-test-uid'): string {
  const payload = Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url')
  return `header.${payload}.signature`
}

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      FIREMD_API_KEY: 'fake-key',
      FIREMD_ID_TOKEN: fakeToken(),
      // Refused instantly, so a command that gets past argument parsing fails
      // offline instead of touching the real project.
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
      XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'firemd-cli-test-')),
      ...env,
    },
  })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

describe('firemd CLI entry points', () => {
  it('answers --help with the command list, without needing a session', () => {
    const help = run(['--help'], { FIREMD_ID_TOKEN: '' })
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('vault pull')
    expect(help.stdout).toContain('patch <id>')
  })

  it('runs `vault pull` instead of printing usage', () => {
    const pull = run(['vault', 'pull', '--dir', mkdtempSync(join(tmpdir(), 'firemd-vault-cli-'))])
    // Whatever the offline failure is, it must not be the usage error: that is
    // what a misread action argument produced.
    expect(pull.stderr).not.toMatch(/uso: firemd vault/)
    expect(pull.code).not.toBe(64)
  })

  it('prints usage when `vault` has no action', () => {
    const bare = run(['vault'])
    expect(bare.code).toBe(64)
    expect(bare.stderr).toMatch(/uso: firemd vault pull\|push/)
  })

  it('exits 64 when a note id is missing, and 3 without a session', () => {
    const noId = run(['cat'])
    expect(noId.code).toBe(64)
    expect(noId.stderr).toMatch(/falta el id de la nota/)

    // No credentials file and no external token: the documented "sign in first".
    const anonymous = run(['whoami'], { FIREMD_ID_TOKEN: '' })
    expect(anonymous.code).toBe(3)
    expect(anonymous.stderr).toMatch(/no estás logueado/)
  })

  it('resolves FIREMD_PROXY_URL with production default and explicit override', () => {
    expect(resolveProxyUrl({})).toBe(DEFAULT_PROXY_URL)
    expect(resolveProxyUrl({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toBe('')
    expect(
      resolveProxyUrl({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        FIREMD_PROXY_URL: 'http://127.0.0.1:4000/api/',
      })
    ).toBe('http://127.0.0.1:4000/api')
    expect(resolveProxyUrl({ FIREMD_PROXY_URL: '' })).toBe('')
  })

  it('surfaces 402 quota rejections as CLI exit 3 and MCP text errors', async () => {
    // Minimal mock server that serves a note over Firestore REST and rejects
    // proxy body writes with 402 free-exhausted.
    const server = http.createServer((req, res) => {
      const url = req.url ?? ''
      if (url.includes('/documents/notes/note1234/body/main')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            name: 'projects/demo/databases/(default)/documents/notes/note1234/body/main',
            fields: { markdown: { stringValue: 'hola mundo\n' } },
          })
        )
        return
      }
      if (url.includes('/documents/notes/note1234')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            name: 'projects/demo/databases/(default)/documents/notes/note1234',
            updateTime: '2026-11-23T10:00:00.000Z',
            fields: {
              title: { stringValue: 'Test' },
              version: { integerValue: '1' },
            },
          })
        )
        return
      }
      if (url.includes('/v1/notes/note1234/body')) {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: false,
            error: 'no-funds',
            state: 'free-exhausted',
            allowance: { agentQuota: 700, renewsAt: '2026-11-24T00:00:00.000Z' },
          })
        )
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{}')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const env = {
      FIRESTORE_EMULATOR_HOST: `127.0.0.1:${port}`,
      FIREMD_PROXY_URL: `http://127.0.0.1:${port}/api`,
      FIREMD_PROJECT: 'demo',
    }

    try {
      const cliRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [CLI, 'patch', 'note1234', '--find', 'hola', '--replace', 'chau'], {
            env: {
              ...process.env,
              NODE_OPTIONS: '',
              FIREMD_API_KEY: 'fake-key',
              FIREMD_ID_TOKEN: fakeToken(),
              XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'firemd-cli-test-')),
              ...env,
            },
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
          child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
          child.on('error', reject)
          child.on('close', (code) => resolve({ code, stdout, stderr }))
        }
      )
      expect(cliRes.code).toBe(3)
      expect(cliRes.stderr).toMatch(/Cuota gratuita de agentes agotada/i)

      // MCP server returns a clear text error with isError: true.
      const mcpResponse = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const child = spawn(process.execPath, [MCP], {
          env: {
            ...process.env,
            NODE_OPTIONS: '',
            FIREMD_API_KEY: 'fake-key',
            FIREMD_ID_TOKEN: fakeToken(),
            XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'firemd-mcp-test-')),
            ...env,
          },
        })
        let out = ''
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8')
          const line = out.split('\n').find((l) => l.trim().startsWith('{'))
          if (line) {
            child.kill()
            resolve(JSON.parse(line))
          }
        })
        child.on('error', reject)
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'notes_patch',
              arguments: { id: 'note1234', find: 'hola', replace: 'chau' },
            },
          })}\n`
        )
      })

      expect(mcpResponse).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [{ type: 'text', text: expect.stringMatching(/Cuota gratuita de agentes agotada/i) }],
        },
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
