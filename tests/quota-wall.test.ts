// The plan wall, as the transport and the UI see it.
//
// `docs/prepaid-usage-model.md` §4: a write rejected for quota, balance or
// storage is not a broken note, and saying "you don't have permission to edit
// this note" hid the real reason. These tests pin the classification, the
// renewal instant it has to name and the note the storage wall points at.
import { describe, expect, it } from 'vitest'
import { ProxyRejection, heaviestNote, isProxyRejection, isQuotaState } from '../src/lib/quotaWall'
import { classifyTransportError } from '../src/lib/collab/transportError'
import { renewalLabel } from '../src/lib/quota'
import { syncDetail, syncText, syncTone } from '../src/lib/syncStatus'
import type { ProviderStatus } from '../src/lib/collab/provider'

const RENEWS = '2026-11-24T00:00:00.000Z'

describe('recognizing a plan wall', () => {
  it('accepts only the four states the proxy refuses on', () => {
    expect(isQuotaState('free-exhausted')).toBe(true)
    expect(isQuotaState('pay-exhausted')).toBe(true)
    expect(isQuotaState('storage-over')).toBe(true)
    expect(isQuotaState('email-unverified')).toBe(true)
    expect(isQuotaState('paid')).toBe(false)
    expect(isQuotaState(undefined)).toBe(false)
  })

  it('recognizes its own class', () => {
    const err = new ProxyRejection('no funds', 'pay-exhausted')
    expect(isProxyRejection(err)).toBe(true)
  })

  // Two copies of the module in one page (a lazy chunk) would fail `instanceof`
  // while the wall is the same one; the shape check keeps the banner working.
  it('recognizes a rejection that crossed a bundle boundary', () => {
    const foreign = Object.assign(new Error('no funds'), {
      name: 'ProxyRejection',
      code: 'quota',
      state: 'storage-over',
    })
    expect(isProxyRejection(foreign)).toBe(true)
  })

  it('does not mistake a plain error for a wall', () => {
    expect(isProxyRejection(new Error('boom'))).toBe(false)
    expect(isProxyRejection('boom')).toBe(false)
  })
})

describe('classifying a rejection', () => {
  it('keeps the state and the renewal instant instead of a generic error', () => {
    const err = new ProxyRejection("You reached today's free limit", 'free-exhausted', RENEWS)
    expect(classifyTransportError(err)).toEqual({
      offline: false,
      error: "You reached today's free limit",
      quotaState: 'free-exhausted',
      renewsAt: RENEWS,
    })
  })

  it('never reports a wall as offline: the text is queued, not lost', () => {
    const err = new ProxyRejection('No balance left', 'pay-exhausted')
    const seen = classifyTransportError(err)
    expect(seen.offline).toBe(false)
    expect(seen.quotaState).toBe('pay-exhausted')
    expect(seen.renewsAt).toBeNull()
  })

  it('classifies every state the proxy can refuse with', () => {
    for (const state of ['free-exhausted', 'pay-exhausted', 'storage-over', 'email-unverified'] as const) {
      expect(classifyTransportError(new ProxyRejection(state, state))).toMatchObject({
        quotaState: state,
      })
    }
  })

  // The regression: a 403 is still a permission problem, and must read as one.
  it('leaves a permission failure as a permission failure', () => {
    expect(classifyTransportError(new Error('Missing or insufficient permissions.'))).toEqual({
      offline: false,
      error: 'You do not have permission to edit this note',
    })
  })
})

describe('the status line at a wall', () => {
  const status = (patch: Partial<ProviderStatus> = {}): ProviderStatus => ({
    connected: true,
    pendingWrites: 1,
    updateCount: 0,
    error: "You reached today's free limit",
    quotaState: 'free-exhausted',
    renewsAt: RENEWS,
    ...patch,
  })

  it('reads as paused work, not as a sync error', () => {
    expect(syncTone(status())).toBe('pending')
    expect(syncText(status())).toBe('Sync paused')
  })

  it('explains the wall instead of repeating "no permission"', () => {
    expect(syncDetail(status())).toBe("You reached today's free limit")
    expect(syncDetail(status({ error: null }))).toMatch(/waiting here/)
  })
})

describe('the renewal instant', () => {
  it('names the 402 instant in UTC and in the reader clock', () => {
    const label = renewalLabel(RENEWS)
    expect(label.utc).toBe('00:00 UTC')
    expect(label.local).toMatch(/\d{1,2}:\d{2}/)
  })

  it('falls back to the next UTC midnight when the proxy sent no instant', () => {
    // 2026-11-23T10:00Z: a day's quota still renews at 00:00 the next day.
    const label = renewalLabel(null, new Date('2026-11-23T10:00:00.000Z'))
    expect(label.utc).toBe('00:00 UTC')
  })

  it('ignores an unparseable instant instead of rendering "Invalid Date"', () => {
    expect(renewalLabel('not-a-date', new Date('2026-11-23T10:00:00.000Z')).utc).toBe('00:00 UTC')
  })
})

describe('naming the heaviest note', () => {
  it('picks the note with the largest body', () => {
    expect(
      heaviestNote([
        { id: 'a', title: 'Small', markdownBytes: 120 },
        { id: 'b', title: 'Heavy', markdownBytes: 9_000 },
        { id: 'c', title: 'Medium', markdownBytes: 1_000 },
      ])
    ).toEqual({ id: 'b', title: 'Heavy', bytes: 9_000 })
  })

  it('names nothing rather than something empty', () => {
    expect(heaviestNote([])).toBeNull()
    expect(heaviestNote([{ id: 'a', title: 'Empty', markdownBytes: 0 }])).toBeNull()
    expect(heaviestNote([{ id: 'a', title: 'No size' }])).toBeNull()
  })
})
