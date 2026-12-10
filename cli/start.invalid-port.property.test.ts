// Feature: desktop-and-npm-distribution, Property 3: Invalid ports are
// rejected with exit code 2.
//
// For every string that is not the canonical decimal form of an integer in
// 1..65535, `parseStart` rejects `--port <s>` and `--port=<s>` with a usage
// error whose exit code is 2 and whose message names the value.
//
// **Validates: Requirements 3.3**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseStart } from './start'

/** Independent reference: canonical decimal of an integer in 1..65535. */
function isValidPort(s: string): boolean {
  const n = Number(s)
  return Number.isInteger(n) && n >= 1 && n <= 65535 && String(n) === s
}

// `--help` / `-h` anywhere in argv shows help (exit 0) before ports are
// parsed, so they are not port values in the `--port <s>` form.
const HELP_FLAGS = new Set(['--help', '-h'])

const digits = (min: number, max: number) =>
  fc.array(fc.constantFrom(...'0123456789'.split('')), { minLength: min, maxLength: max }).map((a) => a.join(''))

const candidate = fc.oneof(
  // out of range: 0 and anything above 65535
  fc.constant('0'),
  fc.integer({ min: 65536, max: Number.MAX_SAFE_INTEGER }).map(String),
  // leading zeros
  fc.tuple(digits(1, 3), fc.integer({ min: 0, max: 70000 })).map(([z, n]) => `${'0'.repeat(z.length)}${n}`),
  // signs
  fc.tuple(fc.constantFrom('+', '-'), fc.integer({ min: 0, max: 70000 })).map(([s, n]) => `${s}${n}`),
  // decimals
  fc.tuple(fc.integer({ min: 0, max: 70000 }), digits(0, 3)).map(([n, d]) => `${n}.${d}`),
  // exponent / hex / other numeric spellings
  fc.tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 0, max: 4 })).map(([m, e]) => `${m}e${e}`),
  fc.integer({ min: 1, max: 65535 }).map((n) => `0x${n.toString(16)}`),
  fc.constantFrom('', 'NaN', 'Infinity', '-Infinity', '3000n', '3_000', '٣٠٠٠'),
  // whitespace around otherwise valid ports
  fc
    .tuple(fc.constantFrom(' ', '\t', '\n', '\u00a0'), fc.integer({ min: 1, max: 65535 }), fc.boolean())
    .map(([w, n, before]) => (before ? `${w}${n}` : `${n}${w}`)),
  // arbitrary strings
  fc.string(),
  fc.string({ unit: 'binary' }),
)

const invalidPort = candidate.filter((s) => !isValidPort(s))

function expectRejected(result: ReturnType<typeof parseStart>, s: string): void {
  expect(result).toMatchObject({ kind: 'usage', exitCode: 2 })
  if (!('kind' in result)) throw new Error('expected a usage error')
  expect(result.message).toContain(JSON.stringify(s))
}

describe('Property 3: invalid ports are rejected with exit code 2', () => {
  it('reference check agrees on hand-picked values', () => {
    for (const s of ['1', '80', '3000', '65535']) expect(isValidPort(s)).toBe(true)
    for (const s of ['0', '65536', '03000', '+80', '-1', '80.0', '1e3', ' 80', '0x50', '']) {
      expect(isValidPort(s)).toBe(false)
    }
  })

  it('rejects `--port <s>`', () => {
    fc.assert(
      fc.property(
        invalidPort.filter((s) => !HELP_FLAGS.has(s)),
        (s) => expectRejected(parseStart(['--port', s]), s),
      ),
      { numRuns: 300 },
    )
  })

  it('rejects `--port=<s>`', () => {
    fc.assert(
      fc.property(invalidPort, (s) => expectRejected(parseStart([`--port=${s}`]), s)),
      { numRuns: 300 },
    )
  })
})
