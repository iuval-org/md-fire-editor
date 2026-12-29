import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore'
import { rootPatch } from '../src/lib/notes'

const PROJECT_ID = 'demo-firemd'
const OWNER = 'owner-uid'
const EDITOR = 'editor-uid'
const VIEWER = 'viewer-uid'
const STRANGER = 'stranger-uid'

let env: RulesTestEnvironment

const ts = () => new Date()

function noteDoc(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: OWNER,
    folderId: null,
    aclSource: 'own',
    memberIds: [OWNER],
    roles: { [OWNER]: 'owner' },
    access: 'restricted',
    title: 'Note',
    markdown: '# hello',
    version: 1,
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  }
}

function folderDoc(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: OWNER,
    name: 'Carpeta',
    memberIds: [OWNER],
    roles: { [OWNER]: 'owner' },
    access: 'restricted',
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  }
}

function db(uid?: string) {
  return uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore()
}

/** The agent CLI: signed in, but via the anonymous provider. */
function anonDb(uid: string) {
  return env
    .authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } })
    .firestore()
}

async function seedNote(id: string, overrides: Record<string, unknown> = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'notes', id), noteDoc(overrides))
  })
}

async function seedFolder(id: string, overrides: Record<string, unknown> = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'folders', id), folderDoc(overrides))
  })
}

const everyRole = {
  memberIds: [OWNER, EDITOR, VIEWER],
  roles: { [OWNER]: 'owner', [EDITOR]: 'editor', [VIEWER]: 'viewer' },
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(resolve(__dirname, '..', 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  })
})

afterEach(async () => {
  await env.clearFirestore()
})

afterAll(async () => {
  await env.cleanup()
})

describe('notes: create', () => {
  it('owner creates a root note', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc()))
  })

  it('rejects anonymous create', async () => {
    await assertFails(setDoc(doc(db(), 'notes', 'n1'), noteDoc()))
  })

  it('rejects create from an anonymous session, which anyone can mint with the public key', async () => {
    await assertFails(setDoc(doc(anonDb('agent-uid'), 'notes', 'n1'), noteDoc({ ownerId: 'agent-uid' })))
  })

  it('lets an anonymous agent write content into a note it was granted', async () => {
    // The agent path that has to keep working: an editor of a shared note, not
    // an owner of a new one.
    await seedNote('shared', {
      ownerId: OWNER,
      memberIds: [OWNER, 'agent-uid'],
      roles: { [OWNER]: 'owner', 'agent-uid': 'editor' },
    })
    // What `firemd patch` does: a content-only update, not a new document.
    await assertSucceeds(
      updateDoc(doc(anonDb('agent-uid'), 'notes', 'shared'), {
        title: 'Editada por el agente',
        markdownBytes: 12,
        updatedAt: ts(),
        version: 2,
      })
    )
  })

  it('rejects create with a foreign ownerId', async () => {
    await assertFails(setDoc(doc(db(EDITOR), 'notes', 'n1'), noteDoc()))
  })

  it('rejects a root note that already shares access', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc(everyRole))
    )
  })

  it('rejects an aclSource of folder without a folder', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc({ aclSource: 'folder' }))
    )
  })

  it('rejects oversized markdown', async () => {
    // The rule caps the inline (legacy) body in bytes; the client caps at 250.000
    // characters, which is more bytes once the text has accents.
    await assertFails(setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc({ markdown: 'x'.repeat(600_001) })))
  })

  it('accepts a note whose body lives in its own document', async () => {
    const data = noteDoc({ markdownBytes: 8 })
    delete (data as { markdown?: string }).markdown
    await assertSucceeds(setDoc(doc(db(OWNER), 'notes', 'n1'), data))
  })

  it('rejects unknown fields', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc({ isAdmin: true })))
  })

  describe('canvases', () => {
    it('accepts a canvas note', async () => {
      await assertSucceeds(
        setDoc(doc(db(OWNER), 'notes', 'c1'), noteDoc({ kind: 'canvas', title: 'Mapa POV' }))
      )
    })

    it('rejects a kind nobody understands', async () => {
      await assertFails(setDoc(doc(db(OWNER), 'notes', 'c2'), noteDoc({ kind: 'evil' })))
    })

    it('stores a canvas body up to the 600k-character limit', async () => {
      const firestore = db(OWNER)
      const markdown = JSON.stringify({
        nodes: [{ id: 'a', type: 'text', text: 'x'.repeat(300_000), x: 0, y: 0, width: 10, height: 10 }],
        edges: [],
      })
      await assertSucceeds(
        setDoc(doc(firestore, 'notes', 'c3'), noteDoc({ kind: 'canvas', markdownBytes: markdown.length }))
      )
      await assertSucceeds(
        setDoc(doc(firestore, 'notes', 'c3', 'body', 'main'), {
          markdown,
          bytes: markdown.length,
          version: 1,
          updatedAt: ts(),
        })
      )
    })
  })

  // The client creates a note and its empty body in ONE commit (`createNote`),
  // which is what makes opening a new tab cost a single round trip.
  describe('note and body in one commit', () => {
    const bodyDoc = (overrides: Record<string, unknown> = {}) => ({
      markdown: '',
      bytes: 0,
      version: 1,
      updatedAt: ts(),
      ...overrides,
    })

    it('accepts a root note plus its body', async () => {
      // Exactly what `createNote` writes: one server timestamp for both dates,
      // empty body on the note, text in `body/main`.
      const now = serverTimestamp()
      const firestore = db(OWNER)
      const batch = writeBatch(firestore)
      batch.set(doc(firestore, 'notes', 'n1'), {
        ownerId: OWNER,
        folderId: null,
        aclSource: 'own',
        memberIds: [OWNER],
        roles: { [OWNER]: 'owner' },
        access: 'restricted',
        title: 'Sin título',
        markdownBytes: 0,
        tags: [],
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      batch.set(doc(firestore, 'notes', 'n1', 'body', 'main'), bodyDoc())
      await assertSucceeds(batch.commit())
      const stored = await getDoc(doc(firestore, 'notes', 'n1', 'body', 'main'))
      expect(stored.data()?.markdown).toBe('')
    })

    it('accepts a folder note plus its body', async () => {
      await seedFolder('f1')
      const data = noteDoc({
        folderId: 'f1',
        aclSource: 'folder',
        markdownBytes: 0,
      })
      delete (data as { markdown?: string }).markdown
      const firestore = db(OWNER)
      const batch = writeBatch(firestore)
      batch.set(doc(firestore, 'notes', 'n1'), data)
      batch.set(doc(firestore, 'notes', 'n1', 'body', 'main'), bodyDoc())
      await assertSucceeds(batch.commit())
    })

    it('rejects a body for a note the commit does not create', async () => {
      const firestore = db(OWNER)
      const batch = writeBatch(firestore)
      batch.set(doc(firestore, 'notes', 'n1', 'body', 'main'), bodyDoc())
      await assertFails(batch.commit())
    })

    it('rejects a body batched with a foreign note', async () => {
      const firestore = db(EDITOR)
      const batch = writeBatch(firestore)
      batch.set(doc(firestore, 'notes', 'n1'), noteDoc({ markdownBytes: 0 }))
      batch.set(doc(firestore, 'notes', 'n1', 'body', 'main'), bodyDoc())
      await assertFails(batch.commit())
    })

    it('rejects a body batched with a viewer-visible note', async () => {
      await seedNote('n1', {
        memberIds: [OWNER, VIEWER],
        roles: { [OWNER]: 'owner', [VIEWER]: 'viewer' },
      })
      const firestore = db(VIEWER)
      const batch = writeBatch(firestore)
      batch.set(doc(firestore, 'notes', 'n1', 'body', 'main'), bodyDoc())
      await assertFails(batch.commit())
    })
  })

  describe('note body', () => {
    const bodyDoc = (overrides: Record<string, unknown> = {}) => ({
      markdown: '# hola',
      bytes: 7,
      version: 1,
      updatedAt: ts(),
      ...overrides,
    })

    it('is written and read by a member of the note', async () => {
      await seedNote('n1')
      await assertSucceeds(setDoc(doc(db(OWNER), 'notes', 'n1', 'body', 'main'), bodyDoc()))
      const snap = await getDoc(doc(db(OWNER), 'notes', 'n1', 'body', 'main'))
      expect(snap.data()?.markdown).toBe('# hola')
    })

    it('follows the note ACL', async () => {
      await seedNote('n1', {
        memberIds: [OWNER, EDITOR, VIEWER],
        roles: { [OWNER]: 'owner', [EDITOR]: 'editor', [VIEWER]: 'viewer' },
      })
      await assertSucceeds(setDoc(doc(db(EDITOR), 'notes', 'n1', 'body', 'main'), bodyDoc()))
      await assertFails(setDoc(doc(db(VIEWER), 'notes', 'n1', 'body', 'main'), bodyDoc()))
      await assertFails(setDoc(doc(db(STRANGER), 'notes', 'n1', 'body', 'main'), bodyDoc()))
    })

    it('rejects foreign fields and oversized bodies', async () => {
      await seedNote('n1')
      await assertFails(
        setDoc(doc(db(OWNER), 'notes', 'n1', 'body', 'main'), bodyDoc({ isAdmin: true }))
      )
      await assertFails(
        setDoc(doc(db(OWNER), 'notes', 'n1', 'body', 'main'), bodyDoc({ markdown: 'x'.repeat(600_001) }))
      )
      // Only `main` is a valid body document.
      await assertFails(setDoc(doc(db(OWNER), 'notes', 'n1', 'body', 'otro'), bodyDoc()))
    })
  })

  it('rejects invalid access modes', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'notes', 'n1'), noteDoc({ access: 'public' })))
  })

  it('rejects roles that do not match memberIds', async () => {
    await assertFails(
      setDoc(
        doc(db(OWNER), 'notes', 'n1'),
        noteDoc({ memberIds: [OWNER, EDITOR], roles: { [OWNER]: 'owner' } })
      )
    )
  })

  it('caps a document at 5 people, owner included (aligned with Team plan D14/D18)', async () => {
    const fiveIds = [OWNER, EDITOR, VIEWER, 'u4', 'u5']
    const fiveRoles = {
      [OWNER]: 'owner',
      [EDITOR]: 'editor',
      [VIEWER]: 'viewer',
      u4: 'viewer',
      u5: 'viewer',
    }
    // Root docs must be created self-owned, then shared via update.
    await seedNote('n5', {})
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'n5'), { memberIds: fiveIds, roles: fiveRoles, updatedAt: ts() })
    )
    await assertFails(
      updateDoc(doc(db(OWNER), 'notes', 'n5'), {
        memberIds: [...fiveIds, 'u6'],
        roles: { ...fiveRoles, u6: 'viewer' },
        updatedAt: ts(),
      })
    )
    await seedFolder('f5', {})
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'folders', 'f5'), { memberIds: fiveIds, roles: fiveRoles, updatedAt: ts() })
    )
    await assertFails(
      updateDoc(doc(db(OWNER), 'folders', 'f5'), {
        memberIds: [...fiveIds, 'u6'],
        roles: { ...fiveRoles, u6: 'viewer' },
        updatedAt: ts(),
      })
    )
  })
})

