import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { t as agentT } from '../agent/i18n.mjs'
import { startEmulatorProxy } from './helpers/emulator-proxy'

const PROJECT_ID = 'demo-firemd'
const OWNER = 'owner-uid'
let env: RulesTestEnvironment
let proxy: Awaited<ReturnType<typeof startEmulatorProxy>>
let core: typeof import('../agent/core.mjs')
let vault: typeof import('../agent/vault.mjs')
let agentUid: string
let dir: string

/**
 * A signed-in account, not an anonymous one: the rules refuse `create` for
 * anonymous identities, and `vault push` creates notes. A real `firemd login`
 * is Google, so this is the identity the vault is meant to run as.
 */
async function passwordUser(): Promise<{ idToken: string; uid: string }> {
  const email = `vault-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`
  const response = await fetch(
    'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secret123', returnSecureToken: true }),
    }
  )
  const data = await response.json()
  if (!data.idToken) throw new Error(`auth emulator: ${JSON.stringify(data)}`)
  return { idToken: data.idToken, uid: data.localId }
}

beforeAll(async () => {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080'
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
  process.env.FIREMD_PROJECT = PROJECT_ID
  process.env.FIREMD_API_KEY = 'fake-key'
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'firemd-vault-cfg-'))

  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(resolve(__dirname, '..', 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  })

  proxy = await startEmulatorProxy(env)
  process.env.FIREMD_PROXY_URL = proxy.url

  core = await import('../agent/core.mjs')
  vault = await import('../agent/vault.mjs')

  const agent = await passwordUser()
  agentUid = agent.uid
  process.env.FIREMD_ID_TOKEN = agent.idToken
})

afterAll(async () => {
  delete process.env.FIREMD_PROXY_URL
  await proxy?.close()
  await env.cleanup()
})

beforeEach(async () => {
  await env.clearFirestore()
  dir = mkdtempSync(join(tmpdir(), 'vault-sync-'))
  const now = new Date()
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore()
    const { setDoc, doc } = await import('firebase/firestore')
    // Stage E2/E4 acceptance criterion: vault push passes with proxy enforced.
    await setDoc(doc(db, 'config', 'proxy'), { enforced: true })
    await setDoc(doc(db, 'folders', 'folder-work'), {
      ownerId: OWNER,
      name: 'Trabajo',
      tags: ['equipo'],
      memberIds: [OWNER, agentUid],
      roles: { [OWNER]: 'owner', [agentUid]: 'editor' },
      access: 'restricted',
      createdAt: now,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', 'noteideas01'), {
      ownerId: OWNER,
      folderId: 'folder-work',
      aclSource: 'folder',
      memberIds: [OWNER, agentUid],
      roles: { [OWNER]: 'owner', [agentUid]: 'editor' },
      access: 'restricted',
      title: 'Ideas',
      tags: ['producto'],
      version: 1,
      createdAt: now,
      updatedAt: now,
    })
    await setDoc(doc(db, 'notes', 'noteideas01', 'body', 'main'), {
      markdown: '# Ideas\n\n- uno #producto\n',
      version: 1,
      updatedAt: now,
    })
  })
})

describe('vault pull', () => {
  it('writes one .md per note inside the folder mirror and records a manifest', async () => {
    const db = await core.openStore()
    const result = await vault.pull(db, { dir })

    expect(result.written).toBe(1)
    expect(existsSync(join(dir, 'Trabajo', 'Ideas.md'))).toBe(true)
    expect(readFileSync(join(dir, 'Trabajo', 'Ideas.md'), 'utf8')).toContain('# Ideas')

    const manifest = JSON.parse(readFileSync(join(dir, '.firemd', 'manifest.json'), 'utf8'))
    const entry = manifest.files['Trabajo/Ideas.md']
    expect(entry.id).toBe('noteideas01')
    expect(entry.etag).toMatch(/^1-[0-9a-f]{12}$/)
  })
})

describe('a note in Trash', () => {
  async function trash() {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { doc, updateDoc } = await import('firebase/firestore')
      await updateDoc(doc(ctx.firestore(), 'notes', 'noteideas01'), { deletedAt: new Date() })
    })
  }

  it('is not pulled, listed or found', async () => {
    await trash()
    const db = await core.openStore()
    expect((await vault.pull(db, { dir })).written).toBe(0)
    expect(await core.listNotes(db)).toBe('')
    expect(await core.searchNotes(db, 'producto')).toBe('')
    expect(await core.listTags(db)).toBe('')
  })

  it('refuses a push and keeps the local edit', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })
    await trash()
    const file = join(dir, 'Trabajo', 'Ideas.md')
    writeFileSync(file, '# Ideas\n\nescrito despues\n')
    const { utimesSync } = await import('node:fs')
    utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000))

    const result = await vault.push(db, { dir })
    expect(result.updated).toBe(0)
    expect(result.errors.join()).toContain('Trash')
    expect(readFileSync(file, 'utf8')).toContain('escrito despues')
  })

  it('has its file removed by --prune', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })
    await trash()
    expect((await vault.pull(db, { dir, prune: true })).pruned).toEqual(['Trabajo/Ideas.md'])
  })
})

