// @vitest-environment jsdom
//
// The desktop quick switcher: one field, one list, four keys. The list is a
// combobox — focus stays in the field and `aria-activedescendant` names the
// row — because Tab-and-arrow navigation through twelve results is slower than
// typing the rest of the title.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QuickSwitcher, type QuickSwitcherProps } from '../src/components/QuickSwitcher'
import type { QuickItem } from '../src/lib/quickSwitch'

let roots: Root[] = []

function mount(ui: React.ReactNode) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(ui))
  return host
}

afterEach(() => {
  roots.forEach((r) => act(() => r.unmount()))
  roots = []
  document.body.innerHTML = ''
})

beforeEach(() => {
  localStorage.clear()
})

const items: QuickItem[] = [
  { id: 'n1', title: 'Nota raíz', kind: 'note', path: '', tags: ['trabajo'], body: '' },
  {
    id: 'n2',
    title: 'Diseño de sincronización',
    kind: 'note',
    path: 'Los Muchachos/V3',
    tags: ['trabajo/acme'],
    body: 'habla de la sincronización entre pares',
  },
  {
    id: 'n3',
    title: 'Reunión',
    kind: 'note',
    path: 'Los Muchachos',
    tags: [],
    body: 'la sincronización se rompe con dos pares',
  },
  { id: 'c1', title: 'Guion visual', kind: 'canvas', path: 'Los Muchachos', tags: [], body: '' },
]

function render(overrides: Partial<QuickSwitcherProps> = {}) {
  const calls: Record<string, unknown[]> = {}
  const record = (name: string, value: unknown) => {
    calls[name] = [...(calls[name] ?? []), value]
  }
  mount(
    <QuickSwitcher
      items={items}
      onOpen={(id, options) => record('open', [id, options])}
      onClose={() => record('close', true)}
      {...overrides}
    />
  )
  return { calls }
}

const field = () => document.querySelector<HTMLInputElement>('.quick-switch-input')!
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]

function type(value: string) {
  const input = field()
  act(() => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setValue.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return input
}

function press(input: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }))
  })
}

describe('the switcher', () => {
  it('opens as a modal dialog with the caret in the field', () => {
    render()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(field())
    expect(field().getAttribute('aria-expanded')).toBe('true')
  })

  it('asks for a query instead of listing the whole vault', () => {
    render()
    expect(options()).toEqual([])
    expect(document.querySelector('.quick-switch-empty')!.textContent).toContain('Type to search')
  })

  it('filters notes as you type, with the first row selected', () => {
    render()
    type('sincroniz')
    expect(options().map((o) => o.textContent)).toEqual([
      'Diseño de sincronizaciónLos Muchachos/V3',
      'Reuniónla sincronización se rompe con dos pares',
    ])
    const selected = document.querySelector('[aria-selected="true"]')!
    expect(field().getAttribute('aria-activedescendant')).toBe(selected.id)
  })

  it('moves the selection with the arrows, wrapping at both ends', () => {
    const { calls } = render()
    const input = type('sincroniz')
    const id = () => document.querySelector('[aria-selected="true"]')!.id

    press(input, 'ArrowDown')
    expect(id()).toBe('quick-switch-option-n3')
    press(input, 'ArrowDown')
    expect(id()).toBe('quick-switch-option-n2')
    press(input, 'ArrowUp')
    expect(id()).toBe('quick-switch-option-n3')
    // Arrows move the selection, they never open anything.
    expect(calls.open).toBeUndefined()
  })

  it('opens the selected result on Enter', () => {
    const { calls } = render()
    const input = type('sincroniz')
    press(input, 'ArrowDown')
    press(input, 'Enter')
    expect(calls.open).toEqual([['n3', { newTab: false }]])
  })

  it('opens in a new tab with Cmd/Ctrl+Enter', () => {
    const { calls } = render()
    const input = type('reunión')
    press(input, 'Enter', { metaKey: true })
    press(input, 'Enter', { ctrlKey: true })
    expect(calls.open).toEqual([
      ['n3', { newTab: true }],
      ['n3', { newTab: true }],
    ])
  })

  it('opens a result with the pointer', () => {
    const { calls } = render()
    type('guion')
    act(() => options()[0].click())
    expect(calls.open).toEqual([['c1', { newTab: false }]])
  })

  it('does nothing on Enter when nothing matches', () => {
    const { calls } = render()
    const input = type('zzzz')
    press(input, 'Enter')
    expect(calls.open).toBeUndefined()
  })

  it('says what was searched for when there is no match', () => {
    render()
    type('zzzz')
    expect(document.querySelector('.quick-switch-empty')!.textContent).toContain('zzzz')
    expect(options()).toEqual([])
  })

  it('closes on Escape, like every other dialog', () => {
    const { calls } = render()
    press(type('nota'), 'Escape')
    expect(calls.close).toHaveLength(1)
  })

  it('names a canvas as a canvas, so two rows with one title are tellable apart', () => {
    render()
    type('guion')
    expect(options()[0].getAttribute('aria-label')).toBe('Guion visual (Canvas)')
    expect(options()[0].querySelector('.quick-switch-kind')).not.toBeNull()
  })

  it('says how much of the vault the full text actually covers', () => {
    render()
    // Two of four items carry a body: the ones opened in this session.
    expect(document.querySelector('.quick-switch-scope')!.textContent).toContain('2 of 4')
  })

  it('says so when every note has its body loaded', () => {
    render({ items: items.map((row) => ({ ...row, body: `${row.title} text` })) })
    expect(document.querySelector('.quick-switch-scope')!.textContent).toContain('4 notes')
  })
})
