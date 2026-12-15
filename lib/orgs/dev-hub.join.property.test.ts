/**
 * Property 12: Scratch org list join.
 *
 * For all generated sets of ActiveScratchOrg records, `sf org list` entries,
 * Managed_Scratch_Org records, and Environments, `joinScratchOrgs` returns one
 * row per ActiveScratchOrg record, plus one row per locally authorized scratch
 * org that is expired or absent from the Dev_Hub. Each row's `authorized`,
 * `managed`, `environment`, and `expired` flags equal membership of its
 * username in the corresponding input.
 *
 * **Validates: Requirements 5.2, 5.3, 5.5**
 */

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { joinScratchOrgs } from './dev-hub'
import type { ActiveScratchOrgRecord } from './gateway'
import type { AuthorizedOrg } from '../salesforce/gateway'
import type { Environment, ManagedScratchOrg } from '../storage/types'

const BASES = ['a@x.com', 'b@x.com', 'test-c@scratch.org', 'dev.d@scratch.org', 'e@y.io']

const lower = (s: string) => s.toLowerCase()

/** A username from a small pool, with random letter case so collisions and case variants are common. */
const usernameArb = fc
  .tuple(fc.constantFrom(...BASES), fc.array(fc.boolean(), { minLength: 32, maxLength: 32 }))
  .map(([base, mask]) => [...base].map((ch, i) => (mask[i] ? ch.toUpperCase() : ch)).join(''))

const dateArb = fc
  .date({ min: new Date('2024-01-01T00:00:00Z'), max: new Date('2030-12-31T00:00:00Z'), noInvalidDate: true })
  .map((d) => d.toISOString().slice(0, 10))

const recordArb: fc.Arbitrary<Omit<ActiveScratchOrgRecord, 'id'>> = fc.record({
  username: usernameArb,
  orgId: fc.integer({ min: 0, max: 999_999 }).map((n) => `00D${String(n).padStart(12, '0')}`),
  edition: fc.constantFrom('Developer', 'Enterprise'),
  createdBy: fc.constantFrom('admin@hub.com', 'other@hub.com'),
  createdDate: dateArb,
  expirationDate: dateArb,
})

const orgArb: fc.Arbitrary<AuthorizedOrg> = fc.record({
  username: usernameArb,
  alias: fc.option(fc.constantFrom('alpha', 'beta', 'gamma'), { nil: null }),
  orgId: fc.option(fc.constant('00Dlocal'), { nil: null }),
  instanceUrl: fc.constant(null),
  isSandbox: fc.boolean(),
  isScratch: fc.boolean(),
  connectedStatus: fc.constantFrom('Connected', 'RefreshTokenAuthError'),
  isDevHub: fc.boolean(),
  isExpired: fc.boolean(),
  expirationDate: fc.option(dateArb, { nil: null }),
})

const managedArb: fc.Arbitrary<Omit<ManagedScratchOrg, 'id'>> = fc.record({
  mode: fc.constant('local' as ManagedScratchOrg['mode']),
  username: usernameArb,
  orgId: fc.constant('00Dmanaged'),
  alias: fc.option(fc.constantFrom('m1', 'm2'), { nil: null }),
  devHubUsername: fc.constant('hub@x.com'),
  expirationDate: dateArb,
  operationId: fc.constant(null),
  createdAt: fc.constant('2025-01-01T00:00:00.000Z'),
  deletedAt: fc.option(fc.constant('2025-02-01T00:00:00.000Z'), { nil: null }),
})

const envArb: fc.Arbitrary<Omit<Environment, 'id' | 'position'>> = fc.record({
  username: usernameArb,
  alias: fc.constant(null),
  label: fc.constantFrom('Dev', 'QA'),
  orgType: fc.constant('scratch' as Environment['orgType']),
  instanceUrl: fc.constant(null),
  mode: fc.constant('local' as Environment['mode']),
  createdAt: fc.constant('2025-01-01T00:00:00.000Z'),
  removedAt: fc.option(fc.constant('2025-03-01T00:00:00.000Z'), { nil: null }),
})

const inputArb = fc.record({
  records: fc.array(recordArb, { maxLength: 6 }).map((rs) => rs.map((r, i) => ({ ...r, id: `2SR${i}` }))),
  orgList: fc.array(orgArb, { maxLength: 8 }),
  managed: fc.array(managedArb, { maxLength: 6 }).map((ms) => ms.map((m, i) => ({ ...m, id: `m${i}` }))),
  environments: fc
    .array(envArb, { maxLength: 6 })
    .map((es) => es.map((e, i) => ({ ...e, id: `env${i}`, position: i }))),
})

describe('Property 12: Scratch org list join', () => {
  it('returns record rows then local-only rows, with flags equal to input membership', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const rows = joinScratchOrgs(input)

        const recordKeys = new Set(input.records.map((r) => lower(r.username)))
        // Local-only rows: first occurrence of each scratch username in sf org list order, without a record.
        const localOnly: AuthorizedOrg[] = []
        const added = new Set<string>()
        for (const o of input.orgList) {
          const k = lower(o.username)
          if (!o.isScratch || recordKeys.has(k) || added.has(k)) continue
          added.add(k)
          localOnly.push(o)
        }

        expect(rows).toHaveLength(input.records.length + localOnly.length)

        // One row per record, in input order (R5.2).
        input.records.forEach((r, i) => {
          const row = rows[i]
          expect(row.username).toBe(r.username)
          expect(row.recordId).toBe(r.id)
          expect(row.inDevHub).toBe(true)
        })

        // Then local-only scratch orgs in sf org list order (R5.3, R5.5).
        localOnly.forEach((o, j) => {
          const row = rows[input.records.length + j]
          expect(row.username).toBe(o.username)
          expect(row.recordId).toBeNull()
          expect(row.inDevHub).toBe(false)
        })

        // Local-only rows never repeat a username or duplicate a record row.
        const localKeys = rows.slice(input.records.length).map((r) => lower(r.username))
        expect(new Set(localKeys).size).toBe(localKeys.length)
        for (const k of localKeys) expect(recordKeys.has(k)).toBe(false)

        // Flags equal membership, case-insensitively.
        for (const row of rows) {
          const k = lower(row.username)
          const firstOrg = input.orgList.find((o) => lower(o.username) === k)
          const liveEnv = input.environments.find((e) => e.removedAt === null && lower(e.username) === k)
          expect(row.authorized).toBe(firstOrg !== undefined)
          expect(row.managed).toBe(input.managed.some((m) => m.deletedAt === null && lower(m.username) === k))
          expect(row.environment).toBe(liveEnv !== undefined)
          expect(row.environmentId).toBe(liveEnv?.id ?? null)
          expect(row.expired).toBe(firstOrg?.isExpired === true)
        }
      }),
      { numRuns: 200 },
    )
  })
})
