// @vitest-environment jsdom
//
// The first visit band: a stranger who lands on firemd.app from a link gets
// the editor (the product showing itself) plus one line that says what it is.
// These tests pin the band's copy, its two destinations and the rule that a
// dismissal is remembered — and that a signed-in account never sees it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FirstVisitBand } from '../src/components/FirstVisitBand'
import {
  FIRST_VISIT_KEY,
  dismissFirstVisit,
  firstVisitDismissed,
  shouldShowFirstVisit,
} from '../src/lib/firstVisit'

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

describe('shouldShowFirstVisit', () => {
  it('shows the band to a visitor who has not dismissed it', () => {
    expect(shouldShowFirstVisit({ guest: true, dismissed: false })).toBe(true)
  })

  it('hides it once dismissed', () => {
    expect(shouldShowFirstVisit({ guest: true, dismissed: true })).toBe(false)
  })

  it('never shows it to a signed-in account', () => {
    expect(shouldShowFirstVisit({ guest: false, dismissed: false })).toBe(false)
  })
})

describe('the dismissal is remembered per browser', () => {
  it('starts undismissed', () => {
    expect(firstVisitDismissed()).toBe(false)
  })

  it('stays dismissed after dismissFirstVisit', () => {
    dismissFirstVisit()
    expect(localStorage.getItem(FIRST_VISIT_KEY)).toBe('1')
    expect(firstVisitDismissed()).toBe(true)
  })
})

describe('FirstVisitBand', () => {
  it('says what FireMD is and offers the tour and the price page', () => {
    const host = mount(<FirstVisitBand onOpenTour={() => {}} onDismiss={() => {}} />)
    const text = host.textContent ?? ''
    expect(text).toContain('FireMD')
    expect(text).toContain('collaborative Markdown notes')
    const pricing = host.querySelector('a')
    expect(pricing?.getAttribute('href')).toBe('/pricing/')
    expect(pricing?.textContent).toBe('Pricing')
  })

  it('calls onOpenTour when the visitor asks what it is', () => {
    let opened = 0
    const host = mount(<FirstVisitBand onOpenTour={() => opened++} onDismiss={() => {}} />)
    const tour = [...host.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('What is this?')
    )
    expect(tour).toBeTruthy()
    act(() => tour!.click())
    expect(opened).toBe(1)
  })

  it('calls onDismiss from the close button', () => {
    let dismissed = 0
    const host = mount(<FirstVisitBand onOpenTour={() => {}} onDismiss={() => dismissed++} />)
    const close = host.querySelector('button[aria-label="Dismiss"]')
    expect(close).toBeTruthy()
    act(() => (close as HTMLButtonElement).click())
    expect(dismissed).toBe(1)
  })
})