describe('documents shared before the 5-person cap', () => {
  const legacyIds = [OWNER, EDITOR, VIEWER, 'u4', 'u5', 'u6', 'u7']
  const aclFor = (ids: string[]) => ({
    memberIds: ids,
    roles: Object.fromEntries(
      ids.map((id) => [id, id === OWNER ? 'owner' : id === EDITOR ? 'editor' : 'viewer'])
    ),
  })
  const legacy = aclFor(legacyIds)

  it('keeps the note editable by its owner and its editors', async () => {
    await seedNote('old', legacy)
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'old'), { title: 'A', updatedAt: ts() }))
    await assertSucceeds(updateDoc(doc(db(EDITOR), 'notes', 'old'), { title: 'B', updatedAt: ts() }))
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'old'), { access: 'link-view', updatedAt: ts() })
    )
    await assertFails(updateDoc(doc(db(VIEWER), 'notes', 'old'), { title: 'C', updatedAt: ts() }))
  })

  for (const kind of ['notes', 'folders'] as const) {
    it(`lets the member list of old ${kind} shrink, never grow or swap`, async () => {
      await (kind === 'notes' ? seedNote('old', legacy) : seedFolder('old', legacy))
      const ref = doc(db(OWNER), kind, 'old')
      const write = (ids: string[]) => updateDoc(ref, { ...aclFor(ids), updatedAt: ts() })

      await assertFails(write([...legacyIds, 'u8']))
      await assertFails(write([...legacyIds.slice(0, 6), 'u8']))
      // Still over the cap, one person fewer.
      await assertSucceeds(write(legacyIds.slice(0, 6)))
      // Who left does not come back while the document is over the cap.
      await assertFails(write(legacyIds))
      await assertSucceeds(write(legacyIds.slice(0, 5)))
      await assertFails(write(legacyIds.slice(0, 6)))
    })
  }

  it('keeps an old folder usable: rename, new notes and notes moved in', async () => {
    await seedFolder('old', legacy)
    await assertSucceeds(updateDoc(doc(db(OWNER), 'folders', 'old'), { name: 'B', updatedAt: ts() }))
    const at = ts()
    await assertSucceeds(
      setDoc(
        doc(db(EDITOR), 'notes', 'fresh'),
        noteDoc({
          ...legacy,
          ownerId: EDITOR,
          folderId: 'old',
          aclSource: 'folder',
          createdAt: at,
          updatedAt: at,
        })
      )
    )
    await seedNote('mine')
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'mine'), {
        ...legacy,
        folderId: 'old',
        aclSource: 'folder',
        updatedAt: ts(),
      })
    )
    // The folder's list is not a way to give a note its own oversized one.
    await seedNote('own')
    await assertFails(
      updateDoc(doc(db(OWNER), 'notes', 'own'), { ...legacy, folderId: 'old', updatedAt: ts() })
    )
  })
})

describe('notes in folders: create inherits the folder ACL', () => {
  it('a folder editor can create a note that mirrors the folder', async () => {
    await seedFolder('f1', everyRole)
    await assertSucceeds(
      setDoc(
        doc(db(EDITOR), 'notes', 'n1'),
        noteDoc({
          ownerId: EDITOR,
          folderId: 'f1',
          aclSource: 'folder',
          ...everyRole,
        })
      )
    )
  })

  it('rejects a note whose ACL differs from its folder', async () => {
    await seedFolder('f1', everyRole)
    await assertFails(
      setDoc(
        doc(db(EDITOR), 'notes', 'n1'),
        noteDoc({
          ownerId: EDITOR,
          folderId: 'f1',
          aclSource: 'folder',
          memberIds: [EDITOR],
          roles: { [EDITOR]: 'owner' },
        })
      )
    )
  })

  it('a viewer cannot create notes inside the folder', async () => {
    await seedFolder('f1', everyRole)
    await assertFails(
      setDoc(
        doc(db(VIEWER), 'notes', 'n1'),
        noteDoc({ ownerId: VIEWER, folderId: 'f1', aclSource: 'folder', ...everyRole })
      )
    )
  })

  it('a stranger cannot create notes inside the folder', async () => {
    await seedFolder('f1', everyRole)
    await assertFails(
      setDoc(
        doc(db(STRANGER), 'notes', 'n1'),
        noteDoc({ ownerId: STRANGER, folderId: 'f1', aclSource: 'folder', ...everyRole })
      )
    )
  })
})

describe('notes: read', () => {
  it('viewer can read', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(getDoc(doc(db(VIEWER), 'notes', 'n1')))
  })

  it('non-member cannot read a restricted note', async () => {
    await seedNote('n1')
    await assertFails(getDoc(doc(db(STRANGER), 'notes', 'n1')))
  })

  it('link-view grants read to any signed-in user', async () => {
    await seedNote('n1', { access: 'link-view' })
    await assertSucceeds(getDoc(doc(db(STRANGER), 'notes', 'n1')))
  })

  it('anonymous cannot read a link-view note', async () => {
    await seedNote('n1', { access: 'link-view' })
    await assertFails(getDoc(doc(db(), 'notes', 'n1')))
  })

  it('member can list own notes with array-contains', async () => {
    await seedNote('n1', everyRole)
    const q = query(collection(db(VIEWER), 'notes'), where('memberIds', 'array-contains', VIEWER))
    await assertSucceeds(getDocs(q))
  })

  it('non-member listing yields no documents', async () => {
    await seedNote('n1')
    const q = query(collection(db(STRANGER), 'notes'), where('memberIds', 'array-contains', STRANGER))
    const snap = await assertSucceeds(getDocs(q))
    expect(snap.size).toBe(0)
  })

  it('broad listing without the ownership constraint is denied', async () => {
    await seedNote('n1')
    await assertFails(getDocs(collection(db(STRANGER), 'notes')))
  })

  it('notes inherited from a link-shared folder are readable by link', async () => {
    await seedFolder('f1', { access: 'link-view' })
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ownerId: OWNER })
    await assertSucceeds(getDoc(doc(db(STRANGER), 'notes', 'n1')))
  })

  it('reading a missing note is denied without an evaluation error', async () => {
    await assertFails(getDoc(doc(db(OWNER), 'notes', 'does-not-exist')))
  })

  it('a note pointing at a deleted folder fails closed', async () => {
    await seedNote('n1', { folderId: 'gone', aclSource: 'folder' })
    await assertFails(getDoc(doc(db(OWNER), 'notes', 'n1')))
  })
})

describe('notes: write permissions', () => {
  it('editor can change content', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { markdown: 'edited', updatedAt: ts() }))
  })

  it('viewer cannot change content', async () => {
    await seedNote('n1', everyRole)
    await assertFails(updateDoc(doc(db(VIEWER), 'notes', 'n1'), { markdown: 'nope', updatedAt: ts() }))
  })

  it('link-view cannot change content', async () => {
    await seedNote('n1', { access: 'link-view' })
    await assertFails(updateDoc(doc(db(STRANGER), 'notes', 'n1'), { markdown: 'nope', updatedAt: ts() }))
  })

  it('link-edit can change content', async () => {
    await seedNote('n1', { access: 'link-edit' })
    await assertSucceeds(updateDoc(doc(db(STRANGER), 'notes', 'n1'), { markdown: 'ok', updatedAt: ts() }))
  })

  it('editor cannot change members', async () => {
    await seedNote('n1', everyRole)
    await assertFails(
      updateDoc(doc(db(EDITOR), 'notes', 'n1'), {
        memberIds: [OWNER, EDITOR, VIEWER, STRANGER],
        roles: { ...everyRole.roles, [STRANGER]: 'editor' },
        updatedAt: ts(),
      })
    )
  })

  it('editor cannot promote a viewer to editor', async () => {
    await seedNote('n1', everyRole)
    await assertFails(
      updateDoc(doc(db(EDITOR), 'notes', 'n1'), {
        roles: { [OWNER]: 'owner', [EDITOR]: 'editor', [VIEWER]: 'editor' },
        updatedAt: ts(),
      })
    )
  })

  it('viewer cannot promote themselves', async () => {
    await seedNote('n1', everyRole)
    await assertFails(
      updateDoc(doc(db(VIEWER), 'notes', 'n1'), {
        roles: { [OWNER]: 'owner', [EDITOR]: 'editor', [VIEWER]: 'editor' },
        updatedAt: ts(),
      })
    )
  })

  it('editor cannot hijack ownership or createdAt', async () => {
    await seedNote('n1', everyRole)
    await assertFails(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { ownerId: EDITOR, updatedAt: ts() }))
    await assertFails(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { createdAt: new Date(0), updatedAt: ts() }))
  })

  it('owner adds a viewer and an editor', async () => {
    await seedNote('n1')
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), {
        memberIds: [OWNER, EDITOR, VIEWER],
        roles: { [OWNER]: 'owner', [EDITOR]: 'editor', [VIEWER]: 'viewer' },
        updatedAt: ts(),
      })
    )
  })

  it('owner can share by read-only link', async () => {
    await seedNote('n1')
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), { access: 'link-view', updatedAt: ts() }))
  })

  it('owner cannot demote themselves', async () => {
    await seedNote('n1')
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'n1'), { roles: { [OWNER]: 'editor' }, updatedAt: ts() }))
  })

  it('removing a member takes effect immediately', async () => {
    await seedNote('n1', everyRole)
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), 'notes', 'n1'), {
        memberIds: [OWNER, VIEWER],
        roles: { [OWNER]: 'owner', [VIEWER]: 'viewer' },
      })
    })
    await assertFails(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { markdown: 'late', updatedAt: ts() }))
  })
})

