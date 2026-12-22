// @vitest-environment jsdom
/**
 * El selector de idioma del panel de ajustes: una opción por idioma, una apretada, y el
 * cambio se ve en la pantalla sin recargar la página.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LanguagePanel } from '../src/components/LanguagePanel'
import {
  LOCALE_STORAGE_KEY,
  currentLocale,
  resetI18nForTests,
  setLocale,
  t,
} from '../src/i18n/index.ts'

let roots: Root[] = []
let host: HTMLDivElement | null = null

// React decides with this flag whether `act` can flush its own work.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function mount() {
  host = document.createElement('div')
  host.id = 'root'
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(<LanguagePanel />))
}

function cards(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.sort-card')]
}

function card(name: string): HTMLButtonElement {
  const found = cards().find(
    (button) => button.querySelector('.sort-title')?.textContent?.trim() === name
  )
  if (!found) throw new Error(`no language card "${name}"`)
  return found
}

/**
 * Clicks and waits for the lazy catalogue, inside `act`, so the re-render the
 * browser would paint is the one the assertions see. The click starts a dynamic
 * `import()`, which is a real tick of the module loader and not one microtask.
 */
async function clickAndSettle(name: string, until: () => boolean) {
  await act(async () => {
    card(name).click()
    for (let attempt = 0; attempt < 100 && !until(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  roots.forEach((root) => act(() => root.unmount()))
  roots = []
  document.body.innerHTML = ''
  host = null
  resetI18nForTests()
  // `setLocale` writes the `lang` of the document; undo it so the next file in
  // this worker starts from the markup.
  document.documentElement.lang = 'en'
})

describe('LanguagePanel', () => {
  it('shows each language in its own language, with the current one pressed', () => {
    mount()
    expect(cards().map((button) => button.querySelector('.sort-title')?.textContent)).toEqual([
      'English',
      'Español',
      'Deutsch',
      'Français',
      'Italiano',
      'Português (Brasil)',
    ])
    expect(card('English').getAttribute('aria-pressed')).toBe('true')
    expect(card('Español').getAttribute('aria-pressed')).toBe('false')
    // Read with the right phonetics by a screen reader.
    expect(card('Español').getAttribute('lang')).toBe('es')
  })

  it('switches the whole interface on a click, without a reload', async () => {
    mount()
    expect(document.body.textContent).toContain(t('settings.language.hint'))

    await clickAndSettle('Español', () => currentLocale() === 'es')

    expect(currentLocale()).toBe('es')
    expect(card('Español').getAttribute('aria-pressed')).toBe('true')
    expect(document.body.textContent).toContain(t('settings.language.hint'))
    expect(document.body.textContent).toContain(
      'Se guarda en este navegador. La interfaz, las fechas y los números'
    )
    expect(document.documentElement.lang).toBe('es-ES')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('es')
  })

  it('switches to German without a reload', async () => {
    mount()
    await clickAndSettle('Deutsch', () => currentLocale() === 'de')

    expect(card('Deutsch').getAttribute('aria-pressed')).toBe('true')
    expect(card('Deutsch').getAttribute('lang')).toBe('de')
    expect(document.body.textContent).toContain('In diesem Browser gespeichert.')
    expect(document.documentElement.lang).toBe('de-DE')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('de')
  })

  it('switches to French without a reload', async () => {
    mount()
    await clickAndSettle('Français', () => currentLocale() === 'fr')

    expect(card('Français').getAttribute('aria-pressed')).toBe('true')
    expect(card('Français').getAttribute('lang')).toBe('fr')
    expect(document.body.textContent).toContain('Enregistrée dans ce navigateur.')
    expect(document.documentElement.lang).toBe('fr-FR')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('fr')
  })

  it('switches to Italian without a reload', async () => {
    mount()
    await clickAndSettle('Italiano', () => currentLocale() === 'it')

    expect(card('Italiano').getAttribute('aria-pressed')).toBe('true')
    expect(card('Italiano').getAttribute('lang')).toBe('it')
    expect(document.body.textContent).toContain('Salvata in questo browser.')
    expect(document.documentElement.lang).toBe('it-IT')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('it')
  })

  it('switches to Portuguese without a reload', async () => {
    mount()
    await clickAndSettle('Português (Brasil)', () => currentLocale() === 'pt')

    expect(card('Português (Brasil)').getAttribute('aria-pressed')).toBe('true')
    expect(card('Português (Brasil)').getAttribute('lang')).toBe('pt')
    expect(document.body.textContent).toContain('Salvo neste navegador.')
    expect(document.documentElement.lang).toBe('pt-BR')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('pt')
  })

  it('comes back to English and remembers that too', async () => {
    await setLocale('es')
    mount()

    await clickAndSettle('English', () => currentLocale() === 'en')

    expect(currentLocale()).toBe('en')
    expect(card('English').getAttribute('aria-pressed')).toBe('true')
    expect(document.documentElement.lang).toBe('en-US')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  })
})
