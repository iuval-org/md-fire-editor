#!/usr/bin/env node
// Minimal MCP server (stdio, JSON-RPC 2.0) exposing the same core as the CLI.
//
// Tool descriptions are deliberately one line each and every result is plain
// text, so a session pays ~200 tokens for the tool list and nothing for JSON
// envelopes. A headless MCP server reports in English by default unless
// FIREMD_LANG is explicitly set to another supported locale.

import { createInterface } from 'node:readline'
import { createRateLimiter, envLimit } from './rate-limit.mjs'
import { AGENT_OPS_PER_DAY } from './firestore-rest.mjs'
import { localeTag, t } from './i18n.mjs'
import {
  AgentError,
  openStore,
  listNotes,
  listFolders,
  listTags,
  readNote,
  patchNote,
  appendNote,
  createNote,
  deleteNote,
  renameNote,
  moveNote,
  createFolder,
  searchNotes,
} from './core.mjs'

const SERVER = { name: 'firemd', version: '1.0.0' }

const TOOLS = [
  {
    name: 'notes_list',
    description: t('mcp.tools.notes_list'),
    inputSchema: {
      type: 'object',
      properties: { folder: { type: 'string' }, limit: { type: 'number' } },
    },
  },
  {
    name: 'notes_read',
    description: t('mcp.tools.notes_read'),
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, max_bytes: { type: 'number' }, bare: { type: 'boolean' } },
      required: ['id'],
    },
  },
  {
    name: 'notes_patch',
    description: t('mcp.tools.notes_patch'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        etag: { type: 'string' },
        find: { type: 'string' },
        replace: { type: 'string' },
        all: { type: 'boolean' },
      },
      required: ['id', 'find'],
    },
  },
  {
    name: 'notes_append',
    description: t('mcp.tools.notes_append'),
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
  },
  {
    name: 'notes_search',
    description: t('mcp.tools.notes_search'),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tag: { type: 'string' },
        limit: { type: 'number' },
        context: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'notes_create',
    description: t('mcp.tools.notes_create'),
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, folder: { type: 'string' }, body: { type: 'string' } },
      required: ['title'],
    },
  },
  {
    name: 'notes_delete',
    description: t('mcp.tools.notes_delete'),
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'notes_rename',
    description: t('mcp.tools.notes_rename'),
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, title: { type: 'string' } },
      required: ['id', 'title'],
    },
  },
  {
    name: 'notes_move',
    description: t('mcp.tools.notes_move'),
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, folder: { type: 'string' } },
      required: ['id', 'folder'],
    },
  },
  {
    name: 'tags_list',
    description: t('mcp.tools.tags_list'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'folders_list',
    description: t('mcp.tools.folders_list'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'folders_create',
    description: t('mcp.tools.folders_create'),
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, parent: { type: 'string' } },
      required: ['name'],
    },
  },
]

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

async function callTool(db, name, a) {
  switch (name) {
    case 'notes_list':
      return text((await listNotes(db, { folder: a.folder, limit: a.limit })) || t('mcp.empty.notes'))
    case 'notes_read': {
      const note = await readNote(db, a.id, { maxBytes: a.max_bytes })
      return text(a.bare ? note.body : `#etag ${note.etag}\n${note.body}`)
    }
    case 'notes_patch': {
      const result = await patchNote(
        db,
        a.id,
        [{ find: a.find, replace: a.replace ?? '' }],
        { etag: a.etag, replaceAll: !!a.all }
      )
      return text(`ok ${result.edits} edits ${result.delta >= 0 ? '+' : ''}${result.delta} ${result.etag}`)
    }
    case 'notes_append': {
      const result = await appendNote(db, a.id, a.text)
      return text(`ok ${result.delta >= 0 ? '+' : ''}${result.delta} ${result.etag}`)
    }
    case 'notes_search':
      return text(
        (await searchNotes(db, a.query, { limit: a.limit, context: a.context, tag: a.tag })) ||
          t('mcp.empty.results')
      )
    case 'notes_create': {
      const result = await createNote(db, { title: a.title, folder: a.folder, body: a.body })
      return text(result.short)
    }
    case 'notes_delete': {
      const result = await deleteNote(db, a.id)
      return text(`ok ${result.id.slice(0, 8)}`)
    }
    case 'notes_rename': {
      const result = await renameNote(db, a.id, a.title)
      return text(`ok ${result.id.slice(0, 8)} ${result.title}`)
    }
    case 'notes_move': {
      const result = await moveNote(db, a.id, a.folder)
      return text(`ok ${result.id.slice(0, 8)} ${result.folder}`)
    }
    case 'tags_list':
      return text((await listTags(db)) || t('mcp.empty.tags'))
    case 'folders_list':
      return text((await listFolders(db)) || t('mcp.empty.folders'))
    case 'folders_create':
      return text((await createFolder(db, { name: a.name, parent: a.parent })).short)
    default:
      throw new AgentError(t('mcp.error.unknownTool', { name }), 'E_USAGE')
  }
}

// The store opens on the first tool call, not at startup: `initialize` and
// `tools/list` then answer without credentials (MCP directories and clients
// probe a server before the user signs in), and a session-less user gets a text
// error inside the tool instead of a stack that kills the process.
let dbPromise = null
function getStore() {
  if (!dbPromise) {
    dbPromise = openStore({ source: 'mcp' }).catch((error) => {
      dbPromise = null
      throw error
    })
  }
  return dbPromise
}
// Una tool call es una operación: el límite por minuto frena un agente en bucle
// antes de que llegue a Firestore. El presupuesto de requests se mide por call.
const limiter = createRateLimiter({ limit: envLimit('FIREMD_AGENT_RATE_LIMIT', 60) })
const rl = createInterface({ input: process.stdin })

// El MCP es un proceso largo: vuelca el medidor cada 30 s y al cerrarse. Si el
// proceso muere sin señal, se pierde la última ventana (best-effort).
const flushTimer = setInterval(() => {
  if (!dbPromise) return
  dbPromise.then((db) => db.flushUsage()).catch(() => {})
}, 30_000)
flushTimer.unref()

async function shutdown() {
  clearInterval(flushTimer)
  if (dbPromise) await dbPromise.then((db) => db.flushUsage()).catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    return
  }

  const { id, method, params } = message

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER,
        },
      })
      return
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }

    if (method === 'tools/call') {
      try {
        limiter.charge()
        const db = await getStore()
        db.resetBudget()
        if (!db.proxy && !(await db.isAdmin())) {
          const used = await db.agentOpsUsed()
          if (used >= AGENT_OPS_PER_DAY) {
            // Sin esperar: el agente recibe su error ya, el proceso sigue vivo.
            void db.reportQuotaWall({ source: 'mcp', opsUsed: used })
            throw new AgentError(
              t('mcp.quota.exhausted', { limit: AGENT_OPS_PER_DAY.toLocaleString(localeTag()) }),
              'E_QUOTA'
            )
          }
        }
        db.meterAgentOp()
        const result = await callTool(db, params?.name, params?.arguments ?? {})
        send({ jsonrpc: '2.0', id, result })
      } catch (error) {
        // Tool failures are reported as text: an agent reads them either way.
        send({
          jsonrpc: '2.0',
          id,
          result: { ...text(`error: ${error.message}`), isError: true },
        })
      }
      return
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: t('mcp.error.unsupportedMethod', { method }) } })
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: error?.message ?? 'internal error' } })
  }
})