describe('notes: read-only while in Trash', () => {
  const shared = { ...everyRole, version: 1 }
  const block = {
    v: 1, jid: 1, hash: 'abcdefabcdef', bytes: 3, data: 'AAAA', clientId: 1, createdAt: serverTimestamp(),
  }
  const body = { markdown: 'nuevo', version: 2, updatedAt: serverTimestamp() }

  it.each([OWNER, EDITOR])('refuses content from %s', async (who) => {
    await seedNote('t1', { ...shared, deletedAt: ts() })
    const note = doc(db(who), 'notes', 't1')
    await assertFails(updateDoc(note, { title: 'otro', updatedAt: serverTimestamp() }))
    await assertFails(updateDoc(note, { version: 2, updatedAt: serverTimestamp() }))
    await assertFails(setDoc(doc(note, 'body', 'main'), body))
    await assertFails(addDoc(collection(note, 'updates'), block))
  })

  it('lets only the owner trash and restore, and writes work again after', async () => {
    await seedNote('t2', shared)
    const mine = doc(db(OWNER), 'notes', 't2')
    await assertFails(updateDoc(doc(db(EDITOR), 'notes', 't2'), { deletedAt: serverTimestamp() }))
    await assertSucceeds(updateDoc(mine, { deletedAt: serverTimestamp(), updatedAt: serverTimestamp() }))
    await assertFails(
      updateDoc(doc(db(EDITOR), 'notes', 't2'), { deletedAt: deleteField(), updatedAt: serverTimestamp() })
    )
    await assertSucceeds(updateDoc(mine, { deletedAt: deleteField(), updatedAt: serverTimestamp() }))
    await assertSucceeds(setDoc(doc(db(EDITOR), 'notes', 't2', 'body', 'main'), body))
    await assertSucceeds(addDoc(collection(db(EDITOR), 'notes', 't2', 'updates'), block))
  })

  it('accepts a restore and an edit in one commit', async () => {
    await seedNote('t3', { ...shared, deletedAt: ts() })
    const database = db(OWNER)
    const batch = writeBatch(database)
    batch.update(doc(database, 'notes', 't3'), { deletedAt: deleteField(), title: 'vuelve', updatedAt: serverTimestamp() })
    batch.set(doc(database, 'notes', 't3', 'body', 'main'), body)
    await assertSucceeds(batch.commit())
  })

  it('still lets the owner delete it for good', async () => {
    await seedNote('t4', { ...shared, deletedAt: ts() })
    await assertSucceeds(deleteDoc(doc(db(OWNER), 'notes', 't4')))
  })
})

describe('notes: folder revocation is immediate', () => {
  it('revoking the folder cuts write access without touching the note', async () => {
    await seedFolder('f1', everyRole)
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ...everyRole })

    await assertSucceeds(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { markdown: 'before', updatedAt: ts() }))

    // Owner switches the folder to read-only for editors.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), 'folders', 'f1'), {
        roles: { [OWNER]: 'owner', [EDITOR]: 'viewer', [VIEWER]: 'viewer' },
      })
    })

    await assertSucceeds(getDoc(doc(db(EDITOR), 'notes', 'n1')))
    await assertFails(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { markdown: 'after', updatedAt: ts() }))
  })

  it('any folder writer may resync an inherited note ACL copy', async () => {
    await seedFolder('f1', everyRole)
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ...everyRole })

    // The folder owner widens sharing to link-read.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), 'folders', 'f1'), { access: 'link-view' })
    })

    await assertSucceeds(
      updateDoc(doc(db(EDITOR), 'notes', 'n1'), { access: 'link-view', updatedAt: ts() })
    )
  })

  it('a resync cannot sneak in members the folder does not have', async () => {
    await seedFolder('f1', everyRole)
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ...everyRole })
    await assertFails(
      updateDoc(doc(db(EDITOR), 'notes', 'n1'), {
        memberIds: [OWNER, EDITOR, VIEWER, STRANGER],
        roles: { ...everyRole.roles, [STRANGER]: 'editor' },
        updatedAt: ts(),
      })
    )
  })

  it('a legacy note without aclSource keeps working', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'legacy'), {
        ownerId: OWNER,
        memberIds: [OWNER],
        roles: { [OWNER]: 'owner' },
        access: 'restricted',
        title: 'old',
        markdown: 'old',
        createdAt: ts(),
        updatedAt: ts(),
      })
    })
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'legacy'), { markdown: 'new', updatedAt: ts() }))
  })

  it('a note cannot claim an ACL that its folder does not have', async () => {
    await seedFolder('f1', everyRole)
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ...everyRole })
    await assertFails(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), {
        memberIds: [OWNER],
        roles: { [OWNER]: 'owner' },
        updatedAt: ts(),
      })
    )
  })
})

describe('notes: delete', () => {
  it('owner deletes', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(deleteDoc(doc(db(OWNER), 'notes', 'n1')))
  })

  it('editor and viewer cannot delete', async () => {
    await seedNote('n1', everyRole)
    await assertFails(deleteDoc(doc(db(EDITOR), 'notes', 'n1')))
    await assertFails(deleteDoc(doc(db(VIEWER), 'notes', 'n1')))
  })
})

describe('folders', () => {
  it('owner creates a private folder', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'folders', 'f1'), folderDoc()))
  })

  it('cannot create a folder with inherited ACL or foreign owner', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'folders', 'f1'), folderDoc({ ...everyRole })))
    await assertFails(setDoc(doc(db(EDITOR), 'folders', 'f1'), folderDoc()))
  })

  it('member can read, non-member cannot', async () => {
    await seedFolder('f1', everyRole)
    await assertSucceeds(getDoc(doc(db(VIEWER), 'folders', 'f1')))
    await assertFails(getDoc(doc(db(STRANGER), 'folders', 'f1')))
  })

  it('link-view folder is readable by link, not writable', async () => {
    await seedFolder('f1', { access: 'link-view' })
    await assertSucceeds(getDoc(doc(db(STRANGER), 'folders', 'f1')))
    await assertFails(updateDoc(doc(db(STRANGER), 'folders', 'f1'), { name: 'x', updatedAt: ts() }))
  })

  it('editor can rename but not reshare', async () => {
    await seedFolder('f1', everyRole)
    await assertSucceeds(updateDoc(doc(db(EDITOR), 'folders', 'f1'), { name: 'Nuevo', updatedAt: ts() }))
    await assertFails(
      updateDoc(doc(db(EDITOR), 'folders', 'f1'), {
        memberIds: [OWNER, EDITOR, VIEWER, STRANGER],
        roles: { ...everyRole.roles, [STRANGER]: 'editor' },
        updatedAt: ts(),
      })
    )
    await assertFails(updateDoc(doc(db(EDITOR), 'folders', 'f1'), { access: 'link-edit', updatedAt: ts() }))
  })

  it('viewer cannot rename', async () => {
    await seedFolder('f1', everyRole)
    await assertFails(updateDoc(doc(db(VIEWER), 'folders', 'f1'), { name: 'x', updatedAt: ts() }))
  })

  it('owner shares the folder read-only', async () => {
    await seedFolder('f1', everyRole)
    await assertSucceeds(updateDoc(doc(db(OWNER), 'folders', 'f1'), { access: 'link-view', updatedAt: ts() }))
  })

  it('only an owner deletes the folder', async () => {
    await seedFolder('f1', everyRole)
    await assertFails(deleteDoc(doc(db(EDITOR), 'folders', 'f1')))
    await assertFails(deleteDoc(doc(db(VIEWER), 'folders', 'f1')))
    await assertSucceeds(deleteDoc(doc(db(OWNER), 'folders', 'f1')))
  })

  // The menu offers the actions of an owner to whoever carries the owner role,
  // so the rules have to agree: a co-owner deletes and reshapes the folder like
  // the account that created it.
  it('a co-owner deletes and reshapes the folder', async () => {
    await seedFolder('f1', { memberIds: [OWNER, EDITOR], roles: { [OWNER]: 'owner', [EDITOR]: 'owner' } })
    await assertSucceeds(
      updateDoc(doc(db(EDITOR), 'folders', 'f1'), { access: 'link-view', updatedAt: ts() })
    )
    await assertSucceeds(deleteDoc(doc(db(EDITOR), 'folders', 'f1')))
  })
})

/**
 * The bug behind "Missing or insufficient permissions" when deleting a folder:
 * the app empties the folder by moving its notes to the root, and a note written
 * by somebody else cannot be rewritten by the folder's owner, so the whole
 * delete failed and the folder stayed forever.
 */
