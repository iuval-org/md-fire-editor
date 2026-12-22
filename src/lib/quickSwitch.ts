/**
 * The quick switcher's search: one function over an index built once.
 *
 * There is no server-side index, so this reads what the workspace already
 * holds — every note's title, tags and folder path, and the body of the notes
 * whose text is loaded. A note that was never opened has a title to match and
 * no body, and the surface says so instead of promising the whole vault.
 *
 * Ranking is by *where* the query landed, in the order a reader means it:
 * title, tag, folder path, body. A body hit is the weakest because it is the
 * only one the reader cannot see in the row's first line.
 */
import { readable, snippetFrom } from './searchText.ts'

export type QuickKind = 'note' | 'canvas'

/** One row the switcher can open. */
export interface QuickItem {
  id: string
  title: string
  kind: QuickKind
  /** Folder path (`Los Muchachos/V3`); empty at the root. */
  path: string
  tags: string[]
  /**
   * The body, only when its text is already loaded (the note is open, or it
   * carries a legacy inline body). Empty is "not loaded", not "empty note".
   */
  body: string
}

/** Which field a hit matched on. */
export type QuickField = 'title' | 'tag' | 'path' | 'body'

export interface QuickResult {
  item: QuickItem
  field: QuickField
  /** One line under the title: the snippet for a body hit, the path otherwise. */
  detail: string
}

/** One row per note, with the fields folded once so typing stays cheap. */
export interface QuickEntry {
  item: QuickItem
  /** Case- and accent-insensitive, matched one field at a time. */
  title: string
  tag: string
  path: string
  body: string
  /** The body as one readable line, for the snippet a body hit shows. */
  readable: string
}

export type QuickIndex = QuickEntry[]

/** A one-letter query over a large vault must not paint the whole vault. */
export const MAX_QUICK_RESULTS = 12

const FIELD_RANK: Record<QuickField, number> = { title: 0, tag: 1, path: 2, body: 3 }

/**
 * Lower-case, without diacritics: "sincronizacion" finds "sincronización",
 * because nobody types the accent into a search box.
 */
export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function allIn(haystack: string, tokens: string[]): boolean {
  return tokens.every((token) => haystack.includes(token))
}

/**
 * Prepares the vault for matching. Cheap per item and done once per change of
 * the note list, which is what keeps a keystroke from folding every body again.
 *
 * A canvas body is JSON Canvas, not prose: it is left out of the text search
 * rather than showing a reader a line of escaped JSON as their snippet.
 */
export function prepareQuick(items: QuickItem[]): QuickIndex {
  return items.map((item) => {
    const body = item.kind === 'canvas' ? '' : readable(item.body || '')
    return {
      item,
      title: fold(item.title || ''),
      tag: fold(item.tags.join(' ')),
      path: fold(item.path),
      body: fold(body),
      readable: body,
    }
  })
}

/**
 * Filters and ranks the index. No query, no list: the switcher is a jump box,
 * not a browser, and a vault of 300 rows on open is a second sidebar.
 */
export function searchQuick(index: QuickIndex, query: string): QuickResult[] {
  const tokens = fold(query).split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const hits: { result: QuickResult; prefix: boolean }[] = []
  for (const entry of index) {
    // A whole field first, so a query that fits a tag or a path says so; then
    // across fields, because "acme informe" is a tag and a word of the body.
    const field: QuickField | null = allIn(entry.title, tokens)
      ? 'title'
      : allIn(entry.tag, tokens)
        ? 'tag'
        : allIn(entry.path, tokens)
          ? 'path'
          : allIn(entry.body, tokens)
            ? 'body'
            : allIn(`${entry.title} ${entry.tag} ${entry.path} ${entry.body}`, tokens)
              ? 'body'
              : null
    if (!field) continue

    const bodyToken = field === 'body' ? tokens.find((token) => entry.body.includes(token)) : undefined
    const detail =
      field === 'tag'
        ? `#${entry.item.tags.find((tag) => allIn(fold(tag), tokens)) ?? entry.item.tags[0] ?? ''}`
        : field === 'body' && bodyToken && entry.readable
          ? snippetFrom(entry.readable, bodyToken)
          : entry.item.path

    hits.push({
      result: { item: entry.item, field, detail },
      prefix: entry.title.startsWith(tokens[0]),
    })
  }

  // Stable by design: two hits of the same rank keep the order the sidebar
  // shows, because that is the order the reader can already predict.
  hits.sort(
    (a, b) =>
      FIELD_RANK[a.result.field] - FIELD_RANK[b.result.field] ||
      // A title that opens with the query is what was meant; one that contains
      // it further in is a weaker match at the same rank.
      Number(b.prefix) - Number(a.prefix)
  )

  return hits.slice(0, MAX_QUICK_RESULTS).map((hit) => hit.result)
}

type ShortcutEvent = Pick<
  KeyboardEvent,
  'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing'
>

/**
 * Cmd+K on macOS, Ctrl+K elsewhere — and Cmd/Ctrl+P as the alias a keyboard
 * that already knows the command expects. Shift and Alt make it a different
 * chord; an IME composition in progress owns the key entirely.
 */
export function isQuickSwitchShortcut(event: ShortcutEvent): boolean {
  if (event.isComposing) return false
  if (!(event.metaKey || event.ctrlKey)) return false
  if (event.altKey || event.shiftKey) return false
  const key = event.key.toLowerCase()
  return key === 'k' || key === 'p'
}
