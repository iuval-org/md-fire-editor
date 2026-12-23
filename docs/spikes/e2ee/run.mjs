// Spike #27 runner. From the repo root:
//
//   npm ci && npm --prefix server ci
//   node scripts/java-env.mjs firebase emulators:exec --only firestore,auth \
//     --project demo-firemd "node docs/spikes/e2ee/run.mjs"
//
// CHROME must point to a Chromium-family binary. Exits non-zero if a claim fails.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { RestStore } from '../../../agent/firestore-rest.mjs'
import { validBody } from '../../../server/src/core.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const project = process.env.GCLOUD_PROJECT ?? 'demo-firemd'
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST
if (!authHost || !firestoreHost) throw new Error('run me under `firebase emulators:exec`')
if (!process.env.CHROME) throw new Error('set CHROME to a Chromium-family binary')

const tmp = mkdtempSync(join(tmpdir(), 'e2ee-spike-'))
const children = []
const failures = []
const check = (label, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failures.push(label)
}

async function signIn(endpoint, body) {
  const url = `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:${endpoint}?key=fake`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true, ...body }),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(JSON.stringify(data))
  return { uid: data.localId, token: data.idToken }
}

/** Async on purpose: a blocked event loop lets the kept-alive sockets go stale. */
function exec(command, args, { input = '' } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, SPIKE_IO: join(tmp, 'io.json'), SPIKE_AGENT_KEY: join(tmp, 'agent.key') },
    })
    const out = { stdout: [], stderr: [] }
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', (chunk) => out[stream].push(chunk))
    child.on('error', reject)
    child.on('close', (status) => {
      const text = (stream) => Buffer.concat(out[stream]).toString('utf8')
      if (status === 0) done(text('stdout'))
      else reject(new Error(`${command} ${args[0]}: ${text('stderr')}`))
    })
    child.stdin.end(input)
  })
}
const node = (script, ...args) => exec(process.execPath, [join(here, script), ...args])

/** Everything the operator can read: every document, through the Admin SDK. */
async function operatorDump() {
  const requireServer = createRequire(join(root, 'server/package.json'))
  const { initializeApp, getApps } = requireServer('firebase-admin/app')
  const { getFirestore } = requireServer('firebase-admin/firestore')
  if (!getApps().length) initializeApp({ projectId: project })
  const out = []
  const walk = async (collections) => {
    for (const collection of collections) {
      for (const ref of await collection.listDocuments()) {
        out.push(`${ref.path} ${JSON.stringify((await ref.get()).data() ?? null)}`)
        await walk(await ref.listCollections())
      }
    }
  }
  await walk(await getFirestore().listCollections())
  return out
}

/**
 * The forms of a phrase found in `haystack`: as text, and inside base64 at its
 * three byte alignments, keeping only the characters the phrase fully determines.
 */
function leaks(haystack, phrases) {
  const found = []
  for (const phrase of phrases) {
    const bytes = Buffer.from(phrase)
    const forms = [phrase]
    for (let pad = 0; pad < 3; pad++) {
      const text = Buffer.concat([Buffer.alloc(pad), bytes]).toString('base64')
      forms.push(text.slice(Math.ceil((pad * 8) / 6), Math.floor(((pad + bytes.length) * 8) / 6)))
    }
    if (forms.some((form) => form.length < 7)) throw new Error(`phrase too short to search for: ${phrase}`)
    found.push(...forms.filter((form) => haystack.includes(form)))
  }
  return found
}

