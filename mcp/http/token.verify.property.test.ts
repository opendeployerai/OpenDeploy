// Property 12: Token verification accepts exactly the current token, and
// comparison never short-circuits on length.
//
// **Validates: Requirements 2.9, 3.4**
//
// `verify` hashes the presented value before comparing, so the byte
// comparison always sees two 64-character SHA-256 hex digests and the length
// of the presented token never reaches it. We record every call to
// `timingSafeEqual` to check that each non-empty presented value reaches a
// full constant-time comparison of two equal-length 64-byte buffers.

import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const compareCalls = vi.hoisted(() => [] as Array<{ left: number; right: number }>)

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      compareCalls.push({ left: a.byteLength, right: b.byteLength })
      return actual.timingSafeEqual(a, b)
    },
  }
})

import { MemoryStorage } from '../../lib/storage/memory'
import { createTokenService, hashToken, safeEqualHex, TOKEN_BYTES } from './token'

const T0 = new Date('2025-01-01T00:00:00.000Z')

const tokenBytes = fc.uint8Array({ minLength: TOKEN_BYTES, maxLength: TOKEN_BYTES })

/** Kinds of near miss derived from the current token. */
type Mutation =
  | { kind: 'exact' }
  | { kind: 'changeChar'; index: number; char: string }
  | { kind: 'prefix'; extra: string }
  | { kind: 'suffix'; extra: string }
  | { kind: 'swapCase' }
  | { kind: 'truncate'; keep: number }
  | { kind: 'empty' }
  | { kind: 'veryLong'; repeat: number }
  | { kind: 'whitespace'; ws: string; where: 'start' | 'end' }
  | { kind: 'nonAscii'; index: number; char: string }
  | { kind: 'previous'; pick: number }
  | { kind: 'arbitrary'; value: string }

const nonEmpty = fc.string({ minLength: 1, maxLength: 8 })

const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.constant({ kind: 'exact' as const }),
  fc.record({ kind: fc.constant('changeChar' as const), index: fc.nat(), char: fc.string({ minLength: 1, maxLength: 1 }) }),
  fc.record({ kind: fc.constant('prefix' as const), extra: nonEmpty }),
  fc.record({ kind: fc.constant('suffix' as const), extra: nonEmpty }),
  fc.constant({ kind: 'swapCase' as const }),
  fc.record({ kind: fc.constant('truncate' as const), keep: fc.nat() }),
  fc.constant({ kind: 'empty' as const }),
  fc.record({ kind: fc.constant('veryLong' as const), repeat: fc.integer({ min: 2, max: 200 }) }),
  fc.record({
    kind: fc.constant('whitespace' as const),
    ws: fc.constantFrom(' ', '\t', '\n', '\r\n', '\u00a0', '\u2003'),
    where: fc.constantFrom('start' as const, 'end' as const),
  }),
  fc.record({
    kind: fc.constant('nonAscii' as const),
    index: fc.nat(),
    char: fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }).filter((c) => c.codePointAt(0)! > 0x7f),
  }),
  fc.record({ kind: fc.constant('previous' as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant('arbitrary' as const), value: fc.string({ unit: 'binary', maxLength: 120 }) }),
)

function apply(m: Mutation, current: string, previous: string[]): string {
  switch (m.kind) {
    case 'exact':
      return current
    case 'changeChar': {
      const i = m.index % current.length
      return current.slice(0, i) + m.char + current.slice(i + 1)
    }
    case 'prefix':
      return m.extra + current
    case 'suffix':
      return current + m.extra
    case 'swapCase':
      return [...current].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('')
    case 'truncate':
      return current.slice(0, m.keep % current.length)
    case 'empty':
      return ''
    case 'veryLong':
      return current.repeat(m.repeat)
    case 'whitespace':
      return m.where === 'start' ? m.ws + current : current + m.ws
    case 'nonAscii': {
      const i = m.index % current.length
      return current.slice(0, i) + m.char + current.slice(i + 1)
    }
    case 'previous':
      return previous.length === 0 ? current : previous[m.pick % previous.length]
    case 'arbitrary':
      return m.value
  }
}

describe('Property 12: token verification', () => {
  beforeEach(() => {
    compareCalls.length = 0
  })

  it('accepts exactly the current token and always compares two 64-byte digests', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(tokenBytes, { minLength: 1, maxLength: 5 }),
        fc.array(mutation, { minLength: 1, maxLength: 6 }),
        async (issues, presentedKinds) => {
          const queue = [...issues]
          const storage = new MemoryStorage()
          const service = createTokenService({
            storage,
            randomBytes: () => queue.shift()!,
            now: () => T0,
          })

          // No token yet: nothing verifies.
          compareCalls.length = 0
          expect(await service.verify('odmcp_anything')).toBe(false)
          expect(compareCalls).toEqual([])

          // First issue via ensure, the rest via rotate.
          const issued: string[] = [(await service.ensure())!.token]
          for (let i = 1; i < issues.length; i++) issued.push((await service.rotate()).token)
          const current = issued[issued.length - 1]
          const previous = issued.slice(0, -1)

          for (const m of presentedKinds) {
            const presented = apply(m, current, previous)
            compareCalls.length = 0
            const result = await service.verify(presented)

            expect(result).toBe(presented === current)

            if (presented === '') {
              // Empty bearer values are rejected before any lookup.
              expect(compareCalls).toEqual([])
            } else {
              // The presented length never reaches the comparison: exactly one
              // constant-time compare over two 64-byte hex digests.
              expect(compareCalls).toEqual([{ left: 64, right: 64 }])
            }
          }
          expect(await service.verify(null)).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('safeEqualHex on two sha256 digests is exact equality via a full constant-time compare', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), fc.string({ unit: 'binary' }), fc.boolean(), (a, b, same) => {
        const left = hashToken(a)
        const right = same ? hashToken(a) : hashToken(b)
        compareCalls.length = 0
        expect(safeEqualHex(left, right)).toBe(left === right)
        expect(compareCalls).toEqual([{ left: 64, right: 64 }])
      }),
      { numRuns: 200 },
    )
  })
})
