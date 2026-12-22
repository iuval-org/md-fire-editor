import { describe, expect, it } from 'vitest'
import {
  FREE_TIER,
  agentOpsAllowed,
  agentOpsUsed,
  dailyCharge,
  dailyChargeBreakdown,
  dailyCostBreakdown,
  durationLabel,
  freeTierStatus,
  humanOpsAllowed,
  humanOpsUsed,
  quotaLine,
  quotaWarning,
  renewalCountdown,
  renewalCountdownLabel,
  unlimitedQuota,
} from '../src/lib/quota'
import {
  RATE_BACKUP_GIB_MONTH,
  RATE_PITR_GIB_MONTH,
  RATE_STORAGE_GIB_MONTH,
  RATE_WRITES_PER_100K,
} from '../src/lib/usage'

const GIB = 1024 ** 3
/** Un bloque del CRDT cada 350 ms: el throttle del editor. */
const BLOCK_MS = 350

describe('free tier quota', () => {
  it('keeps the published daily limits, one per use', () => {
    expect(FREE_TIER.storageBytes).toBe(100 * 1024 * 1024)
    expect(FREE_TIER.humanOpsPerDay).toBe(6_000)
    expect(FREE_TIER.agentOpsPerDay).toBe(700)
  })

  it('computes a quota line', () => {
    const line = quotaLine(50, 100)
    expect(line.used).toBe(50)
    expect(line.percent).toBeCloseTo(0.5)
    expect(line.over).toBe(false)
  })

  it('clamps negative input and caps the bar at 100%', () => {
    expect(quotaLine(-10, 100).used).toBe(0)
    expect(quotaLine(50, 100).percent).toBeCloseTo(0.5)
    expect(quotaLine(150, 100).percent).toBe(1)
    expect(quotaLine(150, 100).over).toBe(true)
    expect(quotaLine(50, 0).percent).toBe(1)
  })

  it('flags a soft warning at 80% and a hard warning past the limit', () => {
    expect(quotaWarning(quotaLine(79, 100))).toBe('none')
    expect(quotaWarning(quotaLine(80, 100))).toBe('soft')
    expect(quotaWarning(quotaLine(101, 100))).toBe('hard')
  })

  it('reads the two daily quota lines apart', () => {
    const status = freeTierStatus({
      storageBytes: FREE_TIER.storageBytes / 2,
      humanOps: FREE_TIER.humanOpsPerDay / 2,
      agentOps: FREE_TIER.agentOpsPerDay,
    })
    expect(status.storage.percent).toBeCloseTo(0.5)
    expect(status.human.percent).toBeCloseTo(0.5)
    expect(status.agent.percent).toBe(1)
    expect(status.human.used).toBe(FREE_TIER.humanOpsPerDay / 2)
    expect(status.agent.used).toBe(FREE_TIER.agentOpsPerDay)
  })

  it('treats missing usage as zero', () => {
    const status = freeTierStatus(null)
    expect(status.storage.used).toBe(0)
    expect(status.human.used).toBe(0)
    expect(status.agent.used).toBe(0)
    expect(humanOpsUsed(null)).toBe(0)
    expect(agentOpsUsed(null)).toBe(0)
  })

  it('gives admins an unlimited quota and no warning', () => {
    const status = freeTierStatus(
      { storageBytes: 10 ** 12, humanOps: 10 ** 9, agentOps: 10 ** 9 },
      true
    )
    expect(status.storage.unlimited).toBe(true)
    expect(status.human.unlimited).toBe(true)
    expect(status.agent.unlimited).toBe(true)
    expect(status.storage.used).toBe(10 ** 12)
    expect(quotaWarning(status.storage)).toBe('none')
    expect(humanOpsAllowed({ humanOps: 10 ** 9 }, true)).toBe(true)
    expect(agentOpsAllowed({ agentOps: 10 ** 9 }, true)).toBe(true)
    expect(unlimitedQuota(5).unlimited).toBe(true)
  })

  it('charges only the usage over the daily quota', () => {
    const within = { writes: 700, deletes: 0, reads: 10_000, storageBytes: 0, bytesRead: 0 }
    expect(dailyCharge(within)).toBe(0)
    const over = {
      writes: FREE_TIER.humanOpsPerDay + 100_000,
      deletes: 0,
      reads: 10_000,
      storageBytes: 0,
      bytesRead: 0,
    }
    // 100k writes over the quota at the published rate, reads are free.
    expect(dailyCharge(over)).toBeCloseTo(0.5, 8)
    expect(dailyCharge(over, true)).toBe(0)
  })
})

describe('the human writing quota', () => {
  it('30 minutes of continuous typing do not reach the wall', () => {
    const halfHour = Math.round((30 * 60 * 1000) / BLOCK_MS)
    expect(halfHour).toBeGreaterThan(5_000)
    expect(halfHour).toBeLessThan(FREE_TIER.humanOpsPerDay)
    expect(humanOpsAllowed({ humanOps: halfHour })).toBe(true)
    expect(freeTierStatus({ humanOps: halfHour }).human.over).toBe(false)
  })

  it('a month of that habit costs the app under $0.20', () => {
    const halfHour = Math.round((30 * 60 * 1000) / BLOCK_MS)
    const writes = halfHour * 30
    const writesCost = (writes / 100_000) * RATE_WRITES_PER_100K
    const gib = FREE_TIER.storageBytes / GIB
    const storageCost =
      gib * (RATE_STORAGE_GIB_MONTH + RATE_PITR_GIB_MONTH + RATE_BACKUP_GIB_MONTH)
    expect(writesCost + storageCost).toBeLessThanOrEqual(0.2)
  })

  it('stops at its own cap', () => {
    expect(humanOpsAllowed({ humanOps: FREE_TIER.humanOpsPerDay })).toBe(true)
    expect(humanOpsAllowed({ humanOps: FREE_TIER.humanOpsPerDay + 1 })).toBe(false)
  })
})

