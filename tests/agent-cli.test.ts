/**
 * The CLI as the agent actually runs it: a child process, a fake session, and
 * no network. `/agent.md` documents these entry points, so the shape of the
 * argument parsing is part of the published contract.
 *
 * `firemd vault pull` was once parsed from the wrong positional index and every
 * documented vault command exited 64 (usage) instead of running. The first test
 * below is the regression guard for that.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'cli.mjs')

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
    expect(help.stdout).toContain('rename <id> <título>')
    expect(help.stdout).toContain('mv <id> <carpeta|root>')
    expect(help.stdout).toContain('mkdir <nombre>')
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

  // The new commands validate before opening the connection, so the usage error
  // is what a malformed call prints: never a network stack, never exit 1.
  it('rejects rename/mv/mkdir with a missing argument as usage errors', () => {
    const noId = run(['rename'])
    expect(noId.code).toBe(64)
    expect(noId.stderr).toMatch(/falta el id de la nota/)

    const noFolder = run(['mv', '3f9a1c2b'])
    expect(noFolder.code).toBe(64)
    expect(noFolder.stderr).toMatch(/falta la carpeta/)

    const noName = run(['mkdir'])
    expect(noName.code).toBe(64)
    expect(noName.stderr).toMatch(/falta el nombre de la carpeta/)
  })
})

describe('firemd MCP entry point', () => {
  /**
   * The MCP server as a client sees it: JSON-RPC on stdin, one JSON per line on
   * stdout. It cannot be imported in-process (it opens a store at load), and the
   * tool list is the contract `/agent.md` documents.
   */
  function runMcp(messages: unknown[]) {
    const result = spawnSync(process.execPath, [join(dirname(CLI), 'mcp.mjs')], {
      encoding: 'utf8',
      timeout: 20_000,
      input: `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        FIREMD_API_KEY: 'fake-key',
        FIREMD_ID_TOKEN: fakeToken(),
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
        XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'firemd-mcp-test-')),
      },
    })
    const responses = (result.stdout ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    return { code: result.status, responses, stderr: result.stderr ?? '' }
  }

  it('advertises the CLI capabilities it gained, one line per tool', () => {
    const { responses, stderr } = runMcp([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ])

    const tools = responses.find((response) => response.id === 2)?.result?.tools as Array<{
      name: string
      description: string
    }>
    expect(stderr).toBe('')
    expect(tools.map((tool) => tool.name)).toEqual([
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
    // Token-lean: the whole list must stay readable in a couple of hundred tokens.
    for (const tool of tools) expect(tool.description).not.toContain('\n')
  })
})
