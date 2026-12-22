/**
 * Obsidian-compatible `[[wikilink]]` parsing, resolution, backlinks, and
 * inline autocomplete trigger helpers.
 *
 * The markdown is the source of truth: wikilinks remain plain `[[Note Title]]`
 * text in the document so round-trips stay lossless (`obsidianMarkdown.ts`).
 */

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm
const INLINE_CODE = /`[^`\n]*`/g

/** Matches `[[target]]`, `[[target#heading]]`, `[[target|alias]]`, and embeds are ignored (`![[...]`). */
export const WIKILINK_RE = /(?<!!)\[\[([^[\]\n]+)\]\]/g

export interface ParsedWikilink {
  /** Note title (or path stem) before `#` or `|`. */
  target: string
  /** Optional heading anchor after `#`. */
  heading?: string
  /** Optional display alias after `|`. */
  alias?: string
  /** Raw inner text inside `[[...]]`. */
  raw: string
}

/** Parses the inside of `[[...]]` into target, optional heading, and optional alias. */
export function parseWikilinkTarget(raw: string): ParsedWikilink {
  const trimmed = raw.trim()
  const pipeIndex = trimmed.indexOf('|')
  const left = pipeIndex === -1 ? trimmed : trimmed.slice(0, pipeIndex).trim()
  const alias = pipeIndex === -1 ? undefined : trimmed.slice(pipeIndex + 1).trim() || undefined

  const hashIndex = left.indexOf('#')
  const target = (hashIndex === -1 ? left : left.slice(0, hashIndex)).trim()
  const heading = hashIndex === -1 ? undefined : left.slice(hashIndex + 1).trim() || undefined

  return { target, heading, alias, raw: trimmed }
}

/** Normalizes a note title or wikilink target for case-insensitive matching. */
export function normalizeLinkTitle(title: string): string {
  return title
    .trim()
    .replace(/\.md$/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** Extracts all unique wikilink targets from a markdown string, ignoring code blocks and inline code. */
export function extractWikilinks(markdown: string): string[] {
  if (!markdown) return []
  const withoutCode = markdown.replace(FENCED_CODE, ' ').replace(INLINE_CODE, ' ')
  const found = new Map<string, string>()

  for (const match of withoutCode.matchAll(WIKILINK_RE)) {
    const parsed = parseWikilinkTarget(match[1])
    if (!parsed.target) continue
    const key = normalizeLinkTitle(parsed.target)
    if (!key) continue
    if (!found.has(key)) found.set(key, parsed.target)
  }

  return Array.from(found.values())
}

export interface LinkableNote {
  id: string
  title: string
  deletedAt?: unknown
}

/** Resolves a `[[target]]` to a matching active (non-trashed) note. */
export function resolveWikilink<T extends LinkableNote>(
  rawTarget: string,
  notes: T[]
): T | null {
  const { target } = parseWikilinkTarget(rawTarget)
  const key = normalizeLinkTitle(target)
  if (!key) return null

  return (
    notes.find((note) => !note.deletedAt && normalizeLinkTitle(note.title) === key) ?? null
  )
}

export interface Backlink {
  id: string
  title: string
}

/**
 * Finds all active notes (excluding `activeNoteId`) whose body contains a
 * `[[wikilink]]` pointing at `activeTitle`.
 */
export function findBacklinks(
  activeTitle: string,
  notes: LinkableNote[],
  bodies: Map<string, string>,
  activeNoteId: string
): Backlink[] {
  const key = normalizeLinkTitle(activeTitle)
  if (!key) return []

  const results: Backlink[] = []
  for (const note of notes) {
    if (note.id === activeNoteId || note.deletedAt) continue
    const body = bodies.get(note.id) ?? ''
    if (!body || !body.includes('[[')) continue
    const links = extractWikilinks(body)
    if (links.some((target) => normalizeLinkTitle(target) === key)) {
      results.push({ id: note.id, title: note.title })
    }
  }

  return results.sort((a, b) => a.title.localeCompare(b.title))
}

export interface AutocompleteTrigger {
  kind: 'wikilink' | 'tag'
  query: string
  /** Number of characters before the cursor to replace (including `[[` or `#`). */
  replaceLength: number
}

/**
 * Detects an active `[[query` autocomplete trigger in the text immediately
 * before the cursor on the current line.
 */
export function getWikilinkTrigger(textBefore: string): AutocompleteTrigger | null {
  const open = textBefore.lastIndexOf('[[')
  if (open === -1) return null
  const after = textBefore.slice(open + 2)
  // Ignore if already closed, multiline, or an embed `![[`
  if (after.includes(']]') || after.includes('\n') || after.includes('[')) return null
  if (open > 0 && textBefore[open - 1] === '!') return null
  return { kind: 'wikilink', query: after, replaceLength: after.length + 2 }
}

/**
 * Detects an active `#query` tag autocomplete trigger in the text immediately
 * before the cursor. Matches the same boundary rule as `TAG_RE`.
 */
export function getTagTrigger(textBefore: string): AutocompleteTrigger | null {
  const match = textBefore.match(/(?:^|[\s([{,;:'"])#([\p{L}\p{N}_/-]*)$/u)
  if (!match) return null
  const query = match[1] ?? ''
  return { kind: 'tag', query, replaceLength: query.length + 1 }
}

/** Detects either autocomplete trigger before the cursor (`[[` takes precedence if nested). */
export function getAutocompleteTrigger(textBefore: string): AutocompleteTrigger | null {
  return getWikilinkTrigger(textBefore) ?? getTagTrigger(textBefore)
}
