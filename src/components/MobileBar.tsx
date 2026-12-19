import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, MoreHorizontal, Plus, Search, X } from 'lucide-react'
import { plural, useT } from '../i18n/index.ts'

/**
 * What the search needs from a note. Deliberately not the `Note` type: the bar
 * reads a title and a body, and taking the whole document would make every
 * keystroke in the editor re-render the bar.
 */
export interface SearchableNote {
  id: string
  title: string
  markdown: string
}

export interface MobileTab {
  id: string
  noteId: string
  title: string
}

interface MobileBarProps {
  /** The focused pane's open documents, in strip order. */
  tabs: MobileTab[]
  activeTabId: string | null
  /** Every note in the workspace: search is over the vault, not the open tabs. */
  notes: SearchableNote[]
  onActivate: (tabId: string) => void
  onClose: (tabId: string) => void
  /** A search result: open that note in this pane. */
  onOpenNote: (noteId: string) => void
  onNewNote: () => void
  /** The active note's own menu (share, move, export, delete). */
  onMenu: (pos: { x: number; y: number }) => void
}

const MAX_RESULTS = 12
const SNIPPET_RADIUS = 42

/**
 * The note's body as one readable line: markdown markers dropped, because a
 * result that opens with `# Note 48 ## Section` is quoting syntax at a reader
 * who asked for text.
 */