describe('folders: emptying a folder that holds other people\'s notes', () => {
  const sharedRoles = { memberIds: [OWNER, EDITOR], roles: { [OWNER]: 'owner', [EDITOR]: 'editor' } }

  /** A note the editor created inside the owner's folder: it inherits the ACL. */
  async function seedEditorNote() {
    await seedFolder('f1', sharedRoles)
    await seedNote('n1', { ownerId: EDITOR, folderId: 'f1', aclSource: 'folder', ...sharedRoles })
  }

  function detach(overrides: Record<string, unknown> = {}) {
    // The patch the app writes, not a copy of it: if `rootPatch` changes shape
    // the rules have to keep accepting it.
    return { ...rootPatch({ ownerId: EDITOR }), updatedAt: ts(), ...overrides }
  }

  it('the folder owner hands the note back to its author', async () => {
    await seedEditorNote()
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), detach()))
  })

  it('a detach cannot widen access', async () => {
    await seedEditorNote()
    await assertFails(
      updateDoc(
        doc(db(OWNER), 'notes', 'n1'),
        detach({ memberIds: [OWNER, EDITOR], roles: { [EDITOR]: 'owner', [OWNER]: 'owner' } })
      )
    )
  })

  it('a detach changes nothing but the ACL', async () => {
    await seedEditorNote()
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'n1'), detach({ title: 'mine now' })))
  })

  it('only a member of the folder may detach', async () => {
    await seedEditorNote()
    await assertFails(updateDoc(doc(db(STRANGER), 'notes', 'n1'), detach()))
  })

  it('a link-editor cannot detach somebody else\'s note', async () => {
    await seedFolder('f1', { access: 'link-edit' })
    await seedNote('n1', {
      ownerId: EDITOR,
      folderId: 'f1',
      aclSource: 'folder',
      memberIds: [],
      roles: {},
      access: 'link-edit',
    })
    await assertFails(updateDoc(doc(db(STRANGER), 'notes', 'n1'), detach()))
  })

  it('the owner can delete the folder once the notes are detached', async () => {
    await seedEditorNote()
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), detach()))
    await assertSucceeds(deleteDoc(doc(db(OWNER), 'folders', 'f1')))
  })
})

/**
 * Deleting a folder starts by reading what has to move: its notes and its
 * subfolders. Those reads were filtered by `folderId`/`parentId` alone, and the
 * rules deny that — `uid() in memberIds` is only provable from an
 * `array-contains` filter, so the delete failed with "Missing or insufficient
 * permissions" before it touched a single note, and the folder could never be
 * removed. The queries now carry the membership constraint and filter the folder
 * in memory; these tests pin both halves of that.
 */
describe('folders: reading what a delete has to move', () => {
  const sharedRoles = { memberIds: [OWNER, EDITOR], roles: { [OWNER]: 'owner', [EDITOR]: 'editor' } }
  const myNotes = (who: string) =>
    query(collection(db(who), 'notes'), where('memberIds', 'array-contains', who))
  const myFolders = (who: string) =>
    query(collection(db(who), 'folders'), where('memberIds', 'array-contains', who))

  async function seedFolderWithNotes() {
    await seedFolder('f1', sharedRoles)
    await seedNote('n1', { folderId: 'f1', aclSource: 'folder', ...sharedRoles })
    await seedNote('n2', {
      ownerId: EDITOR,
      folderId: 'f1',
      aclSource: 'folder',
      ...sharedRoles,
    })
  }

  it('a folder filter on its own is denied', async () => {
    await seedFolderWithNotes()
    const q = query(collection(db(OWNER), 'notes'), where('folderId', '==', 'f1'))
    await assertFails(getDocs(q))
  })

  it('a parent filter on its own is denied', async () => {
    await seedFolder('f1')
    const q = query(collection(db(OWNER), 'folders'), where('parentId', '==', 'f1'))
    await assertFails(getDocs(q))
  })

  it('the owner lists the notes of a folder it owns', async () => {
    await seedFolderWithNotes()
    const snap = await assertSucceeds(getDocs(myNotes(OWNER)))
    expect(snap.docs.filter((d) => d.data().folderId === 'f1')).toHaveLength(2)
  })

  it('the owner lists the subfolders of a folder it owns', async () => {
    await seedFolder('f1')
    await seedFolder('f2', { parentId: 'f1' })
    const snap = await assertSucceeds(getDocs(myFolders(OWNER)))
    expect(snap.docs.filter((d) => d.data().parentId === 'f1')).toHaveLength(1)
  })

  it('a whole delete goes through: detach every note, re-attach the children, drop the folder', async () => {
    await seedFolderWithNotes()
    await seedFolder('f2', { parentId: 'f1' })

    const notes = await assertSucceeds(getDocs(myNotes(OWNER)))
    const inFolder = notes.docs.filter((d) => d.data().folderId === 'f1')
    expect(inFolder).toHaveLength(2)
    for (const docSnap of inFolder) {
      await assertSucceeds(
        updateDoc(docSnap.ref, {
          ...rootPatch({ ownerId: docSnap.data().ownerId }),
          updatedAt: ts(),
        })
      )
    }

    const folders = await assertSucceeds(getDocs(myFolders(OWNER)))
    const children = folders.docs.filter((d) => d.data().parentId === 'f1')
    expect(children).toHaveLength(1)
    await assertSucceeds(updateDoc(children[0].ref, { parentId: null, updatedAt: ts() }))

    await assertSucceeds(deleteDoc(doc(db(OWNER), 'folders', 'f1')))
  })
})

describe('collaboration sub-collections respect roles', () => {
  const block = (overrides: Record<string, unknown> = {}) => ({
    v: 1,
    jid: 1,
    hash: '0123456789ab',
    bytes: 3,
    data: 'AQID',
    clientId: 1,
    createdAt: ts(),
    ...overrides,
  })

  it('editor appends blocks, viewer cannot, both can read', async () => {
    await seedNote('n1', everyRole)
    await assertFails(addDoc(collection(db(VIEWER), 'notes', 'n1', 'updates'), block()))
    await assertSucceeds(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block()))
    await assertSucceeds(getDocs(collection(db(VIEWER), 'notes', 'n1', 'updates')))
  })

  it('rejects a block without a content hash', async () => {
    await seedNote('n1', everyRole)
    const { hash: _hash, ...noHash } = block()
    await assertFails(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), noHash))
  })

  it('rejects a malformed hash', async () => {
    await seedNote('n1', everyRole)
    await assertFails(
      addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block({ hash: 'NOT-A-HASH' }))
    )
  })

  it('rejects an unknown block version', async () => {
    await seedNote('n1', everyRole)
    await assertFails(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block({ v: 2 })))
  })

  it('rejects non-positive jids and oversized blocks', async () => {
    await seedNote('n1', everyRole)
    await assertFails(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block({ jid: 0 })))
    await assertFails(
      addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block({ bytes: 500_001 }))
    )
    await assertFails(
      addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block({ data: 'A'.repeat(620_001) }))
    )
  })

  it('blocks are immutable, editors can prune them', async () => {
    await seedNote('n1', everyRole)
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'n1', 'updates', 'b1'), block())
    })
    await assertFails(
      updateDoc(doc(db(EDITOR), 'notes', 'n1', 'updates', 'b1'), { data: 'BAUG', createdAt: ts() })
    )
    await assertSucceeds(deleteDoc(doc(db(EDITOR), 'notes', 'n1', 'updates', 'b1')))
  })

  it('manifest carries the snapshot and is writable by editors only', async () => {
    await seedNote('n1', everyRole)
    const manifest = {
      epoch: 1,
      snapshot: 'AQID',
      stateVector: 'AQID',
      jid: 12,
      bytes: 3,
      clientId: 1,
      updatedAt: ts(),
    }
    await assertFails(
      setDoc(doc(db(VIEWER), 'notes', 'n1', 'collab', 'manifest'), manifest)
    )
    await assertSucceeds(
      setDoc(doc(db(EDITOR), 'notes', 'n1', 'collab', 'manifest'), manifest)
    )
    await assertFails(
      setDoc(doc(db(EDITOR), 'notes', 'n1', 'collab', 'manifest'), { ...manifest, epoch: 2 })
    )
    await assertFails(
      setDoc(doc(db(EDITOR), 'notes', 'n1', 'collab', 'manifest'), {
        ...manifest,
        snapshot: 'A'.repeat(900_001),
      })
    )
  })

  it('the v1 state document is read-only for readers and deletable for writers', async () => {
    await seedNote('n1', everyRole)
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'n1', 'collab', 'state'), {
        state: 'AQID',
        clientId: 1,
        updatedAt: ts(),
      })
    })
    await assertSucceeds(getDoc(doc(db(VIEWER), 'notes', 'n1', 'collab', 'state')))
    await assertSucceeds(deleteDoc(doc(db(EDITOR), 'notes', 'n1', 'collab', 'state')))
  })

  it('viewers cannot write presence, editors can', async () => {
    await seedNote('n1', everyRole)
    const presence = (uid: string) => ({
      userId: uid,
      clientId: 7,
      name: 'x',
      color: '#fff',
      cursor: 'AQID',
      selection: 'AQID',
      updatedAt: ts(),
    })
    await assertFails(setDoc(doc(db(VIEWER), 'notes', 'n1', 'presence', VIEWER), presence(VIEWER)))
    await assertSucceeds(setDoc(doc(db(EDITOR), 'notes', 'n1', 'presence', EDITOR), presence(EDITOR)))
  })

  it('stranger cannot write blocks on a restricted note', async () => {
    await seedNote('n1')
    await assertFails(addDoc(collection(db(STRANGER), 'notes', 'n1', 'updates'), block()))
  })
})

