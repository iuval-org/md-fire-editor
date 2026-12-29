#!/usr/bin/env node
// firemd — token-lean CLI over FireMD notes, authenticated as the agent's own
// Firebase account (paired from the web app). Security rules apply.

import { login, loginWithBrowser, logout, whoami, pairingCode, saveAgentSession } from './auth.mjs'
import { AgentError, openStore, listNotes, listFolders, listTags, readNote, patchNote, appendNote, createNote, deleteNote, renameNote, moveNote, createFolder, searchNotes } from './core.mjs'
import { defaultAgentName, formatAgents, listAgents, registerAgent, renameAgent } from './agents.mjs'
import { loadOrCreateDeviceKeyPair, pollDeviceGrant, publishDeviceGrantRequest } from './device-grant.mjs'
import { createSecretStore } from './keychain.mjs'
import { parseArgs } from './args.mjs'
import { RateLimitError } from './rate-limit.mjs'
import { AGENT_OPS_PER_DAY } from './firestore-rest.mjs'
import { defaultDir, pull, push } from './vault.mjs'
import { localeTag, t } from './i18n.mjs'

const HELP = t('cli.help')

if (!process.argv[2] || ['-h', '--help', 'help'].includes(process.argv[2])) {
  process.stdout.write(`${HELP}\n`)
  process.exit(0)
}

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

