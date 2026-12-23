import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../server/src/memory.mjs'
import { STORAGE_LIMIT_BYTES, deleteNoteOperation } from '../server/src/core.mjs'
import {
  blobPathFor,
  createMemoryBlobStore,
  deleteAttachmentOperation,
  getAttachmentOperation,
  listAttachmentsOperation,
  sha256Hex,
  uploadAttachmentOperation,
} from '../server/src/attachments.mjs'
import { createProxyHandler } from '../server/src/http.mjs'
import { pullAttachments, pushAttachments } from '../agent/vault.mjs'
import { parseInline } from '../src/lib/canvas/markdownCard'
const mockAuthState = vi.hoisted(() => ({
  currentUser: null as { getIdToken: () => Promise<string> } | null,
}))
vi.mock('../src/firebase', () => ({
  get auth() {
    return mockAuthState.currentUser ? { currentUser: mockAuthState.currentUser } : null
  },
}))

import {
  attachmentMarkdown,
  buildAttachmentLinkMap,
  collectExportAttachments,
  findReferencedAttachments,
  importNoteAttachments,
  isAttachmentPath,
  isImagePath,
  openProxyAttachment,
  uploadErrorMessage,
} from '../src/lib/attachments'
import { rewriteAttachmentLinks } from '../src/lib/vault'
import { ProxyError, ProxyRejection } from '../src/lib/quotaWall'
import { t } from '../src/i18n/index.ts'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')

function seedBase() {
  return createMemoryStore({
    'notes/n1': {
      ownerId: 'owner',
      folderId: null,
      aclSource: 'own',
      memberIds: ['owner', 'viewer', 'editor'],
      roles: { owner: 'owner', viewer: 'viewer', editor: 'editor' },
      access: 'restricted',
      title: 'Note 1',
    },
    'notes/n2': {
      ownerId: 'owner',
      folderId: 'f1',
      aclSource: 'folder',
      memberIds: ['owner'],
      roles: { owner: 'owner' },
      access: 'restricted',
      title: 'Folder Note',
    },
    'folders/f1': {
      ownerId: 'owner',
      memberIds: ['owner', 'folder-viewer'],
      roles: { owner: 'owner', 'folder-viewer': 'viewer' },
      access: 'restricted',
      name: 'Shared',
    },
    'allowance/owner': {
      storageBytes: 0,
    },
  })
}

function invokeHandler(handler: ReturnType<typeof createProxyHandler>, reqOpts: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: Buffer | string
}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve) => {
    const req = new EventEmitter() as EventEmitter & {
      method: string
      url: string
      headers: Record<string, string>
      destroy: () => void
    }
    req.method = reqOpts.method
    req.url = reqOpts.url
    req.headers = Object.fromEntries(
      Object.entries(reqOpts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    )
    req.destroy = () => undefined

    const chunks: Buffer[] = []
    let status = 200
    let headers: Record<string, unknown> = {}
    const res = {
      setHeader(k: string, v: unknown) {
        headers[k.toLowerCase()] = v
      },
      writeHead(code: number, hdrs: Record<string, unknown>) {
        status = code
        for (const [k, v] of Object.entries(hdrs ?? {})) headers[k.toLowerCase()] = v
      },
      end(data?: Buffer | string) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
        resolve({ status, headers, body: Buffer.concat(chunks) })
      },
    }

    void handler(req as never, res as never).then(() => {
      if (chunks.length === 0 && status === 200 && !reqOpts.body) {
        resolve({ status, headers, body: Buffer.alloc(0) })
      }
    })
    process.nextTick(() => {
      if (reqOpts.body) {
        req.emit('data', Buffer.isBuffer(reqOpts.body) ? reqOpts.body : Buffer.from(reqOpts.body))
      }
      req.emit('end')
    })
  })
}

