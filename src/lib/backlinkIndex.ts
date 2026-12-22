import { fetchNoteBodiesReport, type Note } from './notes'
import { extractWikilinks } from './wikilinks'

/**
 * The `[[links]]` each note holds, kept for the session.
 *
 * Backlinks need the text of every other note, and each body is one or two
 * Firestore reads. What the panel needs from a body is only its links, so they
 * are kept here with the revision they were read at: opening the panel again
 * reads only the notes that were written since. A failed read is never stored,
 * so the next open tries it again.
 */
interface Entry {
  revision: string
  links: string[]
}

type IndexedNote = Pick<Note, 'id' | 'version' | 'updatedAt'>

export interface LinkIndexResult {
  /** Link targets by note id, for every note that could be read. */
  links: Map<string, string[]>
  /** Notes whose text could not be read: their links are unknown, not empty. */
  failed: string[]
}

const entries = new Map<string, Entry>()
let queue: Promise<unknown> = Promise.resolve()

/**
 * `version` alone is not enough: two devices saving at once can write the same
 * number. Every write also stamps `updatedAt`.
 */
function revisionOf(note: IndexedNote): string {
  const stamp = note.updatedAt as { seconds: number; nanoseconds?: number } | null | undefined
  return `${note.version}:${stamp?.seconds ?? ''}:${stamp?.nanoseconds ?? ''}`
}

async function load(notes: IndexedNote[]): Promise<LinkIndexResult> {
  const stale = notes.filter((note) => entries.get(note.id)?.revision !== revisionOf(note))
  const failed: string[] = []

  if (stale.length > 0) {
    const report = await fetchNoteBodiesReport(stale.map((note) => note.id))
    failed.push(...report.failed)
    for (const note of stale) {
      const body = report.bodies.get(note.id)
      if (body === undefined) continue
      entries.set(note.id, { revision: revisionOf(note), links: extractWikilinks(body) })
    }
  }

  const unknown = new Set(failed)
  const links = new Map<string, string[]>()
  for (const note of notes) {
    const entry = entries.get(note.id)
    if (entry && !unknown.has(note.id)) links.set(note.id, entry.links)
  }
  return { links, failed }
}

/** One load at a time, so a second open waits for the first instead of re-reading. */
export function loadLinkIndex(notes: IndexedNote[]): Promise<LinkIndexResult> {
  const run = queue.then(() => load(notes))
  queue = run.catch(() => undefined)
  return run
}

export function resetLinkIndexForTests(): void {
  entries.clear()
  queue = Promise.resolve()
}