describe('userIndex', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const hash = sha('ana@b.com')
  const entry = { uid: OWNER, name: 'Ana', updatedAt: ts() }
  /** A signed-in account whose token carries this email. */
  const emailDb = (uid: string, email: string, verified = true) =>
    env.authenticatedContext(uid, { email, email_verified: verified }).firestore()

  it('user can publish their own entry', async () => {
    await assertSucceeds(setDoc(doc(emailDb(OWNER, 'ana@b.com'), 'userIndex', hash), entry))
  })

  it('the entry id follows the lowercased token email', async () => {
    await assertSucceeds(setDoc(doc(emailDb(OWNER, 'Ana@B.com'), 'userIndex', hash), entry))
  })

  it('cannot publish an entry for somebody else', async () => {
    await assertFails(setDoc(doc(emailDb(EDITOR, 'eve@b.com'), 'userIndex', hash), entry))
  })

  it("cannot claim somebody else's address with their own uid", async () => {
    const claim = { ...entry, uid: EDITOR }
    await assertFails(setDoc(doc(emailDb(EDITOR, 'eve@b.com'), 'userIndex', hash), claim))
    await assertFails(setDoc(doc(db(EDITOR), 'userIndex', hash), claim))
    await assertFails(setDoc(doc(anonDb(EDITOR), 'userIndex', hash), claim))
  })

  it("cannot overwrite somebody else's existing entry", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'userIndex', hash), entry)
    })
    const claim = { ...entry, uid: EDITOR }
    await assertFails(setDoc(doc(emailDb(EDITOR, 'eve@b.com'), 'userIndex', hash), claim))
  })

  it('cannot store an email field', async () => {
    const withEmail = { ...entry, email: 'ana@b.com' }
    await assertFails(setDoc(doc(emailDb(OWNER, 'ana@b.com'), 'userIndex', hash), withEmail))
  })

  it('an unverified email cannot publish', async () => {
    await assertFails(setDoc(doc(emailDb(OWNER, 'ana@b.com', false), 'userIndex', hash), entry))
  })

  it('signed-in users cannot read another person entry by id', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'userIndex', hash), entry)
    })
    await assertFails(getDoc(doc(db(STRANGER), 'userIndex', hash)))
  })

  it('the directory cannot be listed', async () => {
    await assertFails(getDocs(collection(db(STRANGER), 'userIndex')))
  })

  it('the id must be a sha256 hex digest', async () => {
    await assertFails(setDoc(doc(emailDb(OWNER, 'ana@b.com'), 'userIndex', 'ana@b.com'), entry))
  })
})

describe('profiles', () => {
  it('any signed-in user can read a profile', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', OWNER), { name: 'Ana', updatedAt: ts() })
    })
    await assertSucceeds(getDoc(doc(db(STRANGER), 'profiles', OWNER)))
  })

  it('a user can only write their own profile', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'profiles', OWNER), { name: 'Ana', updatedAt: ts() }))
    await assertFails(setDoc(doc(db(EDITOR), 'profiles', OWNER), { name: 'Fake', updatedAt: ts() }))
  })

  it('anonymous cannot read profiles', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', OWNER), { name: 'Ana', updatedAt: ts() })
    })
    await assertFails(getDoc(doc(db(), 'profiles', OWNER)))
  })

  // El entitlement del plan mensual (D15) vive en este documento y lo escribe
  // solo el proxy. Si un cliente pudiera crearlo, cambiarlo o borrarlo,
  // regalarse el plan sería un `setDoc`.
  const subscription = {
    status: 'active',
    currentPeriodEnd: '2099-01-01T00:00:00.000Z',
    provider: 'polar',
  }

  it('a client cannot create itself a plan', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'profiles', OWNER), {
        name: 'Ana',
        updatedAt: ts(),
        subscription,
      })
    )
  })

  it('the name update keeps the server-written subscription', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', OWNER), {
        name: 'Ana',
        updatedAt: ts(),
        subscription,
      })
    })
    // Con merge, como escribe `directory.ts`: el campo prohibido viaja igual.
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'profiles', OWNER), { name: 'Ana María', updatedAt: ts() }, { merge: true })
    )
  })

  it('a client cannot change the plan nor wipe it with a full write', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', OWNER), {
        name: 'Ana',
        updatedAt: ts(),
        subscription,
      })
    })
    // Cambiarlo: no.
    await assertFails(
      setDoc(doc(db(OWNER), 'profiles', OWNER), {
        name: 'Ana',
        updatedAt: ts(),
        subscription: { ...subscription, currentPeriodEnd: '2100-01-01T00:00:00.000Z' },
      })
    )
    // Escribir el documento entero sin el campo: tampoco.
    await assertFails(
      setDoc(doc(db(OWNER), 'profiles', OWNER), { name: 'Ana', updatedAt: ts() })
    )
    await assertFails(updateDoc(doc(db(OWNER), 'profiles', OWNER), { subscription: null }))
  })

  it('a client cannot delete a profile that carries a plan', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'profiles', OWNER), {
        name: 'Ana',
        updatedAt: ts(),
        subscription,
      })
    })
    await assertFails(deleteDoc(doc(db(OWNER), 'profiles', OWNER)))
    // El proxy, con el Admin SDK, sí puede: la regla no es un muro del servidor.
    await assertSucceeds(
      env.withSecurityRulesDisabled(async (ctx) => {
        await deleteDoc(doc(ctx.firestore(), 'profiles', OWNER))
      })
    )
  })
})

describe('agents', () => {
  const agentDoc = (overrides: Record<string, unknown> = {}) => ({
    ownerUid: OWNER,
    name: 'MacBook de Ana',
    kind: 'cli',
    version: '0.1.0',
    createdAt: ts(),
    lastSeenAt: ts(),
    ...overrides,
  })

  it('the owner registers an agent', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'agents', 'a1'), agentDoc()))
  })

  it('cannot register an agent for somebody else', async () => {
    await assertFails(setDoc(doc(db(EDITOR), 'agents', 'a1'), agentDoc()))
  })

  it('only the owner reads it', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'agents', 'a1'), agentDoc())
    })
    await assertSucceeds(getDoc(doc(db(OWNER), 'agents', 'a1')))
    await assertFails(getDoc(doc(db(STRANGER), 'agents', 'a1')))
  })

  it('the owner lists their own agents only', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'agents', 'a1'), agentDoc())
      await setDoc(doc(ctx.firestore(), 'agents', 'a2'), agentDoc({ ownerUid: EDITOR }))
    })
    await assertSucceeds(getDocs(query(collection(db(OWNER), 'agents'), where('ownerUid', '==', OWNER))))
    await assertFails(getDocs(collection(db(OWNER), 'agents')))
  })

  it('renaming keeps the owner and the creation date', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'agents', 'a1'), agentDoc())
    })
    await assertSucceeds(updateDoc(doc(db(OWNER), 'agents', 'a1'), { name: 'Notebook', lastSeenAt: ts() }))
    await assertFails(updateDoc(doc(db(OWNER), 'agents', 'a1'), { ownerUid: EDITOR }))
    await assertFails(updateDoc(doc(db(OWNER), 'agents', 'a1'), { createdAt: ts() }))
    await assertFails(updateDoc(doc(db(EDITOR), 'agents', 'a1'), { name: 'ajeno' }))
  })

  it('rejects an empty or oversized name', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'agents', 'a1'), agentDoc({ name: '' })))
    await assertFails(setDoc(doc(db(OWNER), 'agents', 'a1'), agentDoc({ name: 'x'.repeat(81) })))
  })

  it('rejects unknown fields and unsigned access', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'agents', 'a1'), agentDoc({ role: 'owner' })))
    await assertFails(getDoc(doc(db(), 'agents', 'a1')))
  })

  it('the owner deletes it', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'agents', 'a1'), agentDoc())
    })
    await assertFails(deleteDoc(doc(db(EDITOR), 'agents', 'a1')))
    await assertSucceeds(deleteDoc(doc(db(OWNER), 'agents', 'a1')))
  })
})

describe('tags', () => {
  it('a note can carry a bounded tag list', async () => {
    await seedNote('n1')
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), {
        tags: ['trabajo', 'clientes/acme'],
        updatedAt: ts(),
      })
    )
  })

  it('rejects a tag field that is not a list, or is too long', async () => {
    await seedNote('n1')
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'n1'), { tags: 'trabajo', updatedAt: ts() }))
    await assertFails(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), {
        tags: Array.from({ length: 31 }, (_, i) => `t${i}`),
        updatedAt: ts(),
      })
    )
  })

  it('a viewer cannot tag a note, an editor can', async () => {
    await seedNote('n1', everyRole)
    await assertFails(updateDoc(doc(db(VIEWER), 'notes', 'n1'), { tags: ['x'], updatedAt: ts() }))
    await assertSucceeds(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { tags: ['x'], updatedAt: ts() }))
  })

  it('folders accept tags from their editor without unlocking sharing', async () => {
    await seedFolder('f1', everyRole)
    await assertSucceeds(
      updateDoc(doc(db(EDITOR), 'folders', 'f1'), { tags: ['equipo'], updatedAt: ts() })
    )
    await assertFails(
      updateDoc(doc(db(EDITOR), 'folders', 'f1'), { access: 'link-view', updatedAt: ts() })
    )
  })

  it('tagging does not require a paid plan', async () => {
    await seedNote('n1')
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), { tags: ['gratis'], updatedAt: ts() })
    )
  })
})

describe('sharing is not gated by plan', () => {
  it('a free owner can change the ACL of a note', async () => {
    await seedNote('n1')
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), { access: 'link-view', updatedAt: ts() }))
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'n1'), {
        memberIds: [OWNER, VIEWER],
        roles: { [OWNER]: 'owner', [VIEWER]: 'viewer' },
        updatedAt: ts(),
      })
    )
  })

  it('a free owner can still edit content and the title', async () => {
    await seedNote('n1')
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), { markdown: 'nuevo', updatedAt: ts() }))
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), { title: 'Otro', updatedAt: ts() }))
  })

  it('a free owner can reshare a folder and rename it', async () => {
    await seedFolder('f1')
    await assertSucceeds(updateDoc(doc(db(OWNER), 'folders', 'f1'), { access: 'link-view', updatedAt: ts() }))
    await assertSucceeds(updateDoc(doc(db(OWNER), 'folders', 'f1'), { name: 'Nuevo', updatedAt: ts() }))
  })

  it('reading a shared document needs no plan', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(getDoc(doc(db(VIEWER), 'notes', 'n1')))
  })
})

