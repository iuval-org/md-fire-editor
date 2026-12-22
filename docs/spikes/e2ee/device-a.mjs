// Device A: creates the note and is the only process that starts with plaintext.
// Writes through the running proxy with a real ID token; the note document is
// created directly under firestore.rules, as `createNote` does today.
import { readFileSync, writeFileSync } from 'node:fs'
import * as Y from 'yjs'
import { RestStore } from '../../../agent/firestore-rest.mjs'
import { aesKey, fromB64, grantTo, packBody, passphraseKey, PBKDF2_ITERATIONS, randomKey, seal, toB64 } from './envelope.mjs'

const io = JSON.parse(readFileSync(process.env.SPIKE_IO, 'utf8'))
const { project, proxy, owner, agent, noteId, passphrase, secret } = io
const store = new RestStore({ projectId: project, token: owner.token })
const utf8 = new TextEncoder()
const wire = []

async function post(path, body) {
  const raw = JSON.stringify(body)
  wire.push(raw)
  const response = await fetch(`${proxy}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
    body: raw,
  })
  const receipt = await response.json()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(receipt)}`)
  return receipt
}
const opId = () => crypto.randomUUID().replace(/-/g, '')

// Keys: account master key (UMK) wrapped by the passphrase, note key (CK) wrapped by the UMK.
const umk = randomKey()
const ck = randomKey()
const salt = crypto.getRandomValues(new Uint8Array(16))
const header = {
  it: PBKDF2_ITERATIONS,
  salt: toB64(salt),
  umk: toB64(await seal(await passphraseKey(passphrase, salt), umk, 'wrap/umk')),
  ck: toB64(await seal(await aesKey(umk), ck, `wrap/ck/${noteId}`)),
}
const key = await aesKey(ck)
const body = (markdown) =>
  seal(key, utf8.encode(markdown), `${noteId}/body`, { gzip: true }).then((bytes) => packBody(header, bytes))

// 1. Note document, straight to Firestore under the current rules. Title is ciphertext.
const title = toB64(await seal(key, utf8.encode(secret.title), `${noteId}/title`))
const empty = await body('')
const note = {
  ownerId: owner.uid, folderId: null, aclSource: 'own', memberIds: [owner.uid],
  roles: { [owner.uid]: 'owner' }, access: 'restricted', title, markdownBytes: empty.length, tags: [], version: 1,
}
wire.push(JSON.stringify([note, empty]))
await store.createMany([
  { collection: 'notes', id: noteId, fields: note, transforms: [{ fieldPath: 'createdAt' }, { fieldPath: 'updatedAt' }] },
  { collection: `notes/${noteId}/body`, id: 'main', fields: { markdown: empty, bytes: empty.length, version: 1 }, transforms: [{ fieldPath: 'updatedAt' }] },
])
console.log(`A  note created under firestore.rules, title stored as ${title.length} chars of ciphertext`)

// 2. Body through the proxy.
const markdown = await body(secret.markdown)
const receipt = await post(`/v1/notes/${noteId}/body`, { opId: opId(), body: { markdown, version: 2, maxChars: 600_000 } })
console.log(`A  body saved by the proxy: ok=${receipt.ok} state=${receipt.state} opsUsed=${receipt.allowance.opsUsed}`)

// 3. Yjs blocks through the proxy: two get compacted by this client, one stays as tail.
const doc = new Y.Doc()
const updates = []
doc.on('update', (update) => updates.push(update))
for (const text of secret.typed) doc.getText('t').insert(doc.getText('t').length, text)
const ids = []
const snapshotDoc = new Y.Doc()
for (const [i, update] of updates.entries()) {
  const sealed = await seal(key, update, `${noteId}/update`)
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', sealed)).toString('hex').slice(0, 12)
  const block = { v: 1, jid: i + 1, hash: digest, bytes: sealed.length, data: toB64(sealed), clientId: doc.clientID }
  ids.push((await post(`/v1/notes/${noteId}/blocks`, { opId: opId(), block })).id)
  if (i < 2) Y.applyUpdate(snapshotDoc, update)
}
const snapshot = await seal(key, Y.encodeStateAsUpdate(snapshotDoc), `${noteId}/snapshot`)
await post(`/v1/notes/${noteId}/compact`, {
  opId: opId(),
  compact: {
    blockIds: ids.slice(0, 2),
    // Nobody reads `stateVector`; an empty one satisfies the validator and leaks nothing.
    manifest: { epoch: 1, snapshot: toB64(snapshot), stateVector: 'AA==', jid: 2, bytes: snapshot.length, clientId: doc.clientID },
  },
})
console.log(`A  ${ids.length} encrypted blocks written, 2 folded into an encrypted snapshot the server cannot read`)

// 4. Grant: the agent becomes a member, and gets the CK wrapped to its public key.
await store.patch('notes', noteId, {
  memberIds: [owner.uid, agent.uid], roles: { [owner.uid]: 'owner', [agent.uid]: 'editor' },
}, { transforms: [{ fieldPath: 'updatedAt' }] })
const grant = await grantTo(fromB64(agent.publicKey), ck, `grant/${noteId}/${agent.uid}`)
writeFileSync(io.grantFile, JSON.stringify({ ...grant, header }))
writeFileSync(io.wireFile, wire.join('\n'))
console.log('A  content key granted to the agent public key (delivered over loopback, not Firestore)')