try {
  // The real proxy, as Cloud Run starts it, against the emulators.
  const proxyPort = await new Promise((done) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })
  const server = spawn(process.execPath, [join(root, 'server/src/index.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), GOOGLE_CLOUD_PROJECT: project },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  children.push(server)
  const proxy = `http://127.0.0.1:${proxyPort}`
  for (let i = 0; ; i++) {
    if (await fetch(`${proxy}/health`).then((r) => r.ok, () => false)) break
    if (i > 100) throw new Error('proxy did not start')
    await new Promise((done) => setTimeout(done, 100))
  }

  const google = JSON.stringify({ sub: `spike-${Date.now()}`, email: 'owner@example.test', email_verified: true })
  const googleSignIn = () =>
    signIn('signInWithIdp', {
      postBody: `id_token=${encodeURIComponent(google)}&providerId=google.com`,
      requestUri: 'http://localhost',
      returnIdpCredential: true,
    })
  const owner = await googleSignIn()
  const agent = await signIn('signUp', {})
  agent.publicKey = await node('agent.mjs', 'keygen')

  const secret = {
    title: 'Severance plan for Marta',
    markdown: '# Severance plan\n\nMarta leaves on March 3. Ñandú, 日本語, 🔥.\n\n#layoffs\n',
    typed: ['The board ', 'approved it ', 'in secret.'],
    agentLine: 'Agent note: call the lawyer on Monday.',
  }
  const io = {
    project, proxy, owner, agent, secret,
    noteId: `spike${Date.now()}`,
    passphrase: 'orbit-velvet-canyon-maple-thirsty-lantern',
    grantFile: join(tmp, 'grant.json'),
    wireFile: join(tmp, 'wire.txt'),
  }
  const { noteId } = io
  writeFileSync(join(tmp, 'io.json'), JSON.stringify(io))
  process.stdout.write(await node('device-a.mjs'))
  process.stdout.write(await node('agent.mjs', 'edit'))
  const expected = `${secret.markdown}\n${secret.agentLine}\n`

  // Device B: a browser with an empty profile and its own sign-in.
  const corpusFiles = ['docs/proxy.md', 'docs/prepaid-usage-model.md', 'docs/pricing.md', 'README.md', 'docs/sync-algorithms.md', 'docs/roadmap.md']
  const corpus = corpusFiles.map((file) => readFileSync(join(root, file), 'utf8')).join('\n').slice(0, 250_000)
  const second = await googleSignIn()
  const result = await new Promise((done, reject) => {
    const web = http.createServer((req, res) => {
      if (req.method === 'POST') {
        const chunks = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
          res.end()
          web.close()
          done(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        })
        return
      }
      if (req.url === '/session.json') {
        const firestore = `http://${firestoreHost}/v1/projects/${project}/databases/(default)/documents`
        return res.end(JSON.stringify({ noteId, firestore, token: second.token, passphrase: io.passphrase, corpus }))
      }
      const file =
        req.url === '/' ? join(here, 'device-b.html')
        : req.url === '/envelope.mjs' ? join(here, 'envelope.mjs')
        : /^\/node_modules\/(yjs|lib0)\/[\w./-]+$/.test(req.url) && !req.url.includes('..') ? join(root, req.url)
        : null
      if (!file) return res.writeHead(404).end()
      const path = /\.\w+$/.test(file) ? file : `${file}.js`
      res.setHeader('Content-Type', path.endsWith('.html') ? 'text/html' : 'text/javascript')
      res.end(readFileSync(path))
    })
    web.listen(0, '127.0.0.1', () => {
      children.push(
        spawn(process.env.CHROME, ['--headless', '--no-first-run', `--user-data-dir=${join(tmp, 'profile')}`,
          '--remote-debugging-port=0', `http://127.0.0.1:${web.address().port}/`], { stdio: 'ignore' })
      )
    })
    setTimeout(() => reject(new Error('browser timed out')), 90_000).unref()
  })
  if (result.error) throw new Error(`device B: ${result.error}`)
  console.log(`B  ${result.userAgent}`)

  check('second device decrypts the title', result.title === secret.title)
  check('second device decrypts the body, including the agent edit', result.markdown === expected)
  check('second device rebuilds the Yjs document from snapshot + tail', result.collab === secret.typed.join('') && result.tailBlocks === 1)
  check('a wrong passphrase is rejected', result.rejects.wrongPassphrase)
  check('a flipped ciphertext byte is rejected', result.rejects.flippedByte)
  check('ciphertext served as another note is rejected', result.rejects.servedAsAnotherNote)

  const ownerStore = new RestStore({ projectId: project, token: second.token })
  const stored = (await ownerStore.get(`notes/${noteId}/body`, 'main')).data.markdown
  const rust = await exec('cargo', ['run', '--quiet', '--release', '--manifest-path', join(here, 'rust/Cargo.toml')], {
    input: JSON.stringify({
      noteId, passphrase: io.passphrase, markdown: stored, agentUid: agent.uid,
      grant: JSON.parse(readFileSync(io.grantFile, 'utf8')), agentKey: readFileSync(join(tmp, 'agent.key'), 'utf8'),
    }),
  })
  check('Rust reads the same bytes by passphrase and by grant', rust === expected)

  // Operator view, with a plaintext control so a blind detector cannot pass.
  const phrases = [secret.title, 'Marta leaves on', '#layoffs', 'approved it', 'call the lawyer', io.passphrase]
  const dump = await operatorDump()
  const mine = dump.filter((line) => line.includes(noteId)).join('\n')
  check(`operator dump (${dump.length} documents) holds no secret phrase`, leaks(dump.join('\n'), phrases).length === 0)
  check('requests sent by device A hold no secret phrase', leaks(readFileSync(io.wireFile, 'utf8'), phrases).length === 0)
  const encoded = [0, 1, 2].map((pad) => Buffer.from(`${'.'.repeat(pad)}${phrases.join(' ')} end`).toString('base64'))
  check('control: the search finds every phrase as text and in base64', phrases.every((p) => leaks(p, [p]).length > 0 && encoded.every((text) => leaks(text, [p]).length > 0)))
  await ownerStore.createMany([
    { collection: 'notes', id: `${noteId}-control`, fields: { ownerId: owner.uid, folderId: null, aclSource: 'own', memberIds: [owner.uid], roles: { [owner.uid]: 'owner' }, access: 'restricted', title: secret.title, version: 1 }, transforms: [{ fieldPath: 'createdAt' }, { fieldPath: 'updatedAt' }] },
    { collection: `notes/${noteId}-control/body`, id: 'main', fields: { markdown: 'x', bytes: 1, version: 1 }, transforms: [{ fieldPath: 'updatedAt' }] },
  ])
  check('control: the same search does find a plaintext note', leaks((await operatorDump()).join('\n'), [secret.title]).length > 0)
  console.log('\nWhat the operator still sees for this note (note document):')
  const noteLine = mine.split('\n').find((line) => line.startsWith(`notes/${noteId} `))
  console.log(`  ${Object.keys(JSON.parse(noteLine.slice(noteLine.indexOf(' ') + 1))).sort().join(', ')}`)

  // Limits that today's validators impose on ciphertext.
  const sealedLength = (bytes) => 5 + Math.ceil((bytes + 30) / 3) * 4
  const bodyError = (length) => validBody({ markdown: 'x'.repeat(length), maxChars: 600_000 }) ?? 'accepted'
  console.log('\nLimits of the current proxy on ciphertext (header excluded):')
  console.log(`  300-char ASCII title  -> ${sealedLength(300) - 5} chars -> ${validBody({ markdown: '', title: 'x'.repeat(sealedLength(300) - 5) })}`)
  console.log(`  250,000 B body, no gzip  -> ${sealedLength(250_000)} chars -> ${bodyError(sealedLength(250_000))}`)
  console.log(`  600,000 B canvas, no gzip -> ${sealedLength(600_000)} chars -> ${bodyError(sealedLength(600_000))}`)
  console.log('\nStored size against plaintext, real Markdown from this repo:')
  for (const file of corpusFiles) {
    const plain = readFileSync(join(root, file))
    const zipped = sealedLength(gzipSync(plain).length)
    console.log(`  ${file.padEnd(30)} ${String(plain.length).padStart(6)} B  no gzip ${(sealedLength(plain.length) / plain.length).toFixed(2)}x  gzip ${(zipped / plain.length).toFixed(2)}x`)
  }
  console.log('\nClient CPU in the browser, median ms:')
  for (const [label, ms] of Object.entries(result.ms)) console.log(`  ${label.padEnd(48)} ${ms}`)

  // Side finding, unrelated to encryption: `validBody` in the rules has no `chars`.
  // The control note's body was only ever written directly, so it isolates that field.
  const directWrite = (id) =>
    ownerStore
      .patch(`notes/${id}/body`, 'main', { markdown: 'y' }, { transforms: [{ fieldPath: 'updatedAt' }] })
      .then(() => 'accepted', (error) => `rejected (${error.status ?? error.message})`)
  console.log('\nSide finding: direct owner write to body/main under the current rules')
  console.log(`  body never saved by the proxy -> ${await directWrite(`${noteId}-control`)}`)
  console.log(`  body last saved by the proxy  -> ${await directWrite(noteId)}`)
} finally {
  children.forEach((child) => child.kill())
  await new Promise((done) => setTimeout(done, 500))
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failures.length ? `\n${failures.length} claim(s) failed` : '\nAll claims hold')
process.exit(failures.length ? 1 : 0)
