import { describe, expect, it } from 'vitest'
import {
  CREDIT_PACKS,
  EXTRA_STORAGE_PRICE_PER_GB_MONTH,
  AGENT_OPS_PRICE_PER_100K,
  creditExpiryDate,
  isLowBalance,
  needsTopUp,
} from '../src/lib/credits'
import { CREDIT_EXPIRY_MONTHS, LOW_BALANCE_USD } from '../src/lib/usage'

describe('prepaid credits', () => {
  it('offers packs that expire after 24 months', () => {
    // Packs: $5 para uso real y $20, el que sostiene el margen. El de $1 se
    // retiró: con el fee del MoR deja 45 % neto.
    expect([...CREDIT_PACKS]).toEqual([5, 20])
    expect(CREDIT_EXPIRY_MONTHS).toBe(24)
    expect(creditExpiryDate(new Date('2026-11-22T00:00:00Z')).toISOString()).toBe(
      '2028-11-01T00:00:00.000Z'
    )
  })

  it('prices agent operations and extra storage at the published rates', () => {
    expect(AGENT_OPS_PRICE_PER_100K).toBe(0.5)
    expect(EXTRA_STORAGE_PRICE_PER_GB_MONTH).toBe(0.6)
  })

  it('warns only while the balance is under a dollar', () => {
    expect(LOW_BALANCE_USD).toBe(1)
    expect(isLowBalance(null)).toBe(false)
    expect(isLowBalance({ balanceUsd: 0 })).toBe(true)
    expect(isLowBalance({ balanceUsd: 0.99 })).toBe(true)
    expect(isLowBalance({ balanceUsd: 1 })).toBe(false)
    expect(isLowBalance({ balanceUsd: 5 })).toBe(false)
  })

  it('does not need a top-up without credits or without an estimated cost', () => {
    expect(needsTopUp(null, 0.5)).toBe(false)
    expect(needsTopUp({ balanceUsd: 0 }, 0)).toBe(false)
  })

  it('needs a top-up when the balance is below the estimated cost', () => {
    const credits = { balanceUsd: 0.2 }
    expect(needsTopUp(credits, 0.5)).toBe(true)
    expect(needsTopUp({ ...credits, balanceUsd: 2 }, 0.5)).toBe(false)
  })
})
