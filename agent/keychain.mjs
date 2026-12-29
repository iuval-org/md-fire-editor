// OS keychain storage with 0600 file fallback for headless device keys and
// accepted grants (docs/encryption-plan.md §5.4).
//
// Backends:
//   - macOS: `security` generic password
//   - Linux: `secret-tool` (libsecret) when installed
//   - fallback: JSON file inside ~/.config/firemd/ with mode 0600
//
// `FIREMD_KEY_STORE=file|keychain|auto` overrides backend selection.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SERVICE = 'app.firemd.cli'

function defaultConfigDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'firemd')
}

function defaultExec(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 5_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout ?? '').trim())
    })
    if (input !== undefined && child.stdin) {
      child.stdin.write(input)
      child.stdin.end()
    }
  })
}

export async function isKeychainAvailable({ platform = process.platform, exec = defaultExec } = {}) {
  try {
    if (platform === 'darwin') {
      await exec('security', ['-h'])
      return true
    }
    if (platform === 'linux') {
      await exec('which', ['secret-tool'])
      return true
    }
  } catch {
    return false
  }
  return false
}

async function keychainGet(account, { platform = process.platform, exec = defaultExec } = {}) {
  if (platform === 'darwin') {
    return exec('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'])
  }
  if (platform === 'linux') {
    return exec('secret-tool', ['lookup', 'service', SERVICE, 'account', account])
  }
  throw new Error('unsupported platform for keychain')
}

async function keychainSet(account, value, { platform = process.platform, exec = defaultExec } = {}) {
  if (platform === 'darwin') {
    await exec('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value])
    return
  }
  if (platform === 'linux') {
    await exec('secret-tool', ['store', `--label=FireMD (${account})`, 'service', SERVICE, 'account', account], value)
    return
  }
  throw new Error('unsupported platform for keychain')
}

async function keychainDelete(account, { platform = process.platform, exec = defaultExec } = {}) {
  if (platform === 'darwin') {
    await exec('security', ['delete-generic-password', '-s', SERVICE, '-a', account])
    return
  }
  if (platform === 'linux') {
    await exec('secret-tool', ['clear', 'service', SERVICE, 'account', account])
    return
  }
  throw new Error('unsupported platform for keychain')
}

async function readJsonFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function writeJsonFile(filePath, data, dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  await chmod(filePath, 0o600)
}

/**
 * Create a secret store backed by the OS keychain when available, falling back
 * to a 0600 JSON file in `configDir`.
 */
export function createSecretStore({
  mode = process.env.FIREMD_KEY_STORE || 'auto',
  configDir = defaultConfigDir(),
  filename = 'secrets.json',
  platform = process.platform,
  exec = defaultExec,
} = {}) {
  const filePath = join(configDir, filename)

  async function shouldUseKeychain() {
    if (mode === 'file') return false
    if (mode === 'keychain') return true
    return isKeychainAvailable({ platform, exec })
  }

  return {
    filePath,
    async get(account) {
      if (await shouldUseKeychain()) {
        try {
          const val = await keychainGet(account, { platform, exec })
          if (val) return val
        } catch (err) {
          if (mode === 'keychain') throw err
        }
      }
      const data = await readJsonFile(filePath)
      return typeof data[account] === 'string' ? data[account] : null
    },
    async set(account, value) {
      if (await shouldUseKeychain()) {
        try {
          await keychainSet(account, value, { platform, exec })
          return 'keychain'
        } catch (err) {
          if (mode === 'keychain') throw err
        }
      }
      const data = await readJsonFile(filePath)
      data[account] = value
      await writeJsonFile(filePath, data, configDir)
      return 'file'
    },
    async delete(account) {
      if (await shouldUseKeychain()) {
        try {
          await keychainDelete(account, { platform, exec })
        } catch {
          // Best-effort cleanup.
        }
      }
      const data = await readJsonFile(filePath)
      if (account in data) {
        delete data[account]
        await writeJsonFile(filePath, data, configDir)
      }
    },
  }
}
