import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createChildRegistry } from './child-registry'

// Feature: desktop-and-npm-distribution, Property 10: Child registry kills exactly live children
// **Validates: Requirements 8.7**

type Op = { kind: 'register' | 'unregister'; pid: number }

// A small pid pool so register/unregister sequences hit the same pids repeatedly.
// Invalid pids (0, negative, non-integer) are included; the registry must ignore them.
const pidArb = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 1, max: 12 }) },
  { weight: 1, arbitrary: fc.constantFrom(0, -1, -42, 1.5) },
)

const opArb: fc.Arbitrary<Op> = fc.record({
  kind: fc.constantFrom('register' as const, 'unregister' as const),
  pid: pidArb,
})

/** Reference model: registered-and-not-unregistered valid pids, in registration order. */
function modelLive(ops: Op[]): number[] {
  const live: number[] = []
  for (const { kind, pid } of ops) {
    if (kind === 'register') {
      if (Number.isInteger(pid) && pid > 0 && !live.includes(pid)) live.push(pid)
    } else {
      const i = live.indexOf(pid)
      if (i >= 0) live.splice(i, 1)
    }
  }
  return live
}

describe('Property 10: child registry kills exactly live children', () => {
  it('liveChildren() equals the model and killAll kills exactly those pids once each, even when kill throws', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 60 }), fc.func(fc.boolean()), (ops, throwsFor) => {
        const killed: number[] = []
        const registry = createChildRegistry((pid) => {
          killed.push(pid)
          if (throwsFor(pid)) throw new Error(`ESRCH ${pid}`)
        })
        for (const op of ops) registry[op.kind](op.pid)

        const expected = modelLive(ops)
        expect(registry.liveChildren()).toEqual(expected)

        const targeted = registry.killAll()
        expect(targeted).toEqual(expected)
        expect(killed).toEqual(expected)
        // killAll does not unregister.
        expect(registry.liveChildren()).toEqual(expected)
      }),
      { numRuns: 200 },
    )
  })
})
