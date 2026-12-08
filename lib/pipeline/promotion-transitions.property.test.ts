import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { PROMOTION_TRANSITIONS, isLegalTransition, type PromotionState } from './promotion-runner'

/**
 * Feature: local-projects-and-version-control, Property 23: Promotion state transitions are legal and merge-safe
 * **Validates: Requirements 14.3, 14.6, 14.7, 20.1, 20.2, 20.3, 21.1**
 */

const STATES = Object.keys(PROMOTION_TRANSITIONS) as PromotionState[]
const FINAL: PromotionState[] = ['completed', 'failed', 'canceled', 'blocked_merge']
const NON_FINAL = STATES.filter((s) => !FINAL.includes(s))
const stateArb = fc.constantFrom(...STATES)
const RUNS = { numRuns: 100 }

function canReachFinal(from: PromotionState): boolean {
  const seen = new Set<PromotionState>([from])
  const stack = [from]
  while (stack.length) {
    const s = stack.pop()!
    if (FINAL.includes(s)) return true
    for (const n of PROMOTION_TRANSITIONS[s]) if (!seen.has(n)) (seen.add(n), stack.push(n))
  }
  return false
}

describe('Property 23: promotion state transitions', () => {
  it('isLegalTransition agrees with the table for every state pair; merging_env only from deployed, deployed only from deploying', () => {
    fc.assert(
      fc.property(stateArb, stateArb, (from, to) => {
        expect(isLegalTransition(from, to)).toBe(PROMOTION_TRANSITIONS[from].includes(to))
        if (to === 'merging_env' && isLegalTransition(from, to)) expect(from).toBe('deployed')
        if (to === 'deployed' && isLegalTransition(from, to)) expect(from).toBe('deploying')
      }),
      RUNS,
    )
  })

  it('final states have no outgoing edges and every non-final state can reach a final state', () => {
    fc.assert(
      fc.property(stateArb, (s) => {
        if (FINAL.includes(s)) expect(PROMOTION_TRANSITIONS[s]).toEqual([])
        else {
          expect(PROMOTION_TRANSITIONS[s].length).toBeGreaterThan(0)
          expect(canReachFinal(s)).toBe(true)
        }
      }),
      RUNS,
    )
    expect(NON_FINAL.length).toBeGreaterThan(0)
  })

  it('failed, canceled and blocked_merge can never lead to merging_env, and every edge target is a known state', () => {
    for (const s of ['failed', 'canceled', 'blocked_merge'] as const) {
      expect(PROMOTION_TRANSITIONS[s]).toEqual([])
    }
    for (const s of STATES) for (const t of PROMOTION_TRANSITIONS[s]) expect(STATES).toContain(t)
  })

  it('a random walk of legal transitions never reaches merging_env without passing deploying -> deployed', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(), { minLength: 0, maxLength: 40 }), (picks) => {
        let state: PromotionState = 'created'
        const path: PromotionState[] = [state]
        for (const p of picks) {
          const next: readonly PromotionState[] = PROMOTION_TRANSITIONS[state]
          if (next.length === 0) break
          const to: PromotionState = next[p % next.length]
          expect(isLegalTransition(state, to)).toBe(true)
          state = to
          path.push(state)
        }
        const i = path.indexOf('merging_env')
        if (i >= 0) {
          expect(path[i - 1]).toBe('deployed')
          expect(path[i - 2]).toBe('deploying')
        }
        // no state is revisited after a final state (walk stops there)
        const f = path.findIndex((s) => FINAL.includes(s))
        if (f >= 0) expect(f).toBe(path.length - 1)
      }),
      RUNS,
    )
  })
})
