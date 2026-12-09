import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LEVEL_ORDER, lowest, rank, type AgentAccessLevel } from './levels'
// Feature: mcp-server, Property 4
// Agent_Access resolution is monotone: the lowest applicable level governs,
// and `off` always hides.
// **Validates: Requirements 6.6, 6.7**
//
// `authorize` (task 4.6) is not written yet, so this tests the resolution
// step it relies on: `lowest` over the levels of every named target.

const RUNS = { numRuns: 200 }

const levelArb: fc.Arbitrary<AgentAccessLevel> = fc.constantFrom(...LEVEL_ORDER)
const levelsArb = fc.array(levelArb, { maxLength: 12 })
const nonEmptyLevelsArb = fc.array(levelArb, { minLength: 1, maxLength: 12 })

describe('Property 4: lowest applicable level governs', () => {
  it('returns the minimum rank of a non-empty list, and that level is in the list', () => {
    fc.assert(
      fc.property(nonEmptyLevelsArb, (levels) => {
        const result = lowest(levels)
        expect(levels).toContain(result)
        expect(rank(result)).toBe(Math.min(...levels.map(rank)))
      }),
      RUNS,
    )
  })

  it('returns full-with-approval for an empty list and never exceeds it otherwise', () => {
    fc.assert(
      fc.property(levelsArb, (levels) => {
        const result = lowest(levels)
        if (levels.length === 0) expect(result).toBe('full-with-approval')
        else expect(levels).toContain(result)
        expect(rank(result)).toBeLessThanOrEqual(rank('full-with-approval'))
      }),
      RUNS,
    )
  })

  it('does not depend on the order the levels are supplied in', () => {
    fc.assert(
      fc.property(
        levelsArb.chain((levels) => fc.tuple(fc.constant(levels), fc.shuffledSubarray(levels, { minLength: levels.length, maxLength: levels.length }))),
        ([levels, shuffled]) => {
          expect(lowest(shuffled)).toBe(lowest(levels))
        },
      ),
      RUNS,
    )
  })

  it('is monotone: adding a level never raises the result', () => {
    fc.assert(
      fc.property(levelsArb, levelArb, fc.nat(), (levels, extra, at) => {
        const position = levels.length === 0 ? 0 : at % (levels.length + 1)
        const extended = [...levels.slice(0, position), extra, ...levels.slice(position)]
        const before = lowest(levels)
        const after = lowest(extended)
        expect(rank(after)).toBeLessThanOrEqual(rank(before))
        expect(rank(after)).toBeLessThanOrEqual(rank(extra))
        expect(rank(after)).toBe(Math.min(rank(before), rank(extra)))
      }),
      RUNS,
    )
  })

  it('returns off whenever any named level is off', () => {
    fc.assert(
      fc.property(levelsArb, fc.nat(), (levels, at) => {
        const position = at % (levels.length + 1)
        const withOff: AgentAccessLevel[] = [...levels.slice(0, position), 'off', ...levels.slice(position)]
        expect(lowest(withOff)).toBe('off')
      }),
      RUNS,
    )
  })

  it('returns off only when some named level is off', () => {
    fc.assert(
      fc.property(levelsArb, (levels) => {
        expect(lowest(levels) === 'off').toBe(levels.includes('off'))
      }),
      RUNS,
    )
  })
})