describe('attachment operations (proxy)', () => {
  it('uploads, deduplicates, stores at attachments/{owner}/{hash}, and counts storageBytes', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()

    const first = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      bytes: PNG_BYTES,
      name: 'photo.png',
      contentType: 'image/png',
    })
    expect(first.ok).toBe(true)
    const hash = sha256Hex(PNG_BYTES)
    expect(first.hash).toBe(hash)
    expect(first.deduplicated).toBe(false)
    expect(first.storageBytes).toBe(PNG_BYTES.length)
    expect(await blobStore.exists(blobPathFor('owner', hash))).toBe(true)

    const allowanceAfterFirst = await store.readDoc('allowance/owner')
    expect(allowanceAfterFirst.storageBytes).toBe(PNG_BYTES.length)

    // Uploading the same bytes to another note of the same owner deduplicates.
    const second = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n2',
      bytes: PNG_BYTES,
      name: 'photo-copy.png',
      contentType: 'image/png',
    })
    expect(second.ok).toBe(true)
    expect(second.deduplicated).toBe(true)
    expect(second.storageBytes).toBe(PNG_BYTES.length)

    const list = await listAttachmentsOperation(store, { senderUid: 'owner', noteId: 'n1' })
    expect(list.ok).toBe(true)
    expect(list.attachments).toHaveLength(1)
    expect(list.attachments[0].name).toBe('photo.png')

    // Deleting from n1 leaves the blob because n2 still references it.
    const del1 = await deleteAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      hash,
    })
    expect(del1.ok).toBe(true)
    expect(del1.freedBytes).toBe(0)
    expect(await blobStore.exists(blobPathFor('owner', hash))).toBe(true)

    // Deleting from n2 drops refCount to 0, deletes the blob, and frees storageBytes.
    const del2 = await deleteAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n2',
      hash,
    })
    expect(del2.ok).toBe(true)
    expect(del2.freedBytes).toBe(PNG_BYTES.length)
    expect(await blobStore.exists(blobPathFor('owner', hash))).toBe(false)
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(0)
  })

  it('enforces note and folder ACLs on upload, list, and download', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()

    // Viewer cannot upload.
    const deniedUpload = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'viewer',
      noteId: 'n1',
      bytes: PDF_BYTES,
      name: 'doc.pdf',
      contentType: 'application/pdf',
    })
    expect(deniedUpload.ok).toBe(false)
    expect(deniedUpload.status).toBe(403)

    // Editor can upload to note owned by owner (billed to owner).
    const editorUpload = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'editor',
      noteId: 'n1',
      bytes: PDF_BYTES,
      name: 'doc.pdf',
      contentType: 'application/pdf',
    })
    expect(editorUpload.ok).toBe(true)
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(PDF_BYTES.length)

    // Viewer can read attachment linked to n1.
    const viewerGet = await getAttachmentOperation(store, blobStore, {
      senderUid: 'viewer',
      noteId: 'n1',
      hash: editorUpload.hash,
    })
    expect(viewerGet.ok).toBe(true)

    // Outsider cannot read.
    const outsiderGet = await getAttachmentOperation(store, blobStore, {
      senderUid: 'stranger',
      noteId: 'n1',
      hash: editorUpload.hash,
    })
    expect(outsiderGet.ok).toBe(false)
    expect(outsiderGet.status).toBe(403)

    // Folder viewer cannot probe hash belonging to n1 via n2.
    const crossNote = await getAttachmentOperation(store, blobStore, {
      senderUid: 'folder-viewer',
      noteId: 'n2',
      hash: editorUpload.hash,
    })
    expect(crossNote.ok).toBe(false)
    expect(crossNote.status).toBe(404)
  })

  it('rejects uploads with 402 storage-over when over limit without balance', async () => {
    const store = createMemoryStore({
      'notes/n1': {
        ownerId: 'owner',
        memberIds: ['owner'],
        roles: { owner: 'owner' },
        access: 'restricted',
      },
      'allowance/owner': {
        storageBytes: STORAGE_LIMIT_BYTES - 4,
      },
    })
    const blobStore = createMemoryBlobStore()

    const refused = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      bytes: PNG_BYTES,
      name: 'too-big.png',
      contentType: 'image/png',
    })
    expect(refused.ok).toBe(false)
    expect(refused.status).toBe(402)
    expect(refused.error).toBe('storage-over')
    expect(blobStore.objects.size).toBe(0)

    // Positive balance allows going over 100 MB (matching body rules).
    await store.runTransaction(async (tx) => {
      tx.set('credits/owner', { balanceUsd: 5 })
      return { ok: true }
    })
    const allowed = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      bytes: PNG_BYTES,
      name: 'allowed.png',
      contentType: 'image/png',
    })
    expect(allowed.ok).toBe(true)
  })

  it('frees unreferenced attachment bytes when deleting a note', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const uploaded = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      bytes: PNG_BYTES,
      name: 'diagram.png',
      contentType: 'image/png',
    })
    expect(uploaded.ok).toBe(true)

    const deleted = await deleteNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      blobStore,
    })
    expect(deleted.ok).toBe(true)
    expect(deleted.freedBytes).toBe(PNG_BYTES.length)
    expect(await blobStore.exists(blobPathFor('owner', uploaded.hash))).toBe(false)
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(0)
  })

  it('serves upload/list/download/delete over HTTP with nosniff', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const handler = createProxyHandler({
      store,
      blobStore,
      verifyIdToken: async (token: string) => ({ uid: token }),
    })

    const uploadRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/v1/notes/n1/attachments',
      headers: {
        Authorization: 'Bearer owner',
        'Content-Type': 'image/png',
        'X-Attachment-Name': 'hero.png',
      },
      body: PNG_BYTES,
    })
    expect(uploadRes.status).toBe(200)
    const uploaded = JSON.parse(uploadRes.body.toString('utf8'))
    expect(uploaded.url).toBe(`/api/v1/notes/n1/attachments/${uploaded.hash}`)

    const getRes = await invokeHandler(handler, {
      method: 'GET',
      url: uploaded.url,
      headers: { Authorization: 'Bearer viewer' },
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers['x-content-type-options']).toBe('nosniff')
    expect(getRes.body.equals(PNG_BYTES)).toBe(true)

    const delRes = await invokeHandler(handler, {
      method: 'DELETE',
      url: uploaded.url,
      headers: { Authorization: 'Bearer owner' },
    })
    expect(delRes.status).toBe(200)
    expect(JSON.parse(delRes.body.toString('utf8')).freedBytes).toBe(PNG_BYTES.length)
  })
})

