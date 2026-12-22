import { useState } from 'react'
import { ChevronRight, Plus, X } from 'lucide-react'
import { plural, useT } from '../i18n/index.ts'
import {
  propertyTypeLabel,
  PROPERTY_TYPES,
  formatPropertyValue,
  type Property,
  type PropertyType,
} from '../lib/properties'
import type { Backlink } from '../lib/wikilinks'

export interface PropertyChange {
  key: string
  type?: PropertyType
  value: string | string[] | boolean | number | null
}

interface NotePanelsProps {
  tags: string[]
  properties: Property[]
  /** `null` until they have been looked up. */
  backlinks?: Backlink[] | null
  backlinksLoading?: boolean
  /** Some notes could not be read, so `backlinks` may be missing entries. */
  backlinksFailed?: boolean
  editable: boolean
  onTagClick?: (tag: string) => void
  onRenameTag?: () => void
  onOpenNote?: (noteId: string) => void
  onToggleBacklinks?: (open: boolean) => void
  onPropertyChange: (change: PropertyChange) => void
}

/**
 * Tags and typed labels under the note title.
 *
 * Both start collapsed: the document is the screen, and frontmatter is metadata
 * you look at on demand (same default as Obsidian's collapsed properties).
 */
export function NotePanels({
  tags,
  properties,
  backlinks = null,
  backlinksLoading = false,
  backlinksFailed = false,
  editable,
  onTagClick,
  onRenameTag,
  onOpenNote,
  onToggleBacklinks,
  onPropertyChange,
}: NotePanelsProps) {
  const t = useT()
  const [tagsOpen, setTagsOpen] = useState(false)
  const [propsOpen, setPropsOpen] = useState(false)
  const [backlinksOpen, setBacklinksOpen] = useState(false)
  const [newKey, setNewKey] = useState('')
  const [newType, setNewType] = useState<PropertyType>('text')
  const [newValue, setNewValue] = useState('')

  const addProperty = () => {
    const key = newKey.trim()
    if (!key) return
    onPropertyChange({ key, type: newType, value: newValue })
    setNewKey('')
    setNewValue('')
    setNewType('text')
  }

  return (
    <>
      <div className="panel-row">
        <button
          className="panel-toggle"
          onClick={() => setTagsOpen((v) => !v)}
          aria-expanded={tagsOpen}
        >
          <ChevronRight size={11} className={`chev${tagsOpen ? ' open' : ''}`} />
          {plural(tags.length, {
            one: t('note.tagOne'),
            many: t('note.tagMany'),
            other: t('note.tagOther'),
          })}
        </button>
        {tagsOpen &&
          tags.map((tag) => (
            <button key={tag} className="tag-chip" onClick={() => onTagClick?.(tag)}>
              #{tag}
            </button>
          ))}
        {tagsOpen && tags.length > 0 && onRenameTag && (
          <button className="panel-toggle" onClick={onRenameTag}>
            {t('note.renameTag')}
          </button>
        )}
      </div>

      <div className="panel-row">
        <button
          className="panel-toggle"
          onClick={() => setPropsOpen((v) => !v)}
          aria-expanded={propsOpen}
        >
          <ChevronRight size={11} className={`chev${propsOpen ? ' open' : ''}`} />
          {plural(properties.length, {
            one: t('note.propertyOne'),
            many: t('note.propertyMany'),
            other: t('note.propertyOther'),
          })}
        </button>
      </div>

      {propsOpen && (
        <div className="prop-list">
          {properties.map((property) => (
            <div className="prop-row" key={property.key}>
              <span className="prop-key" title={property.key}>
                {property.key}
              </span>

              {editable ? (
                <>
                  {property.type === 'checkbox' ? (
                    <input
                      type="checkbox"
                      checked={Boolean(property.value)}
                      aria-label={t('property.valueOf', { key: property.key })}
                      onChange={(e) =>
                        onPropertyChange({ key: property.key, value: e.target.checked })
                      }
                    />
                  ) : (
                    <input
                      className="prop-input"
                      type={property.type === 'number' ? 'number' : property.type === 'date' ? 'date' : 'text'}
                      value={
                        property.type === 'list'
                          ? formatPropertyValue(property)
                          : String(property.value)
                      }
                      aria-label={t('property.valueOf', { key: property.key })}
                      onChange={(e) =>
                        onPropertyChange({
                          key: property.key,
                          type: property.type,
                          value: e.target.value,
                        })
                      }
                    />
                  )}

                  <select
                    className="prop-type"
                    value={property.type}
                    aria-label={t('property.typeOf', { key: property.key })}
                    onChange={(e) =>
                      onPropertyChange({
                        key: property.key,
                        type: e.target.value as PropertyType,
                        value: property.value as string,
                      })
                    }
                  >
                    {PROPERTY_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {propertyTypeLabel(type)}
                      </option>
                    ))}
                  </select>

                  <button
                    className="icon-btn icon-btn--sm"
                    aria-label={t('property.remove', { key: property.key })}
                    onClick={() => onPropertyChange({ key: property.key, value: null })}
                  >
                    <X size={12} />
                  </button>
                </>
              ) : (
                <span className="prop-input" style={{ border: 'none', background: 'none' }}>
                  {formatPropertyValue(property)}
                </span>
              )}
            </div>
          ))}

          {editable && (
            <div className="prop-add">
              <input
                className="prop-input"
                placeholder={t('property.namePlaceholder')}
                aria-label={t('property.nameLabel')}
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                style={{ maxWidth: 120 }}
              />
              <select
                className="prop-type"
                value={newType}
                aria-label={t('property.typeLabel')}
                onChange={(e) => setNewType(e.target.value as PropertyType)}
              >
                {PROPERTY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {propertyTypeLabel(type)}
                  </option>
                ))}
              </select>
              <input
                className="prop-input"
                placeholder={t('property.valuePlaceholder')}
                aria-label={t('property.valueLabel')}
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
              />
              <button
                className="icon-btn icon-btn--sm"
                aria-label={t('property.addLabel')}
                onClick={addProperty}
                disabled={!newKey.trim()}
              >
                <Plus size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      {onOpenNote && (
        <>
          <div className="panel-row">
            <button
              className="panel-toggle"
              onClick={() => {
                const next = !backlinksOpen
                setBacklinksOpen(next)
                onToggleBacklinks?.(next)
              }}
              aria-expanded={backlinksOpen}
            >
              <ChevronRight size={11} className={`chev${backlinksOpen ? ' open' : ''}`} />
              {/* A count only when every note was read: otherwise it is a guess. */}
              {backlinks === null || backlinksFailed
                ? t('note.backlinksLabel')
                : plural(backlinks.length, {
                    one: t('note.backlinkOne', { count: backlinks.length }),
                    other: t('note.backlinkOther', { count: backlinks.length }),
                  })}
            </button>
          </div>

          {backlinksOpen && backlinksLoading && (
            <div className="backlink-list">
              <p className="hint">{t('note.backlinksLoading')}</p>
            </div>
          )}

          {backlinksOpen && !backlinksLoading && (
            <div className="backlink-list">
              {backlinks && backlinks.length > 0 && (
                <div className="backlink-items" role="list" aria-label={t('note.backlinksLabel')}>
                  {backlinks.map((link) => (
                    <div key={link.id} role="listitem">
                      <button
                        type="button"
                        className="backlink-item"
                        onClick={() => onOpenNote(link.id)}
                      >
                        {link.title || t('app.untitled')}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {backlinksFailed ? (
                <div className="backlink-error" role="status">
                  <p className="hint">
                    {backlinks && backlinks.length > 0
                      ? t('note.backlinksPartial')
                      : t('note.backlinksFailed')}
                  </p>
                  <button
                    type="button"
                    className="panel-toggle backlink-retry"
                    onClick={() => onToggleBacklinks?.(true)}
                  >
                    {t('note.backlinksRetry')}
                  </button>
                </div>
              ) : (
                backlinks?.length === 0 && <p className="hint">{t('note.backlinksEmpty')}</p>
              )}
            </div>
          )}
        </>
      )}
    </>
  )
}
