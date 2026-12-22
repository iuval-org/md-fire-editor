// The quick switcher's search, as a pure function.
//
// The component is the frame; this file fixes what the frame promises: a
// title beats a tag, a tag beats a folder path, a folder path beats a body —
// because that is the order in which a reader means what they typed. Body
// search only covers notes whose text is already loaded, so a hit says so
// instead of pretending to have read the vault.
import { describe, expect, it } from 'vitest'
import {
  MAX_QUICK_RESULTS,
  isQuickSwitchShortcut,
  prepareQuick,
  searchQuick,
  type QuickItem,
} from '../src/lib/quickSwitch'

function item(overrides: Partial<QuickItem> & { id: string; title: string }): QuickItem {
  return {
    kind: 'note',
    path: '',
    tags: [],
    body: '',
    ...overrides,
  }
}

const items: QuickItem[] = [
  item({ id: 'n1', title: 'Nota raíz', tags: ['trabajo'] }),
  item({
    id: 'n2',
    title: 'Diseño de sincronización',
    path: 'Los Muchachos/V3',
    tags: ['trabajo/acme'],
    body: 'habla de la sincronización entre pares',
  }),
  item({ id: 'n3', title: 'Reunión', path: 'Los Muchachos', body: 'la sincronización se rompe con dos pares' }),
  item({ id: 'c1', title: 'Guion visual', kind: 'canvas', path: 'Los Muchachos' }),
]

const search = (query: string, vault: QuickItem[] = items) =>
  searchQuick(prepareQuick(vault), query)

describe('searchQuick', () => {
  it('searches nothing until there is a query', () => {
    expect(search('')).toEqual([])
    expect(search('   ')).toEqual([])
  })

  it('matches as a substring, ignoring case and accents', () => {
    const [first] = search('SINC')
    expect([first.item.id, first.field]).toEqual(['n2', 'title'])
    expect(search('sincronizacion').map((hit) => [hit.item.id, hit.field])).toEqual([
      ['n2', 'title'],
      ['n3', 'body'],
    ])
  })

  it('ranks a title above a tag, a tag above a path and a path above a body', () => {
    const vault: QuickItem[] = [
      item({ id: 'body', title: 'Otra', body: 'el proyecto sigue' }),
      item({ id: 'path', title: 'Otra más', path: 'proyecto' }),
      item({ id: 'tag', title: 'Otra más aún', tags: ['proyecto'] }),
      item({ id: 'title', title: 'Proyecto grande' }),
    ]
    expect(search('proyecto', vault).map((hit) => [hit.item.id, hit.field])).toEqual([
      ['title', 'title'],
      ['tag', 'tag'],
      ['path', 'path'],
      ['body', 'body'],
    ])
  })

  it('prefers a title that starts with the query over one that contains it', () => {
    const vault = [item({ id: 'b', title: 'GitHub' }), item({ id: 'a', title: 'Hub de notas' })]
    expect(search('hub', vault).map((hit) => hit.item.id)).toEqual(['a', 'b'])
  })

  it('reports the folder path the note lives in', () => {
    const [hit] = search('dise')
    expect(hit.detail).toBe('Los Muchachos/V3')
  })

  it('quotes the tag that matched, not the path', () => {
    const [hit] = search('acme')
    expect(hit.field).toBe('tag')
    expect(hit.detail).toBe('#trabajo/acme')
  })

  it('shows why a body matched, as a snippet of readable text', () => {
    const [hit] = search('rompe')
    expect(hit.field).toBe('body')
    expect(hit.detail).toContain('rompe')
    expect(hit.detail).not.toContain('#')
  })

  it('requires every word of the query, in whatever field holds it', () => {
    expect(search('sincronización pares').map((hit) => hit.item.id)).toEqual(['n2', 'n3'])
    // Every word has to be somewhere in the entry: nothing holds "presupuesto".
    expect(search('sincronización presupuesto')).toEqual([])
  })

  it('matches a multi-word query split across a title and a tag', () => {
    // "diseño" is the title, "acme" is the tag: neither field holds both, so the
    // hit is reported as a body hit with the path as its detail.
    const [hit] = search('diseño acme')
    expect(hit.item.id).toBe('n2')
    expect(hit.detail).toBe('Los Muchachos/V3')
  })

  it('never reads a canvas body: the JSON is not prose', () => {
    const canvas = item({
      id: 'c2',
      title: 'Tablero',
      kind: 'canvas',
      body: '{"nodes":[{"text":"presupuesto"}]}',
    })
    expect(search('presupuesto', [canvas])).toEqual([])
  })

  it('caps the list, so a one-letter query cannot paint the whole vault', () => {
    const vault = Array.from({ length: 40 }, (_, index) =>
      item({ id: `n${index}`, title: `Nota ${index}` })
    )
    expect(search('nota', vault).length).toBe(MAX_QUICK_RESULTS)
  })

  it('keeps the item it was given, so the caller opens by id', () => {
    const [hit] = search('reunión')
    expect(hit.item).toBe(items[2])
  })
})

describe('isQuickSwitchShortcut', () => {
  const key = (overrides: Partial<KeyboardEvent> = {}) =>
    ({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...overrides }) as KeyboardEvent

  it('opens on Cmd+K and Ctrl+K', () => {
    expect(isQuickSwitchShortcut(key({ metaKey: true }))).toBe(true)
    expect(isQuickSwitchShortcut(key({ ctrlKey: true }))).toBe(true)
  })

  it('opens on the Ctrl+P alias too', () => {
    expect(isQuickSwitchShortcut(key({ key: 'p', ctrlKey: true }))).toBe(true)
    expect(isQuickSwitchShortcut(key({ key: 'P', metaKey: true }))).toBe(true)
  })

  it('leaves plain typing, other chords and IME input alone', () => {
    expect(isQuickSwitchShortcut(key())).toBe(false)
    expect(isQuickSwitchShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false)
    expect(isQuickSwitchShortcut(key({ metaKey: true, altKey: true }))).toBe(false)
    expect(isQuickSwitchShortcut(key({ metaKey: true, key: 'j' }))).toBe(false)
    expect(isQuickSwitchShortcut(key({ ctrlKey: true, isComposing: true }))).toBe(false)
  })
})