describe('admins', () => {
  it('no client can create an admins document, not even for itself', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'admins', OWNER), { createdAt: ts() }))
    await assertFails(setDoc(doc(db(VIEWER), 'admins', VIEWER), { createdAt: ts() }))
    await assertFails(setDoc(doc(db(VIEWER), 'admins', OWNER), { createdAt: ts() }))
  })

  it('an email claim alone does not make anyone admin', async () => {
    const emailDb = env
      .authenticatedContext(VIEWER, { email: 'admin@example.com', email_verified: true })
      .firestore()
    await assertFails(setDoc(doc(emailDb, 'admins', VIEWER), { createdAt: ts() }))
    await assertFails(getDoc(doc(emailDb, 'usage', OWNER)))
  })

  it('an admin can no longer edit or drop its own flag', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admins', OWNER), { createdAt: ts() })
    })
    await assertFails(setDoc(doc(db(OWNER), 'admins', OWNER), { createdAt: ts() }))
    await assertFails(deleteDoc(doc(db(OWNER), 'admins', OWNER)))
  })

  it('an admin document is only readable by its owner', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admins', OWNER), { createdAt: ts() })
    })
    await assertSucceeds(getDoc(doc(db(OWNER), 'admins', OWNER)))
    await assertFails(getDoc(doc(db(VIEWER), 'admins', OWNER)))
  })

  it('the admins document grants admin reads', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admins', OWNER), { createdAt: ts() })
    })
    await assertSucceeds(getDoc(doc(db(OWNER), 'usage', VIEWER)))
    await assertFails(getDoc(doc(db(VIEWER), 'usage', OWNER)))
  })
})

describe('server metrics', () => {
  it('los agregados del proxy no los escribe ni los lee un usuario', async () => {
    for (const path of ['metricsDaily/2026-12-21', `metricsAccounts/${OWNER}`, 'metricsEvents/e1']) {
      await assertFails(setDoc(doc(db(OWNER), path), { activeAccounts: 1 }))
      await assertFails(getDoc(doc(db(OWNER), path)))
    }
  })
})

describe('analytics events', () => {
  const event = (overrides: Record<string, unknown> = {}) => ({
    name: 'app_open',
    props: { platform: 'web' },
    at: ts(),
    expireAt: ts(),
    ...overrides,
  })

  it('a user can log a known event on their own path', async () => {
    await assertSucceeds(addDoc(collection(db(OWNER), 'analytics', OWNER, 'events'), event()))
  })

  it('accepts the guest funnel events flushed after sign-in', async () => {
    for (const name of [
      'landing_viewed',
      'pricing_viewed',
      'guest_draft_started',
      'guest_signin_clicked',
      'guest_draft_saved',
    ]) {
      await assertSucceeds(
        addDoc(collection(db(OWNER), 'analytics', OWNER, 'events'), event({ name }))
      )
    }
  })

  it('rejects unknown event names and foreign paths', async () => {
    await assertFails(
      addDoc(collection(db(OWNER), 'analytics', OWNER, 'events'), event({ name: 'paid_upgrade' }))
    )
    await assertFails(addDoc(collection(db(EDITOR), 'analytics', OWNER, 'events'), event()))
  })

  it('accepts the crash report the error boundary writes', async () => {
    await assertSucceeds(
      addDoc(
        collection(db(OWNER), 'analytics', OWNER, 'events'),
        event({ name: 'app_error', props: { kind: 'render', name: 'TypeError', message: 'x' } })
      )
    )
    // The message is capped at 100 chars client-side; the rules only bound the
    // prop map, so a longer message still fits and must not be rejected.
    await assertSucceeds(
      addDoc(
        collection(db(OWNER), 'analytics', OWNER, 'events'),
        event({ name: 'app_error', props: { kind: 'global', message: 'y'.repeat(100) } })
      )
    )
  })

  it('takes a retention field, and only as a timestamp', async () => {
    // A Firestore TTL policy deletes on `expireAt`; it must be a real timestamp.
    await assertSucceeds(
      addDoc(collection(db(OWNER), 'analytics', OWNER, 'events'), event())
    )
    await assertFails(
      addDoc(
        collection(db(OWNER), 'analytics', OWNER, 'events'),
        event({ expireAt: 'in a while' })
      )
    )
    // Cached bundles written before the field existed still get through.
    const withoutExpiry: Record<string, unknown> = event()
    delete withoutExpiry.expireAt
    await assertSucceeds(
      addDoc(collection(db(OWNER), 'analytics', OWNER, 'events'), withoutExpiry)
    )
  })

  it('rejects oversized props maps and events are immutable', async () => {
    await assertFails(
      addDoc(
        collection(db(OWNER), 'analytics', OWNER, 'events'),
        event({ props: { a: '1', b: '2', c: '3', d: '4', e: '5', f: '6' } })
      )
    )
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'analytics', OWNER, 'events', 'e1'), event())
    })
    await assertFails(deleteDoc(doc(db(OWNER), 'analytics', OWNER, 'events', 'e1')))
  })
})

describe('legacy v1 schema', () => {
  it('owner can read old notes, writes are frozen', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', OWNER, 'notes', 'old1'), { title: 'old' })
    })
    await assertSucceeds(getDoc(doc(db(OWNER), 'users', OWNER, 'notes', 'old1')))
    await assertFails(updateDoc(doc(db(OWNER), 'users', OWNER, 'notes', 'old1'), { title: 'x' }))
  })

  it('other users cannot read legacy notes', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', OWNER, 'notes', 'old1'), { title: 'old' })
    })
    await assertFails(getDoc(doc(db(STRANGER), 'users', OWNER, 'notes', 'old1')))
  })
})

describe('catch-all', () => {
  it('denies unknown collections', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'secrets', 'x'), { a: 1 }))
  })
})

describe('usage and credits', () => {
  const usageDay = (overrides: Record<string, unknown> = {}) => ({
    day: '2026-11-22',
    writes: 10,
    reads: 4,
    deletes: 2,
    bytesWritten: 2048,
    bytesRead: 1024,
    storageBytes: 512,
    humanOps: 8,
    updatedAt: ts(),
    ...overrides,
  })

  it('a user can write and read their own daily bucket', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay()))
    await assertSucceeds(getDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22')))
  })

  it('a daily bucket accepts a storage-only write', async () => {
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), {
        day: '2026-11-22',
        storageBytes: 4096,
        updatedAt: ts(),
      })
    )
  })

  it('a daily bucket counts agent operations', async () => {
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay({ agentOps: 42 }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay({ agentOps: -1 }))
    )
  })

  it('a daily bucket counts human writing apart from agent operations', async () => {
    // Las dos cuotas son contadores distintos: el bucket acepta los dos campos
    // y rechaza un humano negativo igual que un agente negativo.
    await assertSucceeds(
      setDoc(
        doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'),
        usageDay({ humanOps: 6000, agentOps: 700 })
      )
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay({ humanOps: -1 }))
    )
    await assertFails(
      setDoc(
        doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'),
        usageDay({ humanOps: 'muchas' })
      )
    )
  })

  it('rejects foreign daily buckets, bad ids and negative counters', async () => {
    await assertFails(
      setDoc(doc(db(EDITOR), 'usage', OWNER, 'days', '2026-11-22'), usageDay())
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', 'noviembre'), usageDay({ day: 'noviembre' }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay({ day: '2026-11-23' }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'usage', OWNER, 'days', '2026-11-22'), usageDay({ deletes: -1 }))
    )
    await assertFails(getDocs(collection(db(OWNER), 'usage', OWNER, 'days')))
  })

  it('the legacy single document is retired', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'usage', OWNER), usageDay()))
    await assertFails(setDoc(doc(db(EDITOR), 'usage', OWNER), usageDay()))
  })

  it('a user cannot grant themselves balance', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'credits', OWNER), { balanceUsd: 999, updatedAt: ts() })
    )
  })

  it('a user cannot edit any part of their credits document', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'credits', OWNER), {
        balanceUsd: 5,
        totalToppedUpUsd: 5,
        updatedAt: ts(),
      })
    })

    await assertFails(
      setDoc(doc(db(OWNER), 'credits', OWNER), { balanceUsd: 50, updatedAt: ts() }, { merge: true })
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'credits', OWNER), { updatedAt: ts() }, { merge: true })
    )
  })

  it('the admin can create and edit credits', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admins', OWNER), { createdAt: ts() })
    })
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'credits', EDITOR), {
        balanceUsd: 5,
        totalToppedUpUsd: 5,
        updatedAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'credits', EDITOR), { balanceUsd: 10, updatedAt: ts() }, { merge: true })
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'credits', EDITOR), { balanceUsd: -1, updatedAt: ts() }, { merge: true })
    )
  })

  it('a user can request a top-up but not mark it paid', async () => {
    // Pack de entrada de $5: el piso subió, el techo de quien escribe no cambió.
    await assertSucceeds(
      addDoc(collection(db(OWNER), 'credits', OWNER, 'topups'), {
        amountUsd: 5,
        status: 'pending',
        requestedAt: ts(),
      })
    )
    await assertFails(
      addDoc(collection(db(OWNER), 'credits', OWNER, 'topups'), {
        amountUsd: 1,
        status: 'pending',
        requestedAt: ts(),
      })
    )
    await assertFails(
      addDoc(collection(db(OWNER), 'credits', OWNER, 'topups'), {
        amountUsd: 4.99,
        status: 'pending',
        requestedAt: ts(),
      })
    )
    await assertFails(
      addDoc(collection(db(OWNER), 'credits', OWNER, 'topups'), {
        amountUsd: 5,
        status: 'paid',
        requestedAt: ts(),
      })
    )
    await assertFails(
      addDoc(collection(db(EDITOR), 'credits', OWNER, 'topups'), {
        amountUsd: 5,
        status: 'pending',
        requestedAt: ts(),
      })
    )
  })

  it('the ledger is immutable: only the server writes it', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'credits', OWNER), { balanceUsd: 5 })
    })
    await assertFails(setDoc(doc(db(OWNER), 'credits', OWNER, 'ledger', 'e1'), { amount: 5 }))
  })
})

describe('nested folders', () => {
  it('accepts a parentId and rejects a folder parented to itself', async () => {
    await seedFolder('f1')
    await assertSucceeds(setDoc(doc(db(OWNER), 'folders', 'f2'), folderDoc({ parentId: 'f1' })))
    await assertSucceeds(setDoc(doc(db(OWNER), 'folders', 'f3'), folderDoc({ parentId: null })))
    await assertFails(setDoc(doc(db(OWNER), 'folders', 'f4'), folderDoc({ parentId: 'f4' })))
  })

  it('rejects a non-string parentId', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'folders', 'f5'), folderDoc({ parentId: 42 })))
  })

  it('a child folder keeps its own ACL (no implicit inheritance)', async () => {
    await seedFolder('parent', everyRole)
    await seedFolder('child', { parentId: 'parent' })
    await assertSucceeds(getDoc(doc(db(VIEWER), 'folders', 'parent')))
    await assertFails(getDoc(doc(db(VIEWER), 'folders', 'child')))
  })
})

