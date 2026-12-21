// @vitest-environment jsdom
/**
 * Import and export move a whole vault through the server, so they are account
 * features. A visitor who tries one gets the reason — a free sign-in and a
 * generous free quota — and the button that unblocks it, never a dead action.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SignInRequiredDialog } from '../src/components/SignInRequiredDialog'
import { gatedAction } from '../src/lib/guestMode'
import { FREE_TIER } from '../src/lib/quota'
import { t } from '../src/i18n/index.ts'

let roots: Root[] = []
let host: HTMLDivElement | null = null

function mount(action: 'import' | 'export') {
  const onSignIn = vi.fn()
  const onClose = vi.fn()
  host = document.createElement('div')
  host.id = 'root'
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() =>
    root.render(<SignInRequiredDialog action={action} onSignIn={onSignIn} onClose={onClose} />)
  )
  return { onSignIn, onClose }
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => (button.textContent ?? '').trim() === text
  )
  if (!found) throw new Error(`no button "${text}"`)
  return found
}

afterEach(() => {
  roots.forEach((root) => act(() => root.unmount()))
  roots = []
  document.body.innerHTML = ''
  host = null
})

describe('gatedAction', () => {
  it('blocks import and export for a visitor', () => {
    expect(gatedAction(false, 'import')).toBe('import')
    expect(gatedAction(false, 'export')).toBe('export')
  })

  it('lets a signed-in session do both', () => {
    expect(gatedAction(true, 'import')).toBeNull()
    expect(gatedAction(true, 'export')).toBeNull()
  })
})

describe('SignInRequiredDialog', () => {
  it('names the action the visitor tried, not a generic error', () => {
    mount('import')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(t('gate.importTitle'))
    act(() => roots.forEach((root) => root.unmount()))
    roots = []
    document.body.innerHTML = ''

    mount('export')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(t('gate.exportTitle'))
  })

  it('explains that the login is free and the quota is generous', () => {
    mount('export')
    const text = document.querySelector('[role="dialog"]')?.textContent ?? ''
    expect(text).toContain(t('gate.body'))
    // The numbers come from the quota module, so the copy cannot drift.
    expect(text).toContain('100.0 MB')
    expect(text).toContain(FREE_TIER.humanOpsPerDay.toLocaleString('en-US'))
    expect(text).toContain(FREE_TIER.agentOpsPerDay.toLocaleString('en-US'))
  })

  it('offers the sign-in button and a way out', () => {
    const { onSignIn, onClose } = mount('import')
    act(() => buttonByText(t('auth.signIn')).click())
    expect(onSignIn).toHaveBeenCalledTimes(1)
    act(() => buttonByText(t('gate.notNow')).click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
