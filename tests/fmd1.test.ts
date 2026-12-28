import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as webFmd1 from '../src/lib/fmd1'
import * as nodeFmd1 from '../agent/fmd1.mjs'

interface Fixture {
  version: number
  passphrase: string
  passphraseNormalized: string
  recoveryKey: string
  umk: string
  ck: string
  keyId: string
  noteId: string
  noteVersion: number
  slot: string
  plaintext: string
  keyring: webFmd1.Keyring
  envelopePlain: string
  envelopeGzip: string
  recipient: {
    uid: string
    publicKey: string
    privateKey: string
  }
  grant: webFmd1.Grant
}

const fixturePath = resolve(import.meta.dirname, 'fixtures/fmd1.json')
const f: Fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
const utf8 = new TextEncoder()
const plainBytes = utf8.encode(f.plaintext)
const ckRaw = webFmd1.fromB64(f.ck)
const umkRaw = webFmd1.fromB64(f.umk)
const recoveryKeyRaw = webFmd1.fromB64(f.recoveryKey)
const recipientPub = webFmd1.fromB64(f.recipient.publicKey)
const recipientPriv = webFmd1.fromB64(f.recipient.privateKey)
const grantSlot = `grant/${f.noteId}/${f.recipient.uid}`

describe('fmd1 web (WebCrypto)', () => {
  it('reads the shared fixture and rejects tampering, wrong slot, wrong version, and wrong key', async () => {
    expect(webFmd1.normalizePassphrase(f.passphrase)).toBe(f.passphraseNormalized)

    const ck = await webFmd1.aesKey(ckRaw)
    const envPlain = webFmd1.fromB64(f.envelopePlain)
    const envGzip = webFmd1.fromB64(f.envelopeGzip)

    expect(webFmd1.peekKeyId(envPlain)).toBe(f.keyId)
    expect(webFmd1.peekKeyId(envGzip)).toBe(f.keyId)

    const openedPlain = await webFmd1.open(ck, envPlain, { slot: f.slot, noteVersion: f.noteVersion })
    expect(openedPlain.keyId).toBe(f.keyId)
    expect(new TextDecoder().decode(openedPlain.plaintext)).toBe(f.plaintext)

    const openedGzip = await webFmd1.open(ck, envGzip, { slot: f.slot, noteVersion: f.noteVersion })
    expect(openedGzip.keyId).toBe(f.keyId)
    expect(new TextDecoder().decode(openedGzip.plaintext)).toBe(f.plaintext)

    const tampered = envPlain.slice()
    tampered[tampered.length - 1] ^= 0x01
    await expect(webFmd1.open(ck, tampered, { slot: f.slot, noteVersion: f.noteVersion })).rejects.toThrow()
    await expect(webFmd1.open(ck, envPlain, { slot: 'other/body', noteVersion: f.noteVersion })).rejects.toThrow()
    await expect(webFmd1.open(ck, envPlain, { slot: f.slot, noteVersion: f.noteVersion + 1 })).rejects.toThrow()

    const wrongKeyRaw = ckRaw.slice()
    wrongKeyRaw[0] ^= 0xff
    const wrongKey = await webFmd1.aesKey(wrongKeyRaw)
    await expect(webFmd1.open(wrongKey, envPlain, { slot: f.slot, noteVersion: f.noteVersion })).rejects.toThrow()
  })

  it('unlocks the shared keyring by passphrase (NFKC) and recovery key, and opens P-256 grants', async () => {
    expect(f.keyring.kdf.iterations).toBe(webFmd1.PBKDF2_ITERATIONS)

    const fromRaw = await webFmd1.unlockKeyringWithPassphrase(f.keyring, f.passphrase)
    expect(fromRaw).toEqual(umkRaw)
    const fromNorm = await webFmd1.unlockKeyringWithPassphrase(f.keyring, f.passphraseNormalized)
    expect(fromNorm).toEqual(umkRaw)
    await expect(webFmd1.unlockKeyringWithPassphrase(f.keyring, 'wrong passphrase')).rejects.toThrow()

    const fromRec = await webFmd1.unlockKeyringWithRecoveryKey(f.keyring, recoveryKeyRaw)
    expect(fromRec).toEqual(umkRaw)

    const granted = await webFmd1.openGrant({ publicKey: recipientPub, privateKey: recipientPriv }, f.grant, grantSlot)
    expect(granted.keyId).toBe(f.keyId)
    expect(granted.plaintext).toEqual(ckRaw)
    await expect(
      webFmd1.openGrant({ publicKey: recipientPub, privateKey: recipientPriv }, f.grant, 'grant/other/agent')
    ).rejects.toThrow()
  })

  it('writes envelopes, keyrings, and grants that Node reads back', async () => {
    const ck = await webFmd1.aesKey(ckRaw)
    const sealedPlain = await webFmd1.seal(ck, plainBytes, {
      keyId: f.keyId,
      slot: f.slot,
      noteVersion: f.noteVersion,
      gzip: false,
    })
    const sealedGzip = await webFmd1.seal(ck, plainBytes, {
      keyId: f.keyId,
      slot: f.slot,
      noteVersion: f.noteVersion,
      gzip: true,
    })
    expect(nodeFmd1.open(ckRaw, sealedPlain, { slot: f.slot, noteVersion: f.noteVersion }).plaintext).toEqual(plainBytes)
    expect(nodeFmd1.open(ckRaw, sealedGzip, { slot: f.slot, noteVersion: f.noteVersion }).plaintext).toEqual(plainBytes)

    const { keyring } = await webFmd1.createKeyring(f.passphrase, recoveryKeyRaw, umkRaw, { iterations: 1000 })
    expect(nodeFmd1.unlockKeyringWithPassphrase(keyring, f.passphrase)).toEqual(umkRaw)
    expect(nodeFmd1.unlockKeyringWithRecoveryKey(keyring, recoveryKeyRaw)).toEqual(umkRaw)

    const grant = await webFmd1.grantTo(recipientPub, ckRaw, { keyId: f.keyId, slot: grantSlot })
    expect(nodeFmd1.openGrant({ publicKey: recipientPub, privateKey: recipientPriv }, grant, grantSlot).plaintext).toEqual(
      ckRaw
    )
  })
})

