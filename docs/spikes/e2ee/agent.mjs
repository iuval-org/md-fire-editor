// Headless agent: its own identity and P-256 key, no passphrase. Uses node:crypto
// only, so it is an independent reader and writer of the envelope.
//   node agent.mjs keygen   prints the public key, stores the private one (0600)
//   node agent.mjs edit     reads, patches and writes the note through the proxy
import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import { RestStore } from '../../../agent/firestore-rest.mjs'

const ecdh = createECDH('prime256v1')
if (process.argv[2] === 'keygen') {
  const publicKey = ecdh.generateKeys()
  writeFileSync(process.env.SPIKE_AGENT_KEY, ecdh.getPrivateKey('base64'), { mode: 0o600 })
  process.stdout.write(publicKey.toString('base64'))
  process.exit(0)
}

const io = JSON.parse(readFileSync(process.env.SPIKE_IO, 'utf8'))
const { project, proxy, agent, noteId } = io
const b64 = (text) => Buffer.from(text, 'base64')
const aad = (head, context) => Buffer.concat([head, Buffer.from(`fmd1\n${context}`)])

function open(key, bytes, context) {
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(2, 14))
  cipher.setAAD(aad(bytes.subarray(0, 2), context))
  cipher.setAuthTag(bytes.subarray(-16))
  const plain = Buffer.concat([cipher.update(bytes.subarray(14, -16)), cipher.final()])
  return bytes[1] & 1 ? gunzipSync(plain) : plain
}
function seal(key, plain, context) {
  const head = Buffer.from([1, 1])
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(aad(head, context))
  return Buffer.concat([head, nonce, cipher.update(gzipSync(plain)), cipher.final(), cipher.getAuthTag()])
}

const grant = JSON.parse(readFileSync(io.grantFile, 'utf8'))
ecdh.setPrivateKey(readFileSync(process.env.SPIKE_AGENT_KEY, 'utf8'), 'base64')
const salt = Buffer.concat([b64(grant.epk), ecdh.getPublicKey()])
const kek = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(b64(grant.epk)), salt, 'fmd1 grant', 32))
const ck = open(kek, b64(grant.ck), `grant/${noteId}/${agent.uid}`)

const store = new RestStore({ projectId: project, token: agent.token })
const stored = (await store.get(`notes/${noteId}/body`, 'main')).data
const [, header, data] = stored.markdown.split(':')
const text = open(ck, b64(data), `${noteId}/body`).toString('utf8')
console.log(`G  agent read ${text.length} chars with a granted key and no passphrase`)

const next = `${text}\n${io.secret.agentLine}\n`
const markdown = `fmd1:${header}:${seal(ck, Buffer.from(next), `${noteId}/body`).toString('base64')}`
const response = await fetch(`${proxy}/v1/notes/${noteId}/body`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${agent.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    opId: randomUUID().replace(/-/g, ''),
    body: { markdown, version: stored.version + 1, expectedVersion: stored.version, maxChars: 600_000 },
  }),
})
if (!response.ok) throw new Error(`agent write: ${response.status} ${await response.text()}`)
console.log('G  agent appended a line and wrote it back through the proxy with expectedVersion')
