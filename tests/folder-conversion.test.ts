import { describe, expect, it } from 'vitest'
import {
  BACKUP_RETENTION_DAYS,
  PITR_RETENTION_DAYS,
  formatFullEncryptionDate,
  fullEncryptionDate,
  isFmd1String,
  sealNoteBody,
} from '../src/lib/encryptedNotes'
import { aesKey, randomKey } from '../src/lib/fmd1'

describe('folder conversion helpers', () => {
  it('computes full encryption date using PITR and backup retention windows', () => {
    expect(PITR_RETENTION_DAYS).toBe(7)
    expect(BACKUP_RETENTION_DAYS).toBe(7)

    const start = new Date('2026-12-29T12:00:00Z')
    const full = fullEncryptionDate(start)
    expect(full.toISOString()).toBe('2027-01-05T12:00:00.000Z')
    expect(formatFullEncryptionDate(start)).toBe('2027-01-05')

    // Timestampish input (Firestore serverTimestamp shape)
    expect(formatFullEncryptionDate({ seconds: Math.floor(start.getTime() / 1000) })).toBe(
      '2027-01-05'
    )
    // Numeric ms input
    expect(formatFullEncryptionDate(start.getTime())).toBe('2027-01-05')
  })

  it('distinguishes valid fmd1 envelopes from plaintext', async () => {
    const ck = await aesKey(randomKey())
    const sealed = await sealNoteBody(ck, 'n1', 'secret text')
    expect(isFmd1String(sealed)).toBe(true)

    expect(isFmd1String('plain markdown')).toBe(false)
    expect(isFmd1String('')).toBe(false)
    expect(isFmd1String(null)).toBe(false)
    expect(isFmd1String(123)).toBe(false)
  })
})
