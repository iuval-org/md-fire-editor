// The Firestore index spec, as a test.
//
// `firestore.indexes.json` is applied with `firebase deploy`, and `--force` makes
// the project match the file. So an entry removed from this file is an index (or
// a TTL policy) deleted from production the next time someone passes `--force`.
//
// The two `fieldOverrides` here are TTL policies: Firestore deletes expired
// documents itself, which is what keeps `presence` heartbeats and `events` from
// growing forever. They were created in the console, which is why they drifted
// from this file and why every deploy printed "2 field overrides defined in your
// project that are not present in your firestore indexes file". Declaring them
// is the fix; deleting them would stop the expiry while leaving the console
// looking fine.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

type FieldOverride = {
  collectionGroup: string
  fieldPath: string
  ttl?: boolean
  indexes: Array<{ order?: string; arrayConfig?: string; queryScope: string }>
}

const spec = JSON.parse(readFileSync(resolve(ROOT, 'firestore.indexes.json'), 'utf8')) as {
  indexes: unknown[]
  fieldOverrides: FieldOverride[]
}

/** The TTL policies that exist in the project, by collection and field. */
const TTL_FIELDS = [
  { collectionGroup: 'events', fieldPath: 'expireAt' },
  { collectionGroup: 'presence', fieldPath: 'updatedAt' },
  // Recibos de idempotencia del proxy (`proxyOps/{uid}_{opId}`): sin TTL se
  // acumulan para siempre.
  { collectionGroup: 'proxyOps', fieldPath: 'expireAt' },
] as const

describe('the firestore index spec', () => {
  it('declares the TTL policies that run in production', () => {
    for (const { collectionGroup, fieldPath } of TTL_FIELDS) {
      const override = spec.fieldOverrides.find(
        (entry) => entry.collectionGroup === collectionGroup && entry.fieldPath === fieldPath
      )
      // Missing here means a `--force` deploy deletes the TTL policy.
      expect(override, `${collectionGroup}/${fieldPath}`).toBeDefined()
      expect(override?.ttl, `${collectionGroup}/${fieldPath} must keep ttl: true`).toBe(true)
    }
  })

  it('declares every single-field index the project has, or the spec will not match', () => {
    // firebase-tools compares index *count* and modes, not just the field name: a
    // partial entry makes the CLI rewrite the override on every deploy.
    for (const { collectionGroup, fieldPath } of TTL_FIELDS) {
      const override = spec.fieldOverrides.find(
        (entry) => entry.collectionGroup === collectionGroup && entry.fieldPath === fieldPath
      )
      const modes = override?.indexes.map((index) => index.order ?? index.arrayConfig) ?? []
      expect(modes.sort(), `${collectionGroup}/${fieldPath}`).toEqual(
        ['ASCENDING', 'CONTAINS', 'DESCENDING'].sort()
      )
      for (const index of override?.indexes ?? []) {
        expect(index.queryScope).toBe('COLLECTION')
      }
    }
  })

  it('keeps the composite indexes the queries need', () => {
    // Ordered memberships are read by `memberIds CONTAINS ... ORDER BY`; without
    // these, the sidebar query fails at runtime rather than at deploy time.
    const composite = spec.indexes as Array<{
      collectionGroup: string
      fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>
    }>
    const has = (collectionGroup: string, fieldPath: string) =>
      composite.some(
        (index) =>
          index.collectionGroup === collectionGroup &&
          index.fields.some((field) => field.fieldPath === fieldPath)
      )
    expect(has('notes', 'memberIds'), 'notes by membership').toBe(true)
    expect(has('folders', 'memberIds'), 'folders by membership').toBe(true)
    expect(has('notes', 'folderId'), 'notes in a folder').toBe(true)
    expect(has('agents', 'ownerUid'), 'agents by owner').toBe(true)
  })
})