describe('folder ordering', () => {
  it('accepts the four sort modes and rejects unknown ones', async () => {
    await seedFolder('f1')
    for (const mode of ['name', 'created', 'updated', 'manual']) {
      await assertSucceeds(updateDoc(doc(db(OWNER), 'folders', 'f1'), { sort: mode, updatedAt: ts() }))
    }
    await assertFails(updateDoc(doc(db(OWNER), 'folders', 'f1'), { sort: 'random', updatedAt: ts() }))
    await assertFails(updateDoc(doc(db(OWNER), 'folders', 'f1'), { order: -1, updatedAt: ts() }))
  })

  it('an editor can reorder without a paid plan', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(updateDoc(doc(db(EDITOR), 'notes', 'n1'), { order: 20, updatedAt: ts() }))
  })

  it('notes accept a non-negative order and nothing else', async () => {
    await seedNote('n1')
    await assertSucceeds(updateDoc(doc(db(OWNER), 'notes', 'n1'), { order: 10, updatedAt: ts() }))
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'n1'), { order: -5, updatedAt: ts() }))
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'n1'), { order: 'first', updatedAt: ts() }))
  })

  it('root ordering lives in settings and is own-only', async () => {
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'settings', OWNER), { rootSort: 'manual', updatedAt: ts() })
    )
    await assertFails(
      setDoc(doc(db(EDITOR), 'settings', OWNER), { rootSort: 'manual', updatedAt: ts() })
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'settings', OWNER), { rootSort: 'fecha', updatedAt: ts() })
    )
    await assertFails(getDoc(doc(db(EDITOR), 'settings', OWNER)))
  })
})

// E2/E3: la cuota la escribe solo el proxy y, con el interruptor prendido, el
// cliente deja de poder escribir el canal caliente.
describe('allowance y corte del proxy', () => {
  const DAY = '2026-11-23'

  const block = (overrides: Record<string, unknown> = {}) => ({
    v: 1,
    jid: 1,
    hash: '0123456789ab',
    bytes: 3,
    data: 'AQID',
    clientId: 1,
    createdAt: ts(),
    ...overrides,
  })

  const bodyDoc = (overrides: Record<string, unknown> = {}) => ({
    markdown: '# hola',
    bytes: 7,
    version: 1,
    updatedAt: ts(),
    ...overrides,
  })

  async function seedConfig(enforced: boolean) {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'config', 'proxy'), { enforced })
    })
  }

  it('el dueño lee la cuota de su día; un extraño no', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'allowance', OWNER, 'days', DAY), {
        day: DAY,
        opsUsed: 3,
        quota: 700,
      })
    })
    await assertSucceeds(getDoc(doc(db(OWNER), 'allowance', OWNER, 'days', DAY)))
    await assertFails(getDoc(doc(db(STRANGER), 'allowance', OWNER, 'days', DAY)))
  })

  it('nadie escribe la cuota desde el cliente', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'allowance', OWNER, 'days', DAY), { day: DAY, opsUsed: 0 })
    )
    await assertFails(setDoc(doc(db(OWNER), 'allowance', OWNER), { storageBytes: 0 }))
  })

  it('sin config/proxy la escritura directa sigue permitida (desarrollo)', async () => {
    await seedNote('n1', everyRole)
    await assertSucceeds(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block()))
    await assertSucceeds(setDoc(doc(db(EDITOR), 'notes', 'n1', 'body', 'main'), bodyDoc()))
    await assertSucceeds(
      setDoc(doc(db(EDITOR), 'notes', 'n1', 'body', 'main'), bodyDoc({ markdown: '# 2' }), { merge: true })
    )
  })

  it('con config/proxy.enforced el cliente no escribe bloques ni body', async () => {
    await seedNote('n1', everyRole)
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'n1', 'body', 'main'), bodyDoc())
    })
    await seedConfig(true)

    await assertFails(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block()))
    await assertFails(
      setDoc(doc(db(EDITOR), 'notes', 'n1', 'body', 'main'), bodyDoc({ markdown: '# 3' }), { merge: true })
    )
    // Las lecturas nunca se cortan (D9).
    await assertSucceeds(getDocs(collection(db(VIEWER), 'notes', 'n1', 'updates')))
    await assertSucceeds(getDoc(doc(db(VIEWER), 'notes', 'n1', 'body', 'main')))
  })

  it('el interruptor es reversible', async () => {
    await seedNote('n1', everyRole)
    await seedConfig(true)
    await assertFails(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block()))
    await seedConfig(false)
    await assertSucceeds(addDoc(collection(db(EDITOR), 'notes', 'n1', 'updates'), block()))
  })

  it('config/proxy no es legible ni escribible desde el cliente', async () => {
    await seedConfig(false)
    await assertFails(getDoc(doc(db(OWNER), 'config', 'proxy')))
    await assertFails(setDoc(doc(db(OWNER), 'config', 'proxy'), { enforced: false }))
  })
})

// Plan Equipo (D14): un equipo por dueño, tope de 5 seats validado en las
// reglas y suscripción escrita solo por el proxy. El espejo de `validTeam()`
// está en `server/src/teams.mjs`; los dos tienen que rechazar lo mismo.
describe('equipos: seats y suscripción', () => {
  const TEAM = OWNER

  function teamDoc(overrides: Record<string, unknown> = {}) {
    return {
      ownerId: OWNER,
      name: 'Studio',
      memberIds: [OWNER],
      seatCount: 1,
      plan: 'team',
      priceUsd: 12,
      maxSeats: 5,
      createdAt: ts(),
      updatedAt: ts(),
      ...overrides,
    }
  }

  /** Un update manda solo lo que cambia: `createdAt` no se toca. */
  function teamUpdate(overrides: Record<string, unknown> = {}) {
    return { memberIds: [OWNER], seatCount: 1, updatedAt: ts(), ...overrides }
  }

  async function seedTeam(overrides: Record<string, unknown> = {}) {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'teams', TEAM), teamDoc(overrides))
    })
  }

  it('el dueño crea su equipo con un seat', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'teams', TEAM), teamDoc()))
  })

  it('acepta serverTimestamp() del cliente en createdAt/updatedAt', async () => {
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'teams', TEAM), {
        ...teamDoc(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    )
  })

  it('acepta hasta 5 seats y rechaza el sexto', async () => {
    await seedTeam()
    await assertSucceeds(
      setDoc(
        doc(db(OWNER), 'teams', TEAM),
        teamUpdate({ memberIds: [OWNER, EDITOR, VIEWER, 'cuatro', 'cinco'], seatCount: 5 }),
        { merge: true }
      )
    )
    await assertFails(
      setDoc(
        doc(db(OWNER), 'teams', TEAM),
        teamUpdate({
          memberIds: [OWNER, EDITOR, VIEWER, 'cuatro', 'cinco', 'sexto'],
          seatCount: 6,
        }),
        { merge: true }
      )
    )
  })

  it('rechaza un seatCount que no coincide o un miembro repetido', async () => {
    await seedTeam()
    await assertFails(
      setDoc(doc(db(OWNER), 'teams', TEAM), teamUpdate({ memberIds: [OWNER, EDITOR], seatCount: 1 }), {
        merge: true,
      })
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'teams', TEAM), teamUpdate({ memberIds: [OWNER, OWNER], seatCount: 2 }), {
        merge: true,
      })
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'teams', TEAM), teamUpdate({ memberIds: [EDITOR], seatCount: 1 }), {
        merge: true,
      })
    )
  })

  it('solo el dueño escribe seats; un miembro solo lee', async () => {
    await seedTeam({ memberIds: [OWNER, EDITOR], seatCount: 2 })
    await assertSucceeds(getDoc(doc(db(EDITOR), 'teams', TEAM)))
    await assertSucceeds(
      getDocs(query(collection(db(EDITOR), 'teams'), where('memberIds', 'array-contains', EDITOR)))
    )
    await assertFails(getDoc(doc(db(VIEWER), 'teams', TEAM)))
    await assertFails(
      setDoc(doc(db(EDITOR), 'teams', TEAM), teamUpdate({ memberIds: [OWNER, EDITOR, VIEWER], seatCount: 3 }), {
        merge: true,
      })
    )
    await assertFails(deleteDoc(doc(db(EDITOR), 'teams', TEAM)))
  })

  it('el cliente no puede regalarse la suscripción', async () => {
    await assertFails(
      setDoc(
        doc(db(OWNER), 'teams', TEAM),
        teamDoc({ subscription: { provider: 'polar', status: 'active' } })
      )
    )
    await seedTeam()
    await assertFails(
      setDoc(
        doc(db(OWNER), 'teams', TEAM),
        teamUpdate({ subscription: { provider: 'polar', status: 'active' } }),
        { merge: true }
      )
    )
  })

  it('una suscripción escrita por el proxy no bloquea agregar seats', async () => {
    await seedTeam({
      subscription: {
        provider: 'polar',
        id: 'sub_1',
        status: 'active',
        currentPeriodEnd: '2027-01-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
      },
    })
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'teams', TEAM), teamUpdate({ memberIds: [OWNER, EDITOR], seatCount: 2 }), {
        merge: true,
      })
    )
  })

  it('un equipo ajeno no se puede crear ni leer', async () => {
    await assertFails(setDoc(doc(db(EDITOR), 'teams', TEAM), teamDoc({ ownerId: EDITOR })))
    await assertFails(
      setDoc(doc(db(EDITOR), 'teams', EDITOR), teamDoc({ ownerId: OWNER }))
    )
    await assertFails(setDoc(doc(anonDb('agent-uid'), 'teams', 'agent-uid'), teamDoc({ ownerId: 'agent-uid' })))
  })
})

