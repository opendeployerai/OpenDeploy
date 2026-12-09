// Property-based test for the audit retention range of agentSettings.set.
// Feature: mcp-server, Property 45: Only a retention period from 1 to 3650 days is accepted
//
// **Validates: Requirements 23.4, 23.5**
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend } from './agent-contract-harness'
import { StorageConstraintError } from './errors'
import { AUDIT_RETENTION_MAX_DAYS, AUDIT_RETENTION_MIN_DAYS } from './types'

const inRange = fc.integer({ min: AUDIT_RETENTION_MIN_DAYS, max: AUDIT_RETENTION_MAX_DAYS })

/** Any number at all, weighted toward the boundaries and the values a form could send. */
const candidate: fc.Arbitrary<number> = fc.oneof(
  inRange,
  fc.constantFrom(
    0,
    1,
    2,
    3649,
    3650,
    3651,
    -1,
    -0,
    0.5,
    1.5,
    3649.9,
    3650.0001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
    Number.EPSILON,
  ),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.double({ min: -10_000, max: 10_000, noNaN: true }),
  fc.double(),
)

function accepted(days: number): boolean {
  return Number.isInteger(days) && days >= AUDIT_RETENTION_MIN_DAYS && days <= AUDIT_RETENTION_MAX_DAYS
}

describe.each(AGENT_BACKEND_NAMES)('Property 45 (%s): retention range', (name) => {
  let backend: AgentBackend

  beforeAll(() => {
    backend = openAgentBackend(name)
  })
  afterAll(() => {
    backend.dispose()
  })

  it('stores a retention period if and only if it is a whole number from 1 to 3650, else changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(inRange, candidate, fc.boolean(), async (prior, days, enabled) => {
        const { storage } = backend
        // A known valid starting point, so "unchanged" is checked against a real stored value.
        await storage.agentSettings.set({ auditRetentionDays: prior })
        const before = await storage.agentSettings.get()
        expect(before.auditRetentionDays).toBe(prior)

        let error: unknown = null
        try {
          await storage.agentSettings.set({ enabled, auditRetentionDays: days })
        } catch (e) {
          error = e
        }
        const after = await storage.agentSettings.get()

        if (accepted(days)) {
          expect(error).toBeNull()
          expect(after).toEqual({ ...before, enabled, auditRetentionDays: days })
        } else {
          expect(error).toBeInstanceOf(StorageConstraintError)
          expect((error as StorageConstraintError).constraint).toBe('audit_retention_range')
          // The whole patch is rejected: neither the retention nor the other field changes.
          expect(after).toEqual(before)
        }
      }),
      { numRuns: 200 },
    )
  })
})