function readable(markdown: string): string {
  return markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The note's body around the first match, on one line. A result that shows only
 * a title does not tell a reader *why* it matched.
 */
function snippet(markdown: string, query: string): string {
  const flat = readable(markdown)
  const at = flat.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return flat.slice(0, SNIPPET_RADIUS * 2)
  const from = Math.max(0, at - SNIPPET_RADIUS)
  const to = Math.min(flat.length, at + query.length + SNIPPET_RADIUS)
  return `${from > 0 ? '…' : ''}${flat.slice(from, to)}${to < flat.length ? '…' : ''}`
}

/**
 * Vault search, as the bar's one panel.
 *
 * It reads the notes the workspace already holds — there is no server-side
 * index, so it cannot promise what is not loaded, and the result list says
 * "in note" rather than pretending to rank. Titles that match come first,
 * because that is what a reader means when they type a note's name.
 */
function searchNotes(notes: SearchableNote[], query: string) {
  const needle = query.trim().toLowerCase()
  if (needle.length < 2) return []
  const titleHits: SearchableNote[] = []
  const bodyHits: SearchableNote[] = []
  for (const note of notes) {
    const title = (note.title || '').toLowerCase()
    if (title.includes(needle)) titleHits.push(note)
    else if (readable(note.markdown || '').toLowerCase().includes(needle)) bodyHits.push(note)
  }
  return [...titleHits, ...bodyHits].slice(0, MAX_RESULTS)
}

/**
 * The phone's document bar.
 *
 * A phone shows one document at a time, so the tab strip is not there: the open
 * documents are managed from here — previous, next, the count (which opens the
 * list), search over the workspace, a new note, and the active note's menu.
 * Desktop keeps the strip; this component is never mounted above 768px.
 */
export function MobileBar({
  tabs,
  activeTabId,
  notes,
  onActivate,
  onClose,
  onOpenNote,
  onNewNote,
  onMenu,
}: MobileBarProps) {
  const t = useT()
  /** Which panel is open, if any. One at a time: they occupy the same space. */
  const [panel, setPanel] = useState<'tabs' | 'search' | null>(null)
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const index = tabs.findIndex((tab) => tab.id === activeTabId)

  const results = useMemo(() => searchNotes(notes, query), [notes, query])

  /** Closing is one action: the panel goes away and the query goes with it. */
  const closePanel = () => {
    setPanel(null)
    setQuery('')
  }


  // Escape puts the panel away; a pointer outside closes it the way a menu does.
  useEffect(() => {
    if (!panel) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closePanel()
      }
    }
    const onPointer = (event: PointerEvent) => {
      if (!barRef.current?.contains(event.target as Node)) closePanel()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointer)
    }
  }, [panel])

  // The field takes the caret when the panel opens. A stale search that
  // reappears is a search nobody asked for, which is why closing clears it.
  useEffect(() => {
    if (panel === 'search') searchRef.current?.focus()
  }, [panel])

  const step = (delta: number) => {
    if (tabs.length < 2) return
    const next = (index + delta + tabs.length) % tabs.length
    onActivate(tabs[next].id)
  }

  const openResult = (noteId: string) => {
    onOpenNote(noteId)
    closePanel()
  }

  const activeNote = tabs[index]

  return (
    <div className="mobile-bar" ref={barRef}>
      {panel === 'tabs' && (
        <div className="mobile-sheet" id="mobile-tabs" role="group" aria-label={t('mobileBar.switcher')}>
          <div className="mobile-sheet-head">
            <span className="sidebar-section-label">{t('mobileBar.switcher')}</span>
            <button
              className="icon-btn icon-btn--sm"
              onClick={closePanel}
              aria-label={t('mobileBar.close', { title: t('mobileBar.switcher') })}
            >
              <X size={14} />
            </button>
          </div>
          <ul className="mobile-sheet-list">
            {tabs.map((tab) => (
              <li key={tab.id}>
                <button
                  className={`mobile-sheet-row${tab.id === activeTabId ? ' active' : ''}`}
                  aria-current={tab.id === activeTabId ? 'true' : undefined}
                  onClick={() => {
                    onActivate(tab.id)
                    closePanel()
                  }}
                >
                  <span className="mobile-sheet-name">{tab.title || t('app.untitled')}</span>
                </button>
                <button
                  className="icon-btn icon-btn--sm"
                  aria-label={t('mobileBar.close', { title: tab.title || t('app.untitled') })}
                  onClick={() => onClose(tab.id)}
                >
                  <X size={14} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {panel === 'search' && (
        <div className="mobile-sheet" role="group" aria-label={t('mobileBar.search')}>
          <div className="mobile-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchRef}
              className="mobile-search-field"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('mobileBar.searchPlaceholder')}
              aria-label={t('mobileBar.search')}
              type="search"
              spellCheck={false}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                // Enter opens the first result: typing a name and pressing Enter
                // is the whole interaction.
                if (results[0]) openResult(results[0].id)
              }}
            />
            <button
              className="icon-btn icon-btn--sm"
              onClick={closePanel}
              aria-label={t('mobileBar.clear')}
            >
              <X size={14} />
            </button>
          </div>

          {query.trim().length >= 2 && (
            <>
              <div className="mobile-sheet-head">
                <span className="sidebar-section-label">
                  {results.length === 0
                    ? t('mobileBar.results')
                    : plural(results.length, {
                        one: t('mobileBar.resultCount'),
                        other: t('mobileBar.resultCountOther'),
                      })}
                </span>
              </div>
              {results.length === 0 ? (
                <p className="hint mobile-search-empty">
                  {t('mobileBar.noResults', { query: query.trim() })}
                </p>
              ) : (
                <ul className="mobile-sheet-list">
                  {results.map((note) => (
                    <li key={note.id}>
                      <button className="mobile-sheet-row" onClick={() => openResult(note.id)}>
                        <span className="mobile-sheet-name">{note.title || t('app.untitled')}</span>
                        <span className="mobile-sheet-snippet">
                          {snippet(note.markdown, query.trim())}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      <div className="mobile-bar-inner">
        <button
          className="mobile-bar-btn"
          onClick={() => step(-1)}
          disabled={tabs.length < 2}
          aria-label={t('mobileBar.previous')}
        >
          <ChevronLeft size={18} />
        </button>
        <button
          className="mobile-bar-btn"
          onClick={() => step(1)}
          disabled={tabs.length < 2}
          aria-label={t('mobileBar.next')}
        >
          <ChevronRight size={18} />
        </button>
        <button
          className={`mobile-bar-btn${panel === 'search' ? ' active' : ''}`}
          onClick={() => setPanel(panel === 'search' ? null : 'search')}
          aria-label={t('mobileBar.search')}
          aria-expanded={panel === 'search'}
        >
          <Search size={18} />
        </button>
        <button className="mobile-bar-btn" onClick={onNewNote} aria-label={t('mobileBar.newNote')}>
          <Plus size={18} />
        </button>
        <button
          className={`mobile-bar-btn mobile-bar-count${panel === 'tabs' ? ' active' : ''}`}
          onClick={() => setPanel(panel === 'tabs' ? null : 'tabs')}
          aria-label={plural(tabs.length, {
            one: t('mobileBar.openOne'),
            other: t('mobileBar.openOther'),
          })}
          aria-expanded={panel === 'tabs'}
          aria-controls={panel === 'tabs' ? 'mobile-tabs' : undefined}
        >
          <span className="mobile-bar-count-value">{tabs.length}</span>
        </button>
        <button
          className="mobile-bar-btn"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            // Above the bar: a menu that opens downward would land off-screen.
            onMenu({ x: Math.round(rect.left - 120), y: Math.round(rect.top - 8) })
          }}
          aria-label={t('mobileBar.menu')}
          aria-haspopup="menu"
          disabled={!activeNote}
        >
          <MoreHorizontal size={18} />
        </button>
      </div>
    </div>
  )
}