describe('encryption keyring', () => {
  const keyringPath = (uid: string) => doc(db(uid), 'users', OWNER, 'encryption', 'keyring')
  const keyringData = (tag = 'a') => ({
    v: 1,
    kdf: { name: 'PBKDF2-SHA256', iterations: 600000, salt: `salt-${tag}` },
    umk: { byPassphrase: `pass-${tag}`, byRecovery: `rec-${tag}` },
  })

  it('allows the owner to create, read, and update their keyring, and denies delete', async () => {
    await assertSucceeds(setDoc(keyringPath(OWNER), keyringData('initial')))
    await assertSucceeds(getDoc(keyringPath(OWNER)))
    await assertSucceeds(setDoc(keyringPath(OWNER), keyringData('rotated')))
    await assertFails(deleteDoc(keyringPath(OWNER)))
  })

  it('denies access to other signed-in users and unauthenticated callers', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', OWNER, 'encryption', 'keyring'), keyringData('initial'))
    })

    await assertFails(getDoc(keyringPath(STRANGER)))
    await assertFails(setDoc(keyringPath(STRANGER), keyringData('evil')))
    await assertFails(deleteDoc(keyringPath(STRANGER)))

    const anonRef = doc(db(), 'users', OWNER, 'encryption', 'keyring')
    await assertFails(getDoc(anonRef))
    await assertFails(setDoc(anonRef, keyringData('anon')))
  })
})

describe('encrypted notes guards (fmd1)', () => {
  // Valid minimal fmd1 envelopes: header 0x01 | flags | keyIdLen | keyId | nonce(12) | tag(16)
  const makeFmd1 = (flags = 0, payloadBytes = 16) => {
    const buf = Buffer.alloc(3 + 4 + 12 + payloadBytes + 16, 0xab)
    buf[0] = 1
    buf[1] = flags
    buf[2] = 4
    return buf.toString('base64')
  }

  const encMeta = () => makeFmd1(0, 64)
  const encBody = () => makeFmd1(1, 32)
  const encBlock = () => makeFmd1(0, 24)
  const encSnapshot = () => makeFmd1(1, 48)

  const encryptedNoteDoc = (overrides: Record<string, unknown> = {}) => {
    const base = noteDoc({
      title: '',
      encryption: { v: 1 },
      encryptedMeta: encMeta(),
      ...overrides,
    })
    if (!('markdown' in overrides)) delete base.markdown
    return base
  }

  it('allows creating an encrypted note with encryptedMeta and empty title/tags', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'notes', 'e1'), encryptedNoteDoc()))
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'e2'), encryptedNoteDoc({ tags: [], encryptedMeta: makeFmd1(0, 400) }))
    )
  })

  it('rejects plaintext title, tags, or inline markdown on an encrypted note', async () => {
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e-title'), encryptedNoteDoc({ title: 'Secret title' }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e-tags'), encryptedNoteDoc({ tags: ['secret'] }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e-md'), encryptedNoteDoc({ markdown: '# plaintext' }))
    )
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e-meta'), encryptedNoteDoc({ encryptedMeta: 'not-an-envelope' }))
    )
  })

  it('accepts encryptedMeta longer than the 300-character plaintext title limit', async () => {
    const longMeta = makeFmd1(0, 400)
    expect(longMeta.length).toBeGreaterThan(440)
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'e-long-meta'), encryptedNoteDoc({ encryptedMeta: longMeta }))
    )
  })

  it('refuses removing or altering the encryption mark on update', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'e1'), encryptedNoteDoc())
    })

    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'e1'), { encryption: deleteField() }))
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'e1'), { encryption: { v: 2 } }))
    await assertFails(updateDoc(doc(db(OWNER), 'notes', 'e1'), { title: 'Plaintext title' }))
    await assertSucceeds(
      updateDoc(doc(db(OWNER), 'notes', 'e1'), { encryptedMeta: makeFmd1(0, 96), version: 2, updatedAt: ts() })
    )
  })

  it('refuses plaintext body, block, manifest, and legacy state writes to an encrypted note', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'notes', 'e1'), encryptedNoteDoc())
    })

    // Body
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'body', 'main'), {
        markdown: '# plaintext body',
        version: 1,
        updatedAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'body', 'main'), {
        markdown: encBody(),
        version: 1,
        updatedAt: ts(),
      })
    )

    // Block
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'updates', 'b1'), {
        v: 1,
        jid: 1,
        hash: '0123456789ab',
        bytes: 12,
        data: 'AAECAwQFBgcICQoL',
        clientId: 42,
        createdAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'updates', 'b2'), {
        v: 1,
        jid: 2,
        hash: '0123456789ab',
        bytes: 47,
        data: encBlock(),
        clientId: 42,
        createdAt: ts(),
      })
    )

    // Manifest
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'collab', 'manifest'), {
        epoch: 1,
        snapshot: 'plaintext-snapshot',
        stateVector: '',
        jid: 1,
        bytes: 18,
        clientId: 42,
        updatedAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'collab', 'manifest'), {
        epoch: 1,
        snapshot: encSnapshot(),
        stateVector: '',
        jid: 1,
        bytes: 83,
        clientId: 42,
        updatedAt: ts(),
      })
    )

    // Legacy v1 state rejected on encrypted notes
    await assertFails(
      setDoc(doc(db(OWNER), 'notes', 'e1', 'collab', 'state'), {
        state: encSnapshot(),
        clientId: 42,
        updatedAt: ts(),
      })
    )
  })

  it('keeps plaintext notes behaving as before', async () => {
    await assertSucceeds(setDoc(doc(db(OWNER), 'notes', 'p1'), noteDoc({ title: 'Plain note' })))
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'p1', 'body', 'main'), {
        markdown: '# hello plaintext',
        version: 1,
        updatedAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'p1', 'updates', 'b1'), {
        v: 1,
        jid: 1,
        hash: '0123456789ab',
        bytes: 12,
        data: 'AAECAwQFBgcICQoL',
        clientId: 42,
        createdAt: ts(),
      })
    )
    await assertSucceeds(
      setDoc(doc(db(OWNER), 'notes', 'p1', 'collab', 'manifest'), {
        epoch: 1,
        snapshot: 'plain-base64-snap',
        stateVector: 'sv1',
        jid: 1,
        bytes: 12,
        clientId: 42,
        updatedAt: ts(),
      })
    )
  })
})

describe('deviceGrants security rules', () => {
  const AGENT = 'anon-agent-uid'
  const validPubKey = 'B' + 'A'.repeat(86) + '='
  const validFp = '0123-4567-89AB-CDEF'
  const validGrant = {
    epk: 'B' + 'C'.repeat(86) + '=',
    ck: 'A'.repeat(64),
  }

  function pendingRequest(overrides: Record<string, unknown> = {}) {
    return {
      deviceId: 'device-cli-1',
      deviceUid: OWNER,
      name: 'Headless Server',
      kind: 'cli',
      publicKey: validPubKey,
      fingerprint: validFp,
      status: 'pending',
      createdAt: ts(),
      updatedAt: ts(),
      ...overrides,
    }
  }

  it('lets owner create, list, approve with fmd1 grant, and blocks plaintext or invalid keys', async () => {
    const ref = doc(db(OWNER), 'deviceGrants', OWNER, 'requests', 'device-cli-1')
    await assertSucceeds(setDoc(ref, pendingRequest()))

    // Owner can list their own pending requests
    await assertSucceeds(getDocs(collection(db(OWNER), 'deviceGrants', OWNER, 'requests')))

    // Cannot create directly as approved or with a plaintext key field
    await assertFails(
      setDoc(doc(db(OWNER), 'deviceGrants', OWNER, 'requests', 'device-cli-2'), {
        ...pendingRequest({ deviceId: 'device-cli-2' }),
        plaintextKey: 'secret',
      })
    )

    // Owner can approve with a wrapped fmd1 envelope for grant/fk/{folderId}
    await assertSucceeds(
      updateDoc(ref, {
        status: 'approved',
        slot: 'grant/fk/folder-1',
        folderId: 'folder-1',
        keyId: 'folder-1:1',
        grant: validGrant,
        approvedAt: ts(),
        approvedBy: OWNER,
        updatedAt: ts(),
      })
    )
  })

  it('prevents other users and unapproved agents from reading or tampering with grants', async () => {
    const ref = doc(db(OWNER), 'deviceGrants', OWNER, 'requests', 'device-cli-1')
    await assertSucceeds(setDoc(ref, pendingRequest()))

    // Another user cannot read, list, update, or delete
    await assertFails(getDoc(doc(db(STRANGER), 'deviceGrants', OWNER, 'requests', 'device-cli-1')))
    await assertFails(getDocs(collection(db(STRANGER), 'deviceGrants', OWNER, 'requests')))
    await assertFails(
      updateDoc(doc(db(STRANGER), 'deviceGrants', OWNER, 'requests', 'device-cli-1'), {
        status: 'approved',
        slot: 'grant/umk',
        grant: validGrant,
        approvedBy: STRANGER,
        updatedAt: ts(),
      })
    )
    await assertFails(deleteDoc(doc(db(STRANGER), 'deviceGrants', OWNER, 'requests', 'device-cli-1')))

    // An anonymous agent can only register its own doc and cannot list or approve
    const agentRef = doc(anonDb(AGENT), 'deviceGrants', OWNER, 'requests', AGENT)
    await assertSucceeds(
      setDoc(
        agentRef,
        pendingRequest({ deviceId: AGENT, deviceUid: AGENT, kind: 'agent' })
      )
    )
    await assertSucceeds(getDoc(agentRef))
    await assertFails(getDocs(collection(anonDb(AGENT), 'deviceGrants', OWNER, 'requests')))
    await assertFails(getDoc(doc(anonDb(AGENT), 'deviceGrants', OWNER, 'requests', 'device-cli-1')))
    await assertFails(
      updateDoc(agentRef, {
        status: 'approved',
        slot: 'grant/umk',
        grant: validGrant,
        approvedBy: AGENT,
        updatedAt: ts(),
      })
    )
  })
})
