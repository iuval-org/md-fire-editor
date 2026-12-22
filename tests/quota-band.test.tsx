// @vitest-environment jsdom
//
// The plan wall above the page: three rejections, three sentences, three ways
// out. `docs/prepaid-usage-model.md` §4 fixes what each one has to say — the
// renewal instant for the daily quota, "$0" for the balance, the heaviest note
// for the storage stock — and requires that none of them offer a deletion.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QuotaBand } from '../src/components/QuotaBand'
import { FREE_TIER } from '../src/lib/quota'
import { formatBytes } from '../src/lib/usage'
import type { QuotaState, WeighedNote } from '../src/lib/quotaWall'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement | null = null

const RENEWS = '2026-11-24T00:00:00.000Z'
const NOW = new Date('2026-11-23T10:00:00.000Z')

function mount(
  state: QuotaState,
  overrides: { renewsAt?: string | null; heaviest?: WeighedNote | null } = {}
) {
  const onTopUp = vi.fn()
  const onExport = vi.fn()
  const onCheckVerified = vi.fn()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() =>
    root!.render(
      <QuotaBand
        state={state}
        renewsAt={overrides.renewsAt ?? null}
        heaviest={overrides.heaviest ?? null}
        onTopUp={onTopUp}
        onExport={onExport}
        onCheckVerified={onCheckVerified}
        now={NOW}
      />
    )
  )
  return { onTopUp, onExport, onCheckVerified }
}

function text(): string {
  return host?.textContent ?? ''
}

function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll('button') ?? [])].find(
    (candidate) => candidate.textContent === label
  )
  if (!found) throw new Error(`no button labelled ${label}: ${text()}`)
  return found as HTMLButtonElement
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host = null
  document.body.innerHTML = ''
})

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('the free quota wall', () => {
  it('names the renewal instant in UTC and in the reader clock', () => {
    mount('free-exhausted', { renewsAt: RENEWS })
    expect(text()).toContain('00:00 UTC')
    expect(text()).toMatch(/\d{1,2}:\d{2}(\s?[AP]M)? your time/)
  })

  it('says the text is kept here instead of claiming it reached the server', () => {
    mount('free-exhausted', { renewsAt: RENEWS })
    expect(text()).toMatch(/saved on this device/)
    expect(text()).toContain(`today's ${FREE_TIER.humanOpsPerDay.toLocaleString('en-US')} free changes`)
  })

  it('offers the usage and top-up dialog, and nothing destructive', () => {
    const { onTopUp, onExport } = mount('free-exhausted', { renewsAt: RENEWS })
    act(() => button('Usage and top-up').click())
    expect(onTopUp).toHaveBeenCalledTimes(1)
    expect(onExport).not.toHaveBeenCalled()
    expect(text()).not.toMatch(/delete/i)
  })
})

describe('the empty balance wall', () => {
  it('states the balance and offers both ways out', () => {
    const { onTopUp, onExport } = mount('pay-exhausted')
    expect(text()).toContain('$0')
    expect(text()).toMatch(/nothing was deleted/i)
    act(() => button('Add credit').click())
    act(() => button('Export vault').click())
    expect(onTopUp).toHaveBeenCalledTimes(1)
    expect(onExport).toHaveBeenCalledTimes(1)
  })
})

describe('the storage wall', () => {
  it('names the heaviest note and offers the export, never a deletion', () => {
    const { onTopUp, onExport } = mount('storage-over', {
      heaviest: { id: 'n1', title: 'Field notes', bytes: 26_214_400 },
    })
    expect(text()).toContain('Field notes')
    expect(text()).toContain(formatBytes(26_214_400))
    expect(text()).toContain(formatBytes(FREE_TIER.storageBytes))
    // No top-up: the wall is about space, and money does not lift it.
    expect(text()).not.toContain('Add credit')
    act(() => button('Export vault').click())
    expect(onExport).toHaveBeenCalledTimes(1)
    expect(onTopUp).not.toHaveBeenCalled()
  })

  it('still names the limit when no note has a body yet', () => {
    mount('storage-over', { heaviest: null })
    expect(text()).toContain(formatBytes(FREE_TIER.storageBytes))
    expect(text()).toMatch(/nothing was deleted/i)
  })
})

describe('the unverified email wall', () => {
  it('asks for the verification and offers both ways out, with no renewal time', () => {
    const { onTopUp, onExport, onCheckVerified } = mount('email-unverified', { renewsAt: RENEWS })
    expect(text()).toMatch(/verify your email/i)
    expect(text()).toMatch(/saved on this device/)
    // Waiting does not lift it, so it must not promise a time.
    expect(text()).not.toContain('UTC')
    act(() => button('I verified it').click())
    expect(onCheckVerified).toHaveBeenCalledTimes(1)
    act(() => button('Add credit').click())
    expect(onTopUp).toHaveBeenCalledTimes(1)
    expect(onExport).not.toHaveBeenCalled()
  })
})

describe('what every wall avoids saying', () => {
  it('never blames the note for a plan limit', () => {
    for (const state of ['free-exhausted', 'pay-exhausted', 'storage-over', 'email-unverified'] as const) {
      mount(state, { renewsAt: RENEWS })
      expect(text(), state).not.toMatch(/permission/i)
      if (root) act(() => root!.unmount())
      root = null
      host = null
      document.body.innerHTML = ''
    }
  })

  it('labels the region so a screen reader can find it', () => {
    mount('pay-exhausted')
    expect(host?.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe(
      'Sync paused by your plan'
    )
  })
})