try {
  switch (command) {
    case 'login': {
      if (args.headless === true) {
        const isAgent = args.agent === true
        let ownerUid = typeof args.owner === 'string' ? args.owner.trim() : ''
        if (isAgent && !ownerUid) fail(t('cli.login.headlessMissingOwner'), 64)

        let me = await whoami()
        if (isAgent && !me) {
          const creds = await login()
          me = { uid: creds.uid, agentId: creds.uid, agentName: null }
        }
        const db = await openStore()
        if (!ownerUid) ownerUid = db.uid
        const deviceId = isAgent ? db.uid : (me?.agentId || db.newId())
        const name = typeof args.name === 'string' ? args.name : (me?.agentName || defaultAgentName())
        const store = createSecretStore(
          typeof args['key-store'] === 'string' ? { mode: args['key-store'] } : undefined
        )
        const keyPair = await loadOrCreateDeviceKeyPair(store)
        const req = await publishDeviceGrantRequest(db, {
          ownerUid,
          deviceId,
          deviceUid: db.uid,
          name,
          kind: isAgent ? 'agent' : 'cli',
          keyPair,
        })
        process.stdout.write(
          `${t('cli.login.headlessPublished')}\n` +
            `${t('cli.login.headlessFingerprintLabel')} ${req.fingerprint}\n` +
            `${t('cli.login.headlessDeviceLabel')} ${req.deviceId.slice(0, 8)}\n`
        )
        if (args['no-poll'] === true) break
        process.stdout.write(`${t('cli.login.headlessWaiting')}\n`)
        const timeoutSec = Number(args.timeout)
        const accepted = await pollDeviceGrant(db, {
          ownerUid,
          deviceId,
          keyPair,
          store,
          ...(Number.isFinite(timeoutSec) && timeoutSec > 0 ? { timeoutMs: timeoutSec * 1000 } : {}),
        })
        process.stdout.write(`${t('cli.login.headlessApproved', accepted)}\n`)
        break
      }

      if (args.agent === true) {
        const creds = await login()
        process.stdout.write(
          `ok uid ${creds.uid}\n${t('cli.login.codeLabel')} ${pairingCode(creds.uid)}\n` +
            (creds.fingerprint ? `fingerprint ${creds.fingerprint}\n` : '') +
            `\n${t('cli.login.agentPaired')}\n`
        )
        break
      }

      const creds = await loginWithBrowser()
      const db = await openStore()
      const agent = await registerAgent(db, { id: creds.agentId, name: creds.agentName || defaultAgentName() })
      await saveAgentSession(agent)
      process.stdout.write(
        `ok ${agent.name}\n${creds.email ?? creds.uid}\n${t('cli.login.agentLabel')} ${agent.id.slice(0, 8)}\n`
      )
      break
    }

    case 'whoami': {
      const me = await whoami()
      if (!me) fail(t('cli.whoami.notLoggedIn'), 3)
      const lines = [me.email ?? me.uid]
      if (me.agentName) lines.push(`${t('cli.login.agentLabel')} ${me.agentName} ${me.agentId ? me.agentId.slice(0, 8) : ''}`.trim())
      if (!me.email) lines.push(`${t('cli.login.codeLabel')} ${pairingCode(me.uid)}`)
      process.stdout.write(`${lines.join('\n')}\n`)
      break
    }

    case 'agents': {
      const db = await openStore()
      const me = await whoami()
      const agents = await listAgents(db)
      process.stdout.write(withNewline(formatAgents(agents, { currentId: me?.agentId })))
      break
    }

    case 'name': {
      const name = args._.join(' ').trim()
      if (!name) fail(t('cli.name.usage'), 64)
      const db = await openStore()
      const me = await whoami()
      if (!me?.agentId) fail(t('cli.name.notRegistered'), 3)
      const agent = await renameAgent(db, me.agentId, name)
      await saveAgentSession({ id: agent.id, name: agent.name })
      process.stdout.write(`ok ${agent.name}\n`)
      break
    }

    case 'logout': {
      await logout()
      process.stdout.write('ok\n')
      break
    }

    default: {
      const db = await openStore()

      // Con el proxy activo, la cuota de agentes y el saldo se verifican y
      // descuentan server-side en `allowance/{payer}/days/{day}` (no escribible
      // por el cliente). Sin proxy (p. ej. emulador local), se consulta ese
      // mismo documento del servidor como freno preventivo.
      if (!db.proxy && !(await db.isAdmin())) {
        const used = await db.agentOpsUsed()
        if (used >= AGENT_OPS_PER_DAY) {
          await db.reportQuotaWall({ source: 'cli', opsUsed: used })
          fail(
            t('cli.quota.exhausted', { limit: AGENT_OPS_PER_DAY.toLocaleString(localeTag()) }),
            3
          )
        }
      }
      db.meterAgentOp()

      switch (command) {
        case 'ls':
          process.stdout.write(withNewline(await listNotes(db, { folder: args.folder, limit: args.limit })))
          break

        case 'folders':
          process.stdout.write(withNewline(await listFolders(db)))
          break

        case 'cat': {
          const note = await readNote(db, args._[0], { maxBytes: Number(args['max-bytes']) || 0 })
          if (args.etag === true) process.stdout.write(`${note.etag}\n`)
          process.stdout.write(note.body.endsWith('\n') ? note.body : `${note.body}\n`)
          break
        }

        case 'vault': {
          // `rest` starts after the `vault` command, so the action is the first
          // positional argument. `args._[1]` silently parsed as undefined and
          // every documented `firemd vault pull|push` exited 64.
          const action = args._[0]
          const dir = typeof args.dir === 'string' ? args.dir : defaultDir()
          if (action === 'pull') {
            const result = await pull(db, { dir, prune: args.prune === true })
            const pruned = result.pruned.length ? t('cli.vault.prunedSuffix', { count: result.pruned.length }) : ''
            process.stdout.write(`${t('cli.vault.pulled', { written: result.written, dir: result.dir, pruned })}\n`)
            const { attachments } = result
            if (attachments.written) process.stdout.write(`${t('cli.vault.attachmentsPulled', { count: attachments.written })}\n`)
            attachments.conflicts.forEach((file) =>
              process.stdout.write(`${t('cli.vault.attachmentConflict', { file })}\n`)
            )
            attachments.errors.forEach((e) => process.stderr.write(`${t('cli.vault.error', { error: e })}\n`))
            if (result.pruneSkipped) {
              process.stderr.write(`${t('cli.vault.pruneSkipped')}\n`)
            }
          } else if (action === 'push') {
            const result = await push(db, { dir })
            process.stdout.write(
              `${t('cli.vault.pushed', { updated: result.updated, created: result.created.length, unchanged: result.unchanged })}\n`
            )
            result.conflicts.forEach((c) => process.stdout.write(`${t('cli.vault.conflict', { file: c.file, conflict: c.conflict })}\n`))
            if (result.attachments.uploaded) {
              process.stdout.write(`${t('cli.vault.attachmentsUploaded', { count: result.attachments.uploaded })}\n`)
            }
            ;[...result.errors, ...result.attachments.errors].forEach((e) =>
              process.stderr.write(`${t('cli.vault.error', { error: e })}\n`)
            )
          } else {
            fail(t('cli.vault.usage'), 64)
          }
          break
        }

        case 'tags':
          process.stdout.write(withNewline(await listTags(db)))
          break

        case 'find': {
          const out = await searchNotes(db, args._.join(' '), {
            limit: Number(args.limit) || 20,
            context: Number(args.context) || 0,
            tag: typeof args.tag === 'string' ? args.tag : undefined,
          })
          process.stdout.write(withNewline(out))
          break
        }

        case 'patch': {
          const edits = args.find.map((find, index) => ({ find, replace: args.replace[index] ?? '' }))
          if (edits.length === 0) {
            const raw = await readStdin()
            if (raw.trim()) edits.push(...JSON.parse(raw))
          }
          const result = await patchNote(db, args._[0], edits, {
            etag: typeof args.etag === 'string' ? args.etag : undefined,
            replaceAll: args.all,
          })
          process.stdout.write(`ok ${result.id.slice(0, 8)} ${result.edits} edits ${signed(result.delta)} ${result.etag}\n`)
          break
        }

        case 'append': {
          const text = typeof args.text === 'string' ? args.text : await readStdin()
          const result = await appendNote(db, args._[0], text)
          process.stdout.write(`ok ${result.id.slice(0, 8)} ${signed(result.delta)} ${result.etag}\n`)
          break
        }

        case 'new': {
          const result = await createNote(db, {
            title: args.title,
            folder: args.folder,
            body: typeof args.body === 'string' ? args.body : '',
          })
          process.stdout.write(`${result.short}\n`)
          break
        }

        case 'rm': {
          const result = await deleteNote(db, args._[0])
          process.stdout.write(`ok ${result.id.slice(0, 8)}\n`)
          break
        }

        case 'rename': {
          const result = await renameNote(db, args._[0], args._.slice(1).join(' '))
          process.stdout.write(`ok ${result.id.slice(0, 8)} ${result.title}\n`)
          break
        }

        case 'mv': {
          const result = await moveNote(db, args._[0], args._[1])
          process.stdout.write(`ok ${result.id.slice(0, 8)} ${result.folder}\n`)
          break
        }

        case 'mkdir': {
          const result = await createFolder(db, {
            name: args._.join(' '),
            parent: typeof args.parent === 'string' ? args.parent : undefined,
          })
          process.stdout.write(`${result.short}\n`)
          break
        }

        default:
          fail(`${t('cli.unknownCommand', { command })}\n\n${HELP}`)
      }

      // Un comando es una sesión: se vuelca lo que consumió en el bucket
      // mensual del usuario. Best-effort: `flushUsage` nunca lanza.
      await db.flushUsage()
    }
  }
} catch (error) {
  if (error instanceof AgentError) {
    // La cuota agotada tiene su propio código (5): un agente distingue el muro de
    // pago de una nota que no existe (3) sin parsear el mensaje. Un 403 del proxy
    // conserva el 3 que ya tenía cuando llegaba como ProxyError suelto.
    const code = {
      E_NOT_FOUND: 3,
      E_ETAG: 2,
      E_AMBIGUOUS: 4,
      E_QUOTA: 5,
      E_USAGE: 64,
      PERMISSION_DENIED: 3,
    }[error.code] ?? 1
    fail(error.message, code)
  }
  if (error instanceof RateLimitError) fail(error.message, 75)
  const message = String(error?.message ?? error)
  if (/not signed in|missing FIREMD_API_KEY/.test(message)) fail(message, 3)
  if (error?.status === 403 || /PERMISSION_DENIED|Missing or insufficient permissions/i.test(message)) {
    fail(t('cli.forbidden'), 3)
  }
  fail(error?.stack || message)
}

function signed(delta) {
  return delta >= 0 ? `+${delta}` : String(delta)
}

function withNewline(text) {
  return text ? `${text}\n` : ''
}
