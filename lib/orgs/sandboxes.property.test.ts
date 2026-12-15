/**
 * Property test for the sandbox list join (design Property 19).
 *
 * Feature: org-lifecycle-management, Property 19: Sandbox list shows the latest process
 * **Validates: Requirements 10.1, 10.2**
 */

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { joinSandboxes, sandboxStatusKind } from './sandboxes'
import { SANDBOX_LICENSE_TYPES } from './args'
import type { SandboxInfoRecord, SandboxProcessRecord } from './gateway'

const NAME_POOL = ['dev', 'uat', 'qa1', 'fullcopy', 'partial2']

/** A pool name with each letter randomly upper- or lower-cased. */
const anyCaseName = fc
  .tuple(fc.constantFrom(...NAME_POOL), fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }))
  .map(([name, flips]) =>
    name
      .split('')
      .map((ch, i) => (flips[i] ? ch.toUpperCase() : ch))
      .join(''),
  )

/** Fixed dates make same-time ties likely; the two forms of one instant differ as strings. */
const FIXED_DATES = [
  '2024-01-01T00:00:00.000Z',
  '2024-01-01T00:00:00Z',
  '2024-06-15T12:30:00.000+0000',
  '2025-03-02T08:00:00.000Z',
]

const createdDate = fc.oneof(
  fc.constantFrom(...FIXED_DATES),
  fc
    .date({ min: new Date('2020-01-01T00:00:00Z'), max: new Date('2030-01-01T00:00:00Z'), noInvalidDate: true })
    .map((d) => d.toISOString()),
  // Undated or unparseable values.
  fc.constantFrom('', 'not-a-date', 'pending'),
)

const sandboxInfo: fc.Arbitrary<SandboxInfoRecord> = fc.record({
  id: fc.string({ minLength: 1, maxLength: 18 }),
  name: anyCaseName,
  licenseType: fc.constantFrom(...SANDBOX_LICENSE_TYPES),
  description: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
})

const sandboxProcess: fc.Arbitrary<SandboxProcessRecord> = fc.record({
  name: anyCaseName,
  status: fc.constantFrom('Pending', 'Processing', 'Copying', 'Activating', 'Completed', 'Error', 'Discarded'),
  copyProgress: fc.integer({ min: 0, max: 100 }),
  createdDate,
})

function timeOf(value: string): number {
  const t = Date.parse(value)
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t
}

describe('Property 19: Sandbox list shows the latest process', () => {
  it('returns one row per SandboxInfo with the latest matching process', () => {
    fc.assert(
      fc.property(
        fc.array(sandboxInfo, { maxLength: 6 }),
        fc.array(sandboxProcess, { maxLength: 15 }),
        (infos, processes) => {
          const rows = joinSandboxes(infos, processes)

          // One row per SandboxInfo, in input order, with its fields kept.
          expect(rows).toHaveLength(infos.length)

          rows.forEach((row, i) => {
            const info = infos[i]
            expect(row).toMatchObject(info)

            const matching = processes.filter((p) => p.name.toLowerCase() === info.name.toLowerCase())

            if (matching.length === 0) {
              expect(row.status).toBeNull()
              expect(row.copyProgress).toBeNull()
              expect(row.processCreatedDate).toBeNull()
              expect(row.statusKind).toBeNull()
              return
            }

            expect(row.processCreatedDate).not.toBeNull()
            const chosenDate = row.processCreatedDate as string

            // No matching process is later; undated ones rank below dated ones.
            const maxTime = Math.max(...matching.map((p) => timeOf(p.createdDate)))
            expect(timeOf(chosenDate)).toBe(maxTime)

            // Among processes at the latest time, the larger ISO string decides.
            const atMax = matching.filter((p) => timeOf(p.createdDate) === maxTime)
            const maxString = atMax.reduce((m, p) => (p.createdDate > m ? p.createdDate : m), atMax[0].createdDate)
            expect(chosenDate).toBe(maxString)

            // An exact tie keeps the record seen first.
            const expected = matching.find((p) => p.createdDate === chosenDate) as SandboxProcessRecord
            expect(row.status).toBe(expected.status)
            expect(row.copyProgress).toBe(expected.copyProgress)
            expect(row.statusKind).toBe(sandboxStatusKind(expected.status))
          })
        },
      ),
      { numRuns: 200 },
    )
  })
})