describe('the agent quota', () => {
  it('stops a loop at 700 operations a day', () => {
    expect(agentOpsAllowed({ agentOps: FREE_TIER.agentOpsPerDay })).toBe(true)
    expect(agentOpsAllowed({ agentOps: FREE_TIER.agentOpsPerDay + 1 })).toBe(false)
  })

  it('an agent loop never touches the human quota', () => {
    const agentOnly = { humanOps: 0, agentOps: FREE_TIER.agentOpsPerDay + 1 }
    expect(agentOpsAllowed(agentOnly)).toBe(false)
    expect(humanOpsAllowed(agentOnly)).toBe(true)
    const status = freeTierStatus(agentOnly)
    expect(status.human.used).toBe(0)
    expect(status.human.over).toBe(false)
    expect(status.agent.over).toBe(true)
  })

  it('human writing never touches the agent quota', () => {
    const humanOnly = { humanOps: FREE_TIER.humanOpsPerDay + 1, agentOps: 0 }
    expect(humanOpsAllowed(humanOnly)).toBe(false)
    expect(agentOpsAllowed(humanOnly)).toBe(true)
    const status = freeTierStatus(humanOnly)
    expect(status.agent.used).toBe(0)
    expect(status.agent.over).toBe(false)
  })
})

describe('plan activo (D15)', () => {
  const heavy = {
    writes: FREE_TIER.humanOpsPerDay * 2,
    deletes: 1_000,
    reads: 0,
    storageBytes: FREE_TIER.storageBytes / 2,
    bytesRead: 0,
    humanOps: FREE_TIER.humanOpsPerDay * 2,
    agentOps: 0,
  }

  it('apaga el medidor humano y deja los otros dos como estaban', () => {
    const status = freeTierStatus(heavy, false, true)
    expect(status.human.unlimited).toBe(true)
    expect(status.human.over).toBe(false)
    // Los agentes siguen en prepago y el storage sigue siendo antabuso.
    expect(status.agent.unlimited).toBeUndefined()
    expect(status.storage.unlimited).toBeUndefined()
    expect(status.storage.percent).toBeCloseTo(0.5)
  })

  it('no muestra un cargo que el proxy no debitó', () => {
    expect(dailyCharge(heavy, false)).toBeGreaterThan(0)
    expect(dailyCharge(heavy, false, true)).toBe(0)
    expect(dailyChargeBreakdown(heavy, false, true).total).toBe(0)
    expect(dailyCostBreakdown(heavy, false, true).writes).toBe(0)
  })
})

/**
 * The reset as a state machine, not a timestamp (issue #33).
 *
 * `docs/prepaid-usage-model.md` §4 invariant 3: the cut names the renewal. A
 * countdown that can print "in 0s", or a negative one, is worse than no
 * countdown at all, so the three states are fixed here and the panel only
 * formats them.
 */
describe('the reset countdown', () => {
  const NOW = new Date('2026-11-23T20:48:00.000Z')
  const NEXT_MIDNIGHT = '2026-11-24T00:00:00.000Z'

  it('counts down to the instant the proxy sent', () => {
    const countdown = renewalCountdown(NEXT_MIDNIGHT, NOW)
    expect(countdown.state).toBe('in')
    // 3 h 12 min, in milliseconds.
    expect(countdown.ms).toBe(3 * 3600_000 + 12 * 60_000)
    expect(countdown.at.toISOString()).toBe(NEXT_MIDNIGHT)
    expect(renewalCountdownLabel(countdown)).toBe('Resets in 3 h 12 min')
  })

  it('falls back to the UTC rule when renewsAt is missing', () => {
    const countdown = renewalCountdown(null, NOW)
    expect(countdown.at.toISOString()).toBe(NEXT_MIDNIGHT)
    expect(countdown.ms).toBe(3 * 3600_000 + 12 * 60_000)
    expect(countdown.state).toBe('in')
  })

  it('never renders a negative or stale value for a renewsAt in the past', () => {
    const countdown = renewalCountdown('2026-11-23T00:00:00.000Z', NOW)
    expect(countdown.ms).toBeGreaterThan(0)
    // The rule takes over: the next UTC midnight, not the instant that passed.
    expect(countdown.at.toISOString()).toBe(NEXT_MIDNIGHT)
    expect(renewalCountdownLabel(countdown)).not.toContain('-')
  })

  it('says "now" at the instant itself and "momentarily" under a minute', () => {
    expect(renewalCountdown(NOW.toISOString(), NOW).state).toBe('now')
    expect(renewalCountdownLabel(renewalCountdown(NOW.toISOString(), NOW))).toBe('Resets now')

    const soon = new Date(NOW.getTime() + 30_000).toISOString()
    const countdown = renewalCountdown(soon, NOW)
    expect(countdown.state).toBe('momentarily')
    expect(renewalCountdownLabel(countdown)).toBe('Resets momentarily')
  })

  it('treats a garbage renewsAt as missing', () => {
    const countdown = renewalCountdown('not-a-date', NOW)
    expect(countdown.at.toISOString()).toBe(NEXT_MIDNIGHT)
    expect(countdown.state).toBe('in')
  })

  it('writes durations in the catalogue, from hours down to seconds', () => {
    expect(durationLabel(3 * 3600_000 + 12 * 60_000)).toBe('3 h 12 min')
    expect(durationLabel(2 * 3600_000)).toBe('2 h')
    expect(durationLabel(45 * 60_000)).toBe('45 min')
    expect(durationLabel(40_000)).toBe('40 s')
    expect(durationLabel(-5_000)).toBe('0 s')
  })
})