describe('fmd1 Node (node:crypto)', () => {
  it('reads the shared fixture and rejects tampering, wrong slot, wrong version, and wrong key', () => {
    expect(nodeFmd1.normalizePassphrase(f.passphrase)).toBe(f.passphraseNormalized)

    const envPlain = nodeFmd1.fromB64(f.envelopePlain)
    const envGzip = nodeFmd1.fromB64(f.envelopeGzip)

    expect(nodeFmd1.open(ckRaw, envPlain, { slot: f.slot, noteVersion: f.noteVersion }).plaintext).toEqual(plainBytes)
    expect(nodeFmd1.open(ckRaw, envGzip, { slot: f.slot, noteVersion: f.noteVersion }).plaintext).toEqual(plainBytes)

    const tampered = envPlain.slice()
    tampered[tampered.length - 1] ^= 0x01
    expect(() => nodeFmd1.open(ckRaw, tampered, { slot: f.slot, noteVersion: f.noteVersion })).toThrow()
    expect(() => nodeFmd1.open(ckRaw, envPlain, { slot: 'other/body', noteVersion: f.noteVersion })).toThrow()
    expect(() => nodeFmd1.open(ckRaw, envPlain, { slot: f.slot, noteVersion: f.noteVersion + 1 })).toThrow()

    const wrongKeyRaw = ckRaw.slice()
    wrongKeyRaw[0] ^= 0xff
    expect(() => nodeFmd1.open(wrongKeyRaw, envPlain, { slot: f.slot, noteVersion: f.noteVersion })).toThrow()
  })

  it('writes envelopes, keyrings, and grants that WebCrypto reads back', async () => {
    const ck = await webFmd1.aesKey(ckRaw)
    const sealedGzip = nodeFmd1.seal(ckRaw, plainBytes, {
      keyId: f.keyId,
      slot: f.slot,
      noteVersion: f.noteVersion,
      gzip: true,
    })
    const opened = await webFmd1.open(ck, sealedGzip, { slot: f.slot, noteVersion: f.noteVersion })
    expect(opened.keyId).toBe(f.keyId)
    expect(opened.plaintext).toEqual(plainBytes)

    const { keyring } = nodeFmd1.createKeyring(f.passphrase, recoveryKeyRaw, umkRaw, { iterations: 1000 })
    expect(await webFmd1.unlockKeyringWithPassphrase(keyring, f.passphrase)).toEqual(umkRaw)
    expect(await webFmd1.unlockKeyringWithRecoveryKey(keyring, recoveryKeyRaw)).toEqual(umkRaw)

    const grant = nodeFmd1.grantTo(recipientPub, ckRaw, { keyId: f.keyId, slot: grantSlot })
    const openedGrant = await webFmd1.openGrant({ publicKey: recipientPub, privateKey: recipientPriv }, grant, grantSlot)
    expect(openedGrant.plaintext).toEqual(ckRaw)
  })
})
