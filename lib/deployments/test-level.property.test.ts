import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgType, TestLevel } from '../storage/types'
import { selectTestLevel } from './run-gate'

// Feature: salesforce-cli-integration, Property 14
// Test level is forced for production.
// **Validates: Requirements 9.3, 9.4, 11.2**

const orgTypes: OrgType[] = ['production', 'sandbox', 'scratch']
const testLevels: TestLevel[] = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']

const orgTypeArb = fc.constantFrom(...orgTypes)
const requestedArb = fc.option(fc.constantFrom(...testLevels), { nil: undefined })

describe('Property 14: Test level is forced for production', () => {
  it('returns RunLocalTests for production, else the requested level or NoTestRun', () => {
    fc.assert(
      fc.property(orgTypeArb, requestedArb, (target, requested) => {
        const level = selectTestLevel(target, requested)
        if (target === 'production') {
          expect(level).toBe('RunLocalTests')
        } else {
          expect(level).toBe(requested ?? 'NoTestRun')
        }
      }),
      { numRuns: 200 },
    )
  })
})