describe('markdown, canvas, and link helpers', () => {
  it('detects supported binary attachment paths and formats standard markdown', () => {
    expect(isAttachmentPath('assets/diagram.png')).toBe(true)
    expect(isAttachmentPath('docs/spec.pdf')).toBe(true)
    expect(isImagePath('photo.webp')).toBe(true)
    expect(isImagePath('spec.pdf')).toBe(false)
    expect(
      attachmentMarkdown({
        name: 'diagram.png',
        url: '/api/v1/notes/n1/attachments/abc',
        contentType: 'image/png',
      })
    ).toBe('![diagram.png](/api/v1/notes/n1/attachments/abc)')
    expect(
      attachmentMarkdown({
        name: 'spec.pdf',
        url: '/api/v1/notes/n1/attachments/def',
        contentType: 'application/pdf',
      })
    ).toBe('[spec.pdf](/api/v1/notes/n1/attachments/def)')
  })

  it('parses markdown images inside canvas cards', () => {
    const inlines = parseInline('See ![pic](https://example.com/a.png) here')
    expect(inlines).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'image', alt: 'pic', src: 'https://example.com/a.png' },
      { kind: 'text', text: ' here' },
    ])
  })

  it('rewrites Obsidian embeds and markdown links bidirectionally', () => {
    const toProxy = new Map([['foto.png', '/api/v1/notes/n1/attachments/deadbeef']])
    expect(rewriteAttachmentLinks('![[foto.png]] and ![](Adjuntos/foto.png)', toProxy)).toBe(
      '![foto.png](/api/v1/notes/n1/attachments/deadbeef) and ![](/api/v1/notes/n1/attachments/deadbeef)'
    )
    const toLocal = new Map([['/api/v1/notes/n1/attachments/deadbeef', 'attachments/foto.png']])
    expect(
      rewriteAttachmentLinks('![foto.png](/api/v1/notes/n1/attachments/deadbeef)', toLocal)
    ).toBe('![foto.png](attachments/foto.png)')
  })

  it('matches referenced attachments per note across Obsidian embeds and Markdown links', () => {
    const attachments = [
      { path: 'Adjuntos/foto.png', name: 'foto.png' },
      { path: 'docs/spec.pdf', name: 'spec.pdf' },
      { path: 'unused.png', name: 'unused.png' },
    ]
    const n1Refs = findReferencedAttachments('See ![[foto.png]] and [doc](docs/spec.pdf)', attachments)
    expect(n1Refs.map((a) => a.path)).toEqual(['Adjuntos/foto.png', 'docs/spec.pdf'])

    const n2Refs = findReferencedAttachments('![alt](./Adjuntos/foto.png)', attachments)
    expect(n2Refs.map((a) => a.path)).toEqual(['Adjuntos/foto.png'])

    expect(findReferencedAttachments('plain text only', attachments)).toEqual([])
  })

  it('never treats an external URL as a vault attachment just because its basename matches', () => {
    const attachments = [{ path: 'Adjuntos/logo.png', name: 'logo.png' }]
    expect(findReferencedAttachments('[x](https://example.com/logo.png)', attachments)).toEqual([])
    expect(findReferencedAttachments('![](https://example.com/Adjuntos/logo.png)', attachments)).toEqual([])
    const toProxy = new Map([['logo.png', '/api/v1/notes/n1/attachments/deadbeef']])
    expect(rewriteAttachmentLinks('[x](https://example.com/logo.png)', toProxy)).toBe(
      '[x](https://example.com/logo.png)'
    )
  })

  it('keeps n2 attachment readable after deleting n1 when linked to both notes', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const up1 = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n1',
      bytes: PNG_BYTES,
      name: 'shared.png',
      contentType: 'image/png',
    })
    const up2 = await uploadAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n2',
      bytes: PNG_BYTES,
      name: 'shared.png',
      contentType: 'image/png',
    })
    expect(up1.ok).toBe(true)
    expect(up2.ok).toBe(true)
    expect(up2.deduplicated).toBe(true)

    const del1 = await deleteNoteOperation(store, {
      senderUid: 'owner',
      noteId: 'n1',
      blobStore,
    })
    expect(del1.ok).toBe(true)
    expect(del1.freedBytes).toBe(0)

    const get2 = await getAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n2',
      hash: up2.hash,
    })
    expect(get2.ok).toBe(true)
    expect(get2.bytes.equals(PNG_BYTES)).toBe(true)
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(PNG_BYTES.length)
  })

  it('CLI pushAttachments links each attachment to every referencing note', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'firemd-cli-att-'))
    try {
      await mkdir(join(dir, 'attachments'), { recursive: true })
      await writeFile(join(dir, 'n1.md'), '![[foto.png]]\n')
      await writeFile(join(dir, 'n2.md'), '![pic](attachments/foto.png)\n')
      await writeFile(join(dir, 'n3.md'), 'no attachments\n')
      await writeFile(join(dir, 'attachments/foto.png'), PNG_BYTES)

      const calls: string[] = []
      const fetchFn = async (url: string) => {
        calls.push(url)
        return { ok: true, statusText: 'OK' }
      }
      const manifest = {
        version: 1,
        files: {
          'n1.md': { id: 'note-1' },
          'n2.md': { id: 'note-2' },
          'n3.md': { id: 'note-3' },
        },
        attachments: {},
      }
      const res = await pushAttachments(
        { proxyUrl: 'https://proxy.example', idToken: 'tok' },
        { dir, manifest, fetchFn }
      )
      expect(res.uploaded).toBe(1)
      expect(res.errors).toEqual([])
      expect(calls).toEqual([
        'https://proxy.example/v1/notes/note-1/attachments',
        'https://proxy.example/v1/notes/note-2/attachments',
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('openProxyAttachment fetches with bearer auth and opens a blob URL', async () => {
    const hash = 'a'.repeat(64)
    const url = `/api/v1/notes/n1/attachments/${hash}`
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(PDF_BYTES, { status: 200, headers: { 'Content-Type': 'application/pdf' } })
    )
    const createObjectURL = vi.fn(() => 'blob:mock-pdf-url')
    const openSpy = vi.fn()
    const origUrl = globalThis.URL.createObjectURL
    const origWindow = (globalThis as { window?: unknown }).window
    globalThis.URL.createObjectURL = createObjectURL
    ;(globalThis as { window?: unknown }).window = { open: openSpy }

    mockAuthState.currentUser = { getIdToken: async () => 'secret-token' }

    try {
      const opened = await openProxyAttachment(url)
      expect(opened).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [, init] = fetchSpy.mock.calls[0]
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer secret-token')
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      const passedBlob = createObjectURL.mock.calls[0][0] as Blob
      expect(passedBlob.type).toBe('application/pdf')
      expect(openSpy).toHaveBeenCalledWith('blob:mock-pdf-url', '_blank', 'noopener,noreferrer')
    } finally {
      fetchSpy.mockRestore()
      globalThis.URL.createObjectURL = origUrl
      ;(globalThis as { window?: unknown }).window = origWindow
      mockAuthState.currentUser = null
    }
  })

  it('openProxyAttachment re-wraps image/svg+xml blobs as application/octet-stream', async () => {
    const hash = 'b'.repeat(64)
    const url = `/api/v1/notes/n1/attachments/${hash}`
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(svg, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    )
    const createObjectURL = vi.fn(() => 'blob:mock-safe-url')
    const openSpy = vi.fn()
    const origUrl = globalThis.URL.createObjectURL
    const origWindow = (globalThis as { window?: unknown }).window
    globalThis.URL.createObjectURL = createObjectURL
    ;(globalThis as { window?: unknown }).window = { open: openSpy }

    mockAuthState.currentUser = { getIdToken: async () => 'secret-token' }

    try {
      const opened = await openProxyAttachment(url)
      expect(opened).toBe(true)
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      const passedBlob = createObjectURL.mock.calls[0][0] as Blob
      expect(passedBlob.type).toBe('application/octet-stream')
      expect(passedBlob.type).not.toBe('image/svg+xml')
      expect(openSpy).toHaveBeenCalledWith('blob:mock-safe-url', '_blank', 'noopener,noreferrer')
    } finally {
      fetchSpy.mockRestore()
      globalThis.URL.createObjectURL = origUrl
      ;(globalThis as { window?: unknown }).window = origWindow
      mockAuthState.currentUser = null
    }
  })

  it('CLI pullAttachments dedupes colliding filenames with <name>-<hash8><ext>', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'firemd-cli-collide-'))
    const bytes1 = Buffer.from('AAAA-note1-image')
    const bytes2 = Buffer.from('BBBB-note2-image')
    const hash1 = sha256Hex(bytes1)
    const hash2 = sha256Hex(bytes2)
    try {
      const fetchFn = async (url: string) => {
        if (url.endsWith('/notes/n1/attachments')) {
          return new Response(
            JSON.stringify({ attachments: [{ name: 'image.png', hash: hash1, bytes: bytes1.length }] }),
            { status: 200 }
          )
        }
        if (url.endsWith('/notes/n2/attachments')) {
          return new Response(
            JSON.stringify({ attachments: [{ name: 'image.png', hash: hash2, bytes: bytes2.length }] }),
            { status: 200 }
          )
        }
        if (url.endsWith(`/notes/n1/attachments/${hash1}`)) return new Response(bytes1, { status: 200 })
        if (url.endsWith(`/notes/n2/attachments/${hash2}`)) return new Response(bytes2, { status: 200 })
        return new Response('not found', { status: 404 })
      }
      const nextManifest = { version: 1, files: {}, attachments: {} as Record<string, { hash: string; path: string }> }
      const res = await pullAttachments(
        { proxyUrl: 'https://proxy.example', idToken: 'tok' },
        { dir, notes: ['n1', 'n2'], manifest: { version: 1, files: {}, attachments: {} }, nextManifest, fetchFn }
      )
      expect(res.written).toBe(2)
      expect(res.errors).toEqual([])
      const paths = Object.keys(nextManifest.attachments).sort()
      expect(paths).toEqual([`attachments/image-${hash2.slice(0, 8)}.png`, 'attachments/image.png'])
      const { readFile } = await import('node:fs/promises')
      expect((await readFile(join(dir, 'attachments/image.png'))).equals(bytes1)).toBe(true)
      expect((await readFile(join(dir, `attachments/image-${hash2.slice(0, 8)}.png`))).equals(bytes2)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('CLI pullAttachments rejects dot/dotdot names and falls back to hash without crashing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'firemd-cli-dotdot-'))
    const bytes = Buffer.from('dotdot-attachment-bytes')
    const hash = sha256Hex(bytes)
    try {
      const fetchFn = async (url: string) => {
        if (url.endsWith('/notes/n1/attachments')) {
          return new Response(
            JSON.stringify({ attachments: [{ name: '..', hash, bytes: bytes.length }] }),
            { status: 200 }
          )
        }
        if (url.endsWith(`/notes/n1/attachments/${hash}`)) return new Response(bytes, { status: 200 })
        return new Response('not found', { status: 404 })
      }
      const nextManifest = { version: 1, files: {}, attachments: {} as Record<string, { hash: string; path: string }> }
      const res = await pullAttachments(
        { proxyUrl: 'https://proxy.example', idToken: 'tok' },
        { dir, notes: ['n1'], manifest: { version: 1, files: {}, attachments: {} }, nextManifest, fetchFn }
      )
      expect(res.written).toBe(1)
      expect(res.errors).toEqual([])
      const expectedRel = `attachments/${hash.slice(0, 12)}`
      expect(Object.keys(nextManifest.attachments)).toEqual([expectedRel])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('buildAttachmentLinkMap avoids last-wins collision for same-basename attachments', () => {
    const allAttachments = [
      { path: 'folder-a/image.png', name: 'image.png' },
      { path: 'folder-b/image.png', name: 'image.png' },
      { path: 'assets/unique.png', name: 'unique.png' },
    ]
    const uploaded = [
      { path: 'folder-a/image.png', name: 'image.png', url: '/api/v1/notes/n1/attachments/aaa' },
      { path: 'folder-b/image.png', name: 'image.png', url: '/api/v1/notes/n1/attachments/bbb' },
      { path: 'assets/unique.png', name: 'unique.png', url: '/api/v1/notes/n1/attachments/ccc' },
    ]
    const linkMap = buildAttachmentLinkMap(uploaded, allAttachments)
    expect(linkMap.get('folder-a/image.png')).toBe('/api/v1/notes/n1/attachments/aaa')
    expect(linkMap.get('folder-b/image.png')).toBe('/api/v1/notes/n1/attachments/bbb')
    // Ambiguous bare basename must not be mapped (no last-wins overwrite).
    expect(linkMap.has('image.png')).toBe(false)
    // Unique bare basename is still mapped for Obsidian ![[unique.png]] embeds.
    expect(linkMap.get('unique.png')).toBe('/api/v1/notes/n1/attachments/ccc')

    const rewritten = rewriteAttachmentLinks(
      '![a](folder-a/image.png) ![b](folder-b/image.png) ![[unique.png]] ![[image.png]]',
      linkMap
    )
    expect(rewritten).toBe(
      '![a](/api/v1/notes/n1/attachments/aaa) ![b](/api/v1/notes/n1/attachments/bbb) ![unique.png](/api/v1/notes/n1/attachments/ccc) ![[image.png]]'
    )
  })
})

describe('the ID token only travels to our proxy', () => {
  const hash = 'c'.repeat(64)
  const path = `/v1/notes/n1/attachments/${hash}`
  const foreign = [
    `https://attacker.example${path}`,
    `https://attacker.example/api${path}`,
    `//attacker.example${path}`,
    `https://proxy.example@attacker.example${path}`,
    `https://proxy.example.attacker.example${path}`,
    `http://proxy.example${path}`,
    `https://proxy.example:8443${path}`,
  ]

  async function withProxyBase(run: (lib: typeof import('../src/lib/attachments')) => Promise<void>) {
    vi.resetModules()
    vi.stubEnv('VITE_PROXY_URL', 'https://proxy.example')
    mockAuthState.currentUser = { getIdToken: async () => 'secret-token' }
    try {
      await run(await import('../src/lib/attachments'))
    } finally {
      mockAuthState.currentUser = null
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      vi.resetModules()
    }
  }

  it('never fetches a foreign origin with the Authorization header', async () => {
    await withProxyBase(async (lib) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('x'))
      for (const src of foreign) {
        expect(lib.isProxyAttachmentUrl(src), src).toBe(false)
        // An outside image is an ordinary <img src>, not something we fetch.
        expect(await lib.resolveAttachmentObjectUrl(src)).toBe(src)
        expect(await lib.openProxyAttachment(src)).toBe(false)
        await expect(lib.downloadAttachmentBytes(src)).rejects.toThrow()
      }
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  it('still authenticates relative and same-origin absolute URLs', async () => {
    await withProxyBase(async (lib) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('x'))
      for (const src of [path, `/api${path}`, `https://proxy.example${path}`]) {
        expect(await lib.downloadAttachmentBytes(src)).toHaveLength(1)
      }
      for (const [url, init] of fetchSpy.mock.calls) {
        expect(url).toBe(`https://proxy.example${path}`)
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-token')
      }
    })
  })
})

describe('CLI pull never overwrites unpushed attachments', () => {
  const remote = Buffer.from('REMOTE-BYTES')
  const remoteHash = sha256Hex(remote)
  const rel = join('attachments', 'foto.png')
  type Entry = { hash: string; noteIds?: string[]; noteId?: string }

  async function pullOver(local: Buffer | null, prev: Entry | null, listOk = true) {
    const dir = await mkdtemp(join(tmpdir(), 'firemd-cli-guard-'))
    try {
      await mkdir(join(dir, 'attachments'), { recursive: true })
      if (local) await writeFile(join(dir, rel), local)
      const fetchFn = async (url: string) => {
        if (!url.endsWith('/attachments')) return new Response(remote)
        if (!listOk) return new Response('', { status: 500 })
        return new Response(JSON.stringify({ attachments: [{ name: 'foto.png', hash: remoteHash }] }))
      }
      const nextManifest = { version: 1, files: {}, attachments: {} as Record<string, Entry> }
      const res = await pullAttachments(
        { proxyUrl: 'https://proxy.example', idToken: 'tok' },
        {
          dir,
          notes: ['n1'],
          manifest: { version: 1, files: {}, attachments: prev ? { [rel]: prev } : {} },
          nextManifest,
          fetchFn,
        }
      )
      const { readFile } = await import('node:fs/promises')
      const after = await readFile(join(dir, rel)).catch(() => null)
      return { res, after: after?.toString(), entry: nextManifest.attachments[rel] }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  const edit = Buffer.from('LOCAL-EDIT-NOT-PUSHED')
  const old = Buffer.from('OLD-REMOTE')

  it('keeps and reports a local file the manifest does not know', async () => {
    const { res, after, entry } = await pullOver(edit, null)
    expect(after).toBe('LOCAL-EDIT-NOT-PUSHED')
    expect(res).toMatchObject({ written: 0, skippedLocal: 1, conflicts: [rel] })
    // No entry: the next push still sees it as new.
    expect(entry).toBeUndefined()
  })

  it('keeps and reports a local edit when the cloud changed too', async () => {
    const prev = { hash: sha256Hex(old), noteIds: ['n1'] }
    const { res, after, entry } = await pullOver(edit, prev)
    expect(after).toBe('LOCAL-EDIT-NOT-PUSHED')
    expect(res).toMatchObject({ written: 0, skippedLocal: 1, conflicts: [rel] })
    expect(entry).toEqual(prev)
  })

  it('keeps a local edit without a conflict when the cloud did not move', async () => {
    const { res, after } = await pullOver(edit, { hash: remoteHash, noteIds: ['n1'] })
    expect(after).toBe('LOCAL-EDIT-NOT-PUSHED')
    expect(res).toMatchObject({ written: 0, skippedLocal: 1, conflicts: [] })
  })

  it('updates an untouched file, restores a missing one and adopts an equal one', async () => {
    const updated = await pullOver(old, { hash: sha256Hex(old), noteIds: ['n1'] })
    expect(updated.after).toBe('REMOTE-BYTES')
    expect(updated.res).toMatchObject({ written: 1, conflicts: [] })
    expect((await pullOver(null, { hash: remoteHash, noteIds: ['n1'] })).res.written).toBe(1)
    const adopted = await pullOver(remote, null)
    expect(adopted.res).toMatchObject({ written: 0, skipped: 1, conflicts: [] })
    expect(adopted.entry).toMatchObject({ hash: remoteHash, noteIds: ['n1'] })
  })

  it('remembers an attachment when its note could not be listed', async () => {
    const prev = { hash: sha256Hex(old), noteIds: ['n1'] }
    const { res, entry } = await pullOver(old, prev, false)
    expect(res.errors).toHaveLength(1)
    expect(entry).toEqual(prev)
  })
})

describe('upload race and download headers (proxy)', () => {
  const png = { senderUid: 'owner', bytes: PNG_BYTES, name: 'a.png', contentType: 'image/png' }

  it('a failed blob write leaves nothing for a concurrent identical upload to dangle on', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const realPut = blobStore.put
    let failFirst: (error: Error) => void = () => undefined
    let calls = 0
    blobStore.put = (...args: Parameters<typeof realPut>) =>
      calls++ === 0
        ? new Promise<void>((_, reject) => {
            failFirst = reject
          })
        : realPut(...args)

    const first = uploadAttachmentOperation(store, blobStore, { ...png, noteId: 'n1' })
    await vi.waitFor(() => expect(calls).toBe(1))
    const second = await uploadAttachmentOperation(store, blobStore, { ...png, noteId: 'n2' })
    failFirst(new Error('gcs down'))
    await expect(first).rejects.toThrow('gcs down')

    expect(second.ok).toBe(true)
    const read = await getAttachmentOperation(store, blobStore, {
      senderUid: 'owner',
      noteId: 'n2',
      hash: second.hash,
    })
    expect(read.ok).toBe(true)
    expect((await listAttachmentsOperation(store, { senderUid: 'owner', noteId: 'n1' })).attachments).toEqual([])
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(PNG_BYTES.length)
  })

  it('charges once when two identical uploads both store the blob', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const both = await Promise.all(
      ['n1', 'n2'].map((noteId) => uploadAttachmentOperation(store, blobStore, { ...png, noteId }))
    )
    expect(both.every((result) => result.ok)).toBe(true)
    expect((await store.readDoc('allowance/owner')).storageBytes).toBe(PNG_BYTES.length)
  })

  it('sandboxes every attachment and only shows bitmaps inline', async () => {
    const store = seedBase()
    const blobStore = createMemoryBlobStore()
    const handler = createProxyHandler({
      store,
      blobStore,
      verifyIdToken: async (token: string) => ({ uid: token }),
    })
    const disposition = async (bytes: Buffer, name: string, contentType: string) => {
      const up = await uploadAttachmentOperation(store, blobStore, {
        senderUid: 'owner',
        noteId: 'n1',
        bytes,
        name,
        contentType,
      })
      const res = await invokeHandler(handler, {
        method: 'GET',
        url: up.url,
        headers: { Authorization: 'Bearer owner' },
      })
      expect(res.headers['content-security-policy']).toContain('sandbox')
      return res.headers['content-disposition']
    }
    expect(await disposition(PNG_BYTES, 'a.png', 'image/png')).toBe("inline; filename*=UTF-8''a.png")
    expect(await disposition(PDF_BYTES, 'año (1).pdf', 'application/pdf')).toBe(
      "attachment; filename*=UTF-8''a%C3%B1o%20%281%29.pdf"
    )
    expect(await disposition(Buffer.from('<svg/>'), 'x.svg', 'image/svg+xml')).toMatch(/^attachment;/)
  })
})

describe('export and import say what they could not do', () => {
  const hash = (char: string) => char.repeat(64)
  const url = (note: string, char: string) => `/api/v1/notes/${note}/attachments/${hash(char)}`
  const meta = (note: string, char: string, name: string) => ({
    hash: hash(char),
    name,
    contentType: 'image/png',
    bytes: 1,
    url: url(note, char),
  })

  it('counts failed listings and downloads, and links the rest', async () => {
    const result = await collectExportAttachments(
      [
        { id: 'n1', markdown: '' },
        { id: 'n2', markdown: `![](${url('n2', 'd')}) ![](${url('n2', 'e')})` },
        { id: 'n3', markdown: '' },
      ],
      {
        list: async (id) => {
          if (id === 'n2') throw new Error('500')
          return id === 'n1'
            ? [meta('n1', 'a', 'foto (1).png'), meta('n1', 'b', 'rota.png')]
            : [meta('n3', 'a', 'foto (1).png'), meta('n3', 'c', 'foto (1).png')]
        },
        download: async (src) => (src === url('n1', 'b') ? null : new Uint8Array([1])),
      }
    )
    expect(result.missing).toBe(3)
    expect(result.attachments.map((att) => att.path)).toEqual([
      'attachments/foto (1).png',
      'attachments/foto (1)-cccccccc.png',
    ])
    // The link survives Markdown, and the importer finds the file through it.
    const exported = rewriteAttachmentLinks(`![x](${url('n1', 'a')})`, result.links)
    expect(exported).toBe('![x](attachments/foto%20%281%29.png)')
    const reimported = result.attachments.map(({ path }) => ({ path, name: path.split('/').pop()! }))
    expect(findReferencedAttachments(exported, reimported)).toEqual([reimported[0]])
  })

  it('an unreadable listing is an error, not an empty list', async () => {
    vi.resetModules()
    vi.stubEnv('VITE_PROXY_URL', '/api')
    mockAuthState.currentUser = { getIdToken: async () => 'tok' }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }))
    try {
      const lib = await import('../src/lib/attachments')
      await expect(lib.listNoteAttachments('n1')).rejects.toThrow()
    } finally {
      mockAuthState.currentUser = null
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
      vi.resetModules()
    }
  })

  const files = [
    { path: 'a.png', name: 'a.png', contentType: 'image/png', bytes: new Uint8Array([1]) },
    { path: 'b.png', name: 'b.png', contentType: 'image/png', bytes: new Uint8Array([2]) },
  ]
  const importing = (over: Partial<Parameters<typeof importNoteAttachments>[0]>) =>
    importNoteAttachments({
      noteId: 'n1',
      markdown: '![[a.png]] ![[b.png]]',
      referenced: files,
      all: files,
      read: (async function* () {
        yield* files
      })(),
      rewrite: rewriteAttachmentLinks,
      save: async () => undefined,
      upload: async (_note, file) => meta('n1', file.name === 'a.png' ? 'a' : 'b', file.name ?? ''),
      ...over,
    })

  it('reports a refused upload with the wall that refused it', async () => {
    let saved = ''
    const result = await importing({
      save: async (markdown) => void (saved = markdown),
      upload: async (_note, file) => {
        if (file.name === 'b.png') throw new ProxyRejection('storage wall', 'storage-over')
        return meta('n1', 'a', 'a.png')
      },
    })
    expect(result).toEqual({ failed: ['b.png'], wall: 'storage wall' })
    expect(saved).toBe(`![a.png](${url('n1', 'a')}) ![[b.png]]`)
  })

  it('reports files whose links could not be saved', async () => {
    const result = await importing({ save: async () => Promise.reject(new Error('offline')) })
    expect(result.failed.sort()).toEqual(['a.png', 'b.png'])
  })

  it('names the reason an upload failed', () => {
    expect(uploadErrorMessage(new ProxyRejection('storage wall', 'storage-over'), 'a.png')).toBe('storage wall')
    expect(uploadErrorMessage(new ProxyError('x', 413), 'a.png')).toBe(t('error.attachmentTooLarge', { name: 'a.png' }))
    expect(uploadErrorMessage(new TypeError('fetch'), 'a.png')).toBe(
      t('error.attachmentUploadFailed', { name: 'a.png' })
    )
  })
})