describe('vault push', () => {
  it('does not rewrite a file that did not change since the pull', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })

    const result = await vault.push(db, { dir })
    expect(result.updated).toBe(0)
    expect(result.created).toEqual([])
    expect(result.unchanged).toBe(1)
  })

  it('uploads a local edit and keeps tags in sync', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })

    const file = join(dir, 'Trabajo', 'Ideas.md')
    writeFileSync(file, '# Ideas\n\n- uno #producto\n- dos #nuevo\n')

    const result = await vault.push(db, { dir })
    expect(result.updated).toBe(1)
    expect(result.conflicts).toHaveLength(0)

    const body = await db.get('notes/noteideas01/body', 'main')
    expect(body.data.markdown).toContain('#nuevo')
    const note = await db.get('notes', 'noteideas01')
    expect(note.data.tags).toContain('nuevo')
  })

  it('never overwrites a newer remote edit: it writes a conflict file instead', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })

    // Somebody (the app, another person) edits the note after the pull.
    const remote = await core.readNote(db, 'noteideas')
    await core.replaceNote(db, 'noteideas', '# Ideas\n\nrema editado\n', { etag: remote.etag })

    const file = join(dir, 'Trabajo', 'Ideas.md')
    writeFileSync(file, '# Ideas\n\nmi edición local\n')

    const result = await vault.push(db, { dir })
    expect(result.updated).toBe(0)
    expect(result.conflicts).toHaveLength(1)

    // The name is part of the contract agent.md publishes.
    expect(result.conflicts[0].conflict).toMatch(/^Trabajo\/Ideas\.conflicto-\d{12}\.md$/)

    const conflictFile = join(dir, result.conflicts[0].conflict)
    expect(readFileSync(conflictFile, 'utf8')).toContain('mi edición local')

    const body = await db.get('notes/noteideas01/body', 'main')
    expect(body.data.markdown).toContain('rema editado')
  })

  it('never uploads a conflict copy as a new note', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })

    const remote = await core.readNote(db, 'noteideas')
    await core.replaceNote(db, 'noteideas', '# Ideas\n\nremoto\n', { etag: remote.etag })
    writeFileSync(join(dir, 'Trabajo', 'Ideas.md'), '# Ideas\n\nlocal\n')

    const first = await vault.push(db, { dir })
    expect(first.conflicts).toHaveLength(1)

    const second = await vault.push(db, { dir })
    expect(second.created).toEqual([])
    expect(second.updated).toBe(0)
  })

  it('creates a note for a new file inside a shared folder', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })
    writeFileSync(join(dir, 'Trabajo', 'Nueva.md'), '# Nueva\n\ncontenido #x\n')

    const result = await vault.push(db, { dir })
    expect(result.errors, result.errors.join(' | ')).toEqual([])
    expect(result.created).toContain('Trabajo/Nueva.md')
    expect(await core.searchNotes(db, 'contenido')).toMatch(/Nueva|contenido/)
  })

  it('refuses a new file at the vault root with a clear message', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })
    writeFileSync(join(dir, 'Suelta.md'), '# Suelta\n')

    const result = await vault.push(db, { dir })
    expect(result.errors.join(' ')).toContain(agentT('cli.vault.createFromApp', { file: 'Suelta.md' }))
    expect(readdirSync(dir)).toContain('Suelta.md')
  })

  it('surfaces 402 quota rejection when server-side agentOps is exhausted', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })

    const day = new Date().toISOString().slice(0, 10)
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { setDoc, doc } = await import('firebase/firestore')
      await setDoc(doc(ctx.firestore(), 'allowance', OWNER, 'days', day), {
        day,
        humanOps: 0,
        agentOps: 700,
      })
      await setDoc(doc(ctx.firestore(), 'credits', OWNER), { balanceUsd: 0 })
    })

    writeFileSync(join(dir, 'Trabajo', 'Ideas.md'), '# Ideas\n\n- bloqueado\n')
    await expect(vault.push(db, { dir })).rejects.toMatchObject({
      code: 'E_QUOTA',
      status: 402,
    })
  })
})

describe('vault pull --prune', () => {
  it('deletes the local file of a note that no longer exists in the cloud', async () => {
    const db = await core.openStore()
    await vault.pull(db, { dir })
    const file = join(dir, 'Trabajo', 'Ideas.md')
    expect(existsSync(file)).toBe(true)

    // Editor role can write a note but not delete it, so remove it as an admin
    // would: the test is about what `pull` does with a note gone from the cloud.
    await env.withSecurityRulesDisabled(async (ctx) => {
      const firestore = ctx.firestore()
      const { deleteDoc, doc } = await import('firebase/firestore')
      await deleteDoc(doc(firestore, 'notes', 'noteideas01', 'body', 'main'))
      await deleteDoc(doc(firestore, 'notes', 'noteideas01'))
    })

    // Without `--prune` the local copy is untouched: it is still the user's work.
    const kept = await vault.pull(db, { dir })
    expect(kept.pruned).toEqual([])
    expect(existsSync(file)).toBe(true)

    const pruned = await vault.pull(db, { dir, prune: true })
    expect(pruned.pruned).toContain('Trabajo/Ideas.md')
    expect(existsSync(file)).toBe(false)

    const manifest = JSON.parse(readFileSync(join(dir, '.firemd', 'manifest.json'), 'utf8'))
    expect(manifest.files['Trabajo/Ideas.md']).toBeUndefined()
  })
})
