import { useEffect, useMemo, useRef, useState } from 'react'
import { FileText, Search, Workflow } from 'lucide-react'
import { Modal } from './Modal'
import { useT } from '../i18n/index.ts'
import { prepareQuick, searchQuick, type QuickItem } from '../lib/quickSwitch'

export interface QuickSwitcherProps {
  /** Every note the workspace holds, body included only where it is loaded. */
  items: QuickItem[]
  /** Open (or focus) a result; `newTab` is what Cmd/Ctrl+Enter asked for. */
  onOpen: (id: string, options: { newTab: boolean }) => void
  onClose: () => void
}

const LIST_ID = 'quick-switch-results'
const optionId = (id: string) => `quick-switch-option-${id}`

/**
 * Jump to anything: one field over titles, tags, folder paths and the text of
 * the notes that are already loaded.
 *
 * It is a combobox, not a list of buttons: focus stays in the field and
 * `aria-activedescendant` names the row, so ↑/↓ keep the caret where the next
 * letter goes. Enter opens, Cmd/Ctrl+Enter opens in its own tab, Escape is the
 * shared Modal's.
 */
export function QuickSwitcher({ items, onOpen, onClose }: QuickSwitcherProps) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const index = useMemo(() => prepareQuick(items), [items])
  const results = useMemo(() => searchQuick(index, query), [index, query])
  const listRef = useRef<HTMLUListElement>(null)

  /**
   * How much of the vault the full text can actually reach: a note's body is
   * its own document and only the panes subscribe to it, so a note that was
   * never opened has a title to match and no text. The footer prints the count
   * instead of promising something the search cannot do.
   */
  const loaded = useMemo(() => items.filter((row) => row.body !== '').length, [items])

  const selected = results.length === 0 ? -1 : Math.min(active, results.length - 1)

  // The selection can leave the scroller on ArrowDown; keep it in view.
  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])

  const choose = (id: string, newTab: boolean) => onOpen(id, { newTab })

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (results.length === 0) return
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive(
        (current) => (Math.min(current, results.length - 1) + step + results.length) % results.length
      )
      return
    }
    if (event.key !== 'Enter' || selected < 0) return
    event.preventDefault()
    choose(results[selected].item.id, event.metaKey || event.ctrlKey)
  }

  return (
    <Modal labelledBy="quick-switch-title" className="quick-switch" onClose={onClose}>
      <h2 id="quick-switch-title" className="sr-only">
        {t('quickSwitch.title')}
      </h2>

      <div className="quick-switch-field">
        <Search size={14} aria-hidden="true" />
        <input
          className="quick-switch-input"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            // A new query is a new list: the first row is what Enter opens.
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          placeholder={t('quickSwitch.placeholder')}
          aria-label={t('quickSwitch.label')}
          role="combobox"
          aria-expanded="true"
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={selected >= 0 ? optionId(results[selected].item.id) : undefined}
          type="search"
          autoComplete="off"
          spellCheck={false}
        />
      </div>

      {/* The listbox is always in the tree, so `aria-controls` always resolves
          — a dangling IDREF is an accessibility error, not a detail. */}
      <div className="quick-switch-results">
        {results.length === 0 && (
          <p className="quick-switch-empty">
            {query.trim()
              ? t('quickSwitch.noResults', { query: query.trim() })
              : t('quickSwitch.prompt')}
          </p>
        )}
        <ul
          className="quick-switch-list"
          id={LIST_ID}
          role="listbox"
          aria-label={t('quickSwitch.results')}
          ref={listRef}
        >
          {results.map((hit, position) => {
            const title = hit.item.title || t('app.untitled')
            return (
              <li
                key={hit.item.id}
                id={optionId(hit.item.id)}
                role="option"
                aria-selected={position === selected}
                // The kind is in the name, not in a visible word: a canvas and a
                // note can share a title, and the glyph alone says nothing to a
                // screen reader.
                aria-label={hit.item.kind === 'canvas' ? t('quickSwitch.canvas', { title }) : undefined}
                className="quick-switch-option"
                // The field keeps the focus: a press that moved it would close
                // the list under the pointer.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(position)}
                onClick={() => choose(hit.item.id, false)}
              >
                <span className="quick-switch-kind" aria-hidden="true">
                  {hit.item.kind === 'canvas' ? <Workflow size={12} /> : <FileText size={12} />}
                </span>
                <span className="quick-switch-title">{title}</span>
                <span className="quick-switch-detail">{hit.detail}</span>
              </li>
            )
          })}
        </ul>
      </div>

      <div className="quick-switch-foot">
        <p className="quick-switch-hint">{t('quickSwitch.keys')}</p>
        <p className="quick-switch-scope">
          {items.length > 0 && loaded === items.length
            ? t('quickSwitch.bodyAll', { total: items.length })
            : t('quickSwitch.bodyScope', { loaded, total: items.length })}
        </p>
      </div>
    </Modal>
  )
}
