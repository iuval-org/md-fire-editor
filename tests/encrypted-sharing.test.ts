import { describe, expect, it } from 'vitest'
import {
  createMemoryPinStore,
  encodeShareLink,
  FolderKeyring,
  generateAccountKeyPair,
  grantFolderKey,
  openFolderGrant,
  parseShareLinkKey,
  PublicKeyChangedError,
  publicKeyFingerprint,
  rekeyNoteForMove,
  rotateFolderKey,
  sealWithFolderEpoch,
  unwrapAccountPrivateKey,
  verifyMemberPublicKey,
  wrapAccountPrivateKey,
} from '../src/lib/encryptedSharing'
import { openNoteBody, openNoteKey, openNoteMeta, sealNoteBody, sealNoteMeta } from '../src/lib/encryptedNotes'
import { aesKey, open, randomKey, toB64 } from '../src/lib/fmd1'

const utf8Decode = new TextDecoder('utf-8', { fatal: true })

describe('encrypted folder sharing', () => {
  it('generates, wraps, unwraps account key pairs and computes stable fingerprints', async () => {
    const umk = await aesKey(randomKey())
    const pair = await generateAccountKeyPair()
    const pubB64 = toB64(pair.publicKey)
    const wrappedPriv = await wrapAccountPrivateKey(umk, pair.privateKey)
    const restored = await unwrapAccountPrivateKey(umk, pubB64, wrappedPriv)

    expect(toB64(restored.publicKey)).toBe(pubB64)
    expect(toB64(restored.privateKey)).toBe(toB64(pair.privateKey))

    const fp1 = await publicKeyFingerprint(pubB64)
    const fp2 = await publicKeyFingerprint(pubB64)
    expect(fp1).toBe(fp2)
    expect(fp1).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){5}$/)
  })

  it('pins the first seen public key and warns before any grant when it changes', async () => {
    const pins = createMemoryPinStore()
    const bobOriginal = await generateAccountKeyPair()
    const bobSwapped = await generateAccountKeyPair()
    const bobPub1 = toB64(bobOriginal.publicKey)
    const bobPub2 = toB64(bobSwapped.publicKey)

    // Missing key reports missing
    expect(await verifyMemberPublicKey('bob', null, pins)).toEqual({ status: 'missing' })

    // First use is TOFU
    const firstCheck = await verifyMemberPublicKey('bob', bobPub1, pins)
    expect(firstCheck.status).toBe('trusted-first-use')

    // First grant pins the key
    const fkRaw = randomKey()
    const grant1 = await grantFolderKey(fkRaw, 'folder-1', 1, 'bob', bobPub1, pins)
    expect(grant1.epoch).toBe(1)
    expect(await verifyMemberPublicKey('bob', bobPub1, pins)).toMatchObject({ status: 'verified' })

    // Swapped key warns and blocks any grant until explicitly allowed
    const swappedCheck = await verifyMemberPublicKey('bob', bobPub2, pins)
    expect(swappedCheck.status).toBe('changed')
    if (swappedCheck.status === 'changed') {
      expect(swappedCheck.pinnedFingerprint).not.toBe(swappedCheck.fingerprint)
    }

    await expect(
      grantFolderKey(fkRaw, 'folder-1', 2, 'bob', bobPub2, pins)
    ).rejects.toBeInstanceOf(PublicKeyChangedError)

    // Explicitly accepting the new key updates the pin and succeeds
    const grant2 = await grantFolderKey(fkRaw, 'folder-1', 2, 'bob', bobPub2, pins, {
      allowChangedKey: true,
    })
    expect(grant2.epoch).toBe(2)
    expect(await verifyMemberPublicKey('bob', bobPub2, pins)).toMatchObject({ status: 'verified' })
  })

  it('rotates on unshare so removed member cannot open subsequent ciphertext', async () => {
    const pins = createMemoryPinStore()
    const aliceUmk = await aesKey(randomKey())
    const bobKeys = await generateAccountKeyPair()
    const carolKeys = await generateAccountKeyPair()
    const bobPub = toB64(bobKeys.publicKey)
    const carolPub = toB64(carolKeys.publicKey)

    // Epoch 1: shared with Bob and Carol
    const fk1Raw = randomKey()
    const fk1 = await aesKey(fk1Raw)
    const bobGrant1 = await grantFolderKey(fk1Raw, 'shared-f', 1, 'bob', bobPub, pins)
    const carolGrant1 = await grantFolderKey(fk1Raw, 'shared-f', 1, 'carol', carolPub, pins)

    const bobOpened1 = await openFolderGrant(bobKeys, 'shared-f', bobGrant1)
    const carolOpened1 = await openFolderGrant(carolKeys, 'shared-f', carolGrant1)

    const preUnshareCipher = await sealWithFolderEpoch(
      fk1,
      'shared-f',
      1,
      'shared-f/msg',
      'written before unshare'
    )
    expect(utf8Decode.decode((await open(bobOpened1.fk, preUnshareCipher, { slot: 'shared-f/msg', noteVersion: 0 })).plaintext)).toBe(
      'written before unshare'
    )

    // Unshare Bob: rotate to epoch 2, granting only to Carol
    const rotation = await rotateFolderKey(
      'shared-f',
      1,
      'Shared Project',
      aliceUmk,
      [{ uid: 'carol', publicKey: carolPub }],
      pins
    )
    expect(rotation.epoch).toBe(2)
    expect(rotation.grants).toHaveLength(1)
    expect(rotation.grants[0].memberId).toBe('carol')

    const postUnshareCipher = await sealWithFolderEpoch(
      rotation.fk,
      'shared-f',
      2,
      'shared-f/msg',
      'written after bob was removed'
    )

    // Bob's epoch 1 key CANNOT open text written after unshare even given the ciphertext
    await expect(
      open(bobOpened1.fk, postUnshareCipher, { slot: 'shared-f/msg', noteVersion: 0 })
    ).rejects.toThrow()

    // Carol opens both pre- and post-unshare ciphertext cleanly
    const carolOpened2 = await openFolderGrant(carolKeys, 'shared-f', rotation.grants[0])
    const carolRing = new FolderKeyring()
    carolRing.add(1, carolOpened1.fk)
    carolRing.add(2, carolOpened2.fk)

    expect(
      utf8Decode.decode((await carolRing.openEnvelope(preUnshareCipher, 'shared-f/msg')).plaintext)
    ).toBe('written before unshare')
    expect(
      utf8Decode.decode((await carolRing.openEnvelope(postUnshareCipher, 'shared-f/msg')).plaintext)
    ).toBe('written after bob was removed')
  })

  it('preserves edits written under the old epoch during a rotation', async () => {
    const aliceUmk = await aesKey(randomKey())
    const fk1Raw = randomKey()
    const fk1 = await aesKey(fk1Raw)
    const rotation = await rotateFolderKey('f-rot', 1, 'Team Notes', aliceUmk, [])

    const ring = new FolderKeyring()
    ring.add(1, fk1)
    ring.add(rotation.epoch, rotation.fk)

    // Concurrent edit arrives still sealed with epoch 1 after rotation to epoch 2
    const concurrentOldEpoch = await sealWithFolderEpoch(
      fk1,
      'f-rot',
      1,
      'f-rot/update',
      'concurrent edit during rotation'
    )
    const newEpochEdit = await sealWithFolderEpoch(
      rotation.fk,
      'f-rot',
      rotation.epoch,
      'f-rot/update',
      'edit on new epoch'
    )

    expect(
      utf8Decode.decode((await ring.openEnvelope(concurrentOldEpoch, 'f-rot/update')).plaintext)
    ).toBe('concurrent edit during rotation')
    expect(
      utf8Decode.decode((await ring.openEnvelope(newEpochEdit, 'f-rot/update')).plaintext)
    ).toBe('edit on new epoch')
  })

  it('creates a new note key and re-encrypts body when moving out of a shared folder', async () => {
    const aliceUmk = await aesKey(randomKey())
    const oldCk = await aesKey(randomKey())
    const oldMeta = await sealNoteMeta(oldCk, 'n-move', { title: 'Private Soon', tags: ['draft'] }, 1)
    const oldBody = await sealNoteBody(oldCk, 'n-move', 'Move me out of shared folder', 1)

    // Verify former member can read before move
    expect(await openNoteBody(oldCk, 'n-move', oldBody)).toBe('Move me out of shared folder')
    expect(await openNoteMeta(oldCk, 'n-move', oldMeta)).toEqual({
      title: 'Private Soon',
      tags: ['draft'],
    })

    // Move out of shared folder to Alice's private root (wrapped under Alice's UMK)
    const moved = await rekeyNoteForMove({
      noteId: 'n-move',
      meta: { title: 'Private Soon', tags: ['draft'] },
      bodyMarkdown: 'Move me out of shared folder',
      wrapperKey: aliceUmk,
      wrapperKeyId: 'umk',
      nextNoteEpoch: 2,
    })

    // Old CK held by former members cannot open the re-encrypted metadata or body
    await expect(openNoteMeta(oldCk, 'n-move', moved.encryptedMeta)).rejects.toThrow()
    await expect(openNoteBody(oldCk, 'n-move', moved.encryptedBody)).rejects.toThrow()

    // Owner unwraps the new CK from UMK and opens both cleanly
    const reopenedCk = await openNoteKey(aliceUmk, 'n-move', moved.encryptedKey)
    expect(await openNoteMeta(reopenedCk, 'n-move', moved.encryptedMeta)).toEqual({
      title: 'Private Soon',
      tags: ['draft'],
    })
    expect(await openNoteBody(reopenedCk, 'n-move', moved.encryptedBody)).toBe(
      'Move me out of shared folder'
    )
  })

  it('encodes share link keys strictly in the URL fragment', () => {
    const key = randomKey()
    const url = encodeShareLink('https://firemd.app', 'note-123', key)
    const parsed = new URL(url)

    // Server-visible path and query never carry the key
    expect(parsed.pathname).toBe('/')
    expect(parsed.searchParams.get('note')).toBe('note-123')
    expect(parsed.search).not.toContain('k=')

    // Fragment round-trips exact 32-byte key
    expect(parsed.hash.startsWith('#k=')).toBe(true)
    const extracted = parseShareLinkKey(parsed.hash)
    expect(extracted).not.toBeNull()
    expect(toB64(extracted!)).toBe(toB64(key))

    // Malformed / short keys are rejected
    expect(parseShareLinkKey('')).toBeNull()
    expect(parseShareLinkKey('#other=1')).toBeNull()
    expect(parseShareLinkKey('#k=AAAA')).toBeNull()
  })
})
