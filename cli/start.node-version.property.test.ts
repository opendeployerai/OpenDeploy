// Property 4: The Node version gate matches a reference comparison.
// **Validates: Requirements 3.9**
//
// For every version `vX.Y.Z` (with or without the `v`, optionally carrying a
// prerelease/build suffix), `checkNodeVersion` is ok iff (X,Y,Z) >= (24,15,0)
// lexicographically. When not ok, the message names the running version and
// 24.15.0. The reference comparison is written out here, not imported.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkNodeVersion } from './start'

const RUNS = 300

function referenceOk(x: number, y: number, z: number): boolean {
  if (x !== 24) return x > 24
  if (y !== 15) return y > 15
  return z >= 0
}

// Biased toward the 24.15.0 boundary, with occasional far-away values.
const major = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 23, max: 25 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 99 }) },
)
const minor = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 14, max: 16 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 99 }) },
)
const patch = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 2 }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 999 }) },
)
const prefix = fc.constantFrom('v', '')
const suffix = fc.oneof(
  { weight: 3, arbitrary: fc.constant('') },
  { weight: 1, arbitrary: fc.stringMatching(/^-[0-9A-Za-z.]{1,12}$/) },
  { weight: 1, arbitrary: fc.stringMatching(/^\+[0-9A-Za-z.]{1,12}$/) },
)

describe('Property 4: node version gate matches reference comparison', () => {
  it('ok iff (X,Y,Z) >= (24,15,0); rejection names both versions', () => {
    fc.assert(
      fc.property(prefix, major, minor, patch, suffix, (p, x, y, z, s) => {
        const v = `${p}${x}.${y}.${z}${s}`
        const r = checkNodeVersion(v)
        const expected = referenceOk(x, y, z)
        expect(r.ok).toBe(expected)
        if (!r.ok) {
          expect(r.message).toContain(`${x}.${y}.${z}`)
          expect(r.message).toContain('24.15.0')
        }
      }),
      { numRuns: RUNS },
    )
  })
})
