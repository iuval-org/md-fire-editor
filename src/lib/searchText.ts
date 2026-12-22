/**
 * What a search result quotes: the note's text, never its markdown.
 *
 * Two surfaces need this — the phone's search sheet and the desktop quick
 * switcher — and both show a line around the match, because a result that
 * shows only a title does not tell a reader *why* it matched.
 */

/** How much text a snippet shows on each side of the match. */
const SNIPPET_RADIUS = 42

/**
 * The body as one readable line: markdown markers dropped, because a result
 * that opens with `# Nota 48 ## Sección` is quoting syntax at a reader who
 * asked for text.
 */
export function readable(markdown: string): string {
  return markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The line around the first match of `query` in text that is already readable.
 *
 * It takes readable text rather than markdown so a caller that flattened a body
 * once (the quick switcher indexes the whole vault) does not flatten it again
 * for every row it paints.
 */
export function snippetFrom(flat: string, query: string): string {
  const at = flat.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return flat.slice(0, SNIPPET_RADIUS * 2)
  const from = Math.max(0, at - SNIPPET_RADIUS)
  const to = Math.min(flat.length, at + query.length + SNIPPET_RADIUS)
  return `${from > 0 ? '…' : ''}${flat.slice(from, to)}${to < flat.length ? '…' : ''}`
}

/** The same line, flattening the markdown on the way in. */
export function snippet(markdown: string, query: string): string {
  return snippetFrom(readable(markdown), query)
}
