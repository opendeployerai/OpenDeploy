import { describe, expect, it } from 'vitest'
import fc from 'fast-check'

import { canConfirm } from './confirm'
import { canConfirm as reviewCanConfirm } from './review-view'
import { typedLabelMatches } from '../pipeline/pipeline-view'

describe('canConfirm (shared typed-label check)', () => {
  it('accepts only the exact label: same case, no trimming', () => {
    expect(canConfirm('Production', 'Production')).toBe(true)
    expect(canConfirm('production', 'Production')).toBe(false)
    expect(canConfirm(' Production', 'Production')).toBe(false)
    expect(canConfirm('Production\n', 'Production')).toBe(false)
  })

  it('never matches an empty typed value or a missing label', () => {
    expect(canConfirm('', 'Production')).toBe(false)
    expect(canConfirm('', '')).toBe(false)
    expect(canConfirm('x', null)).toBe(false)
  })

  it('is the same function the review and promotion screens use', () => {
    expect(reviewCanConfirm).toBe(canConfirm)
    expect(typedLabelMatches).toBe(canConfirm)
  })

  it('equals exact string equality for any non-empty label', () => {
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), (typed, label) => {
        expect(canConfirm(typed, label)).toBe(typed === label)
      }),
    )
  })
})
