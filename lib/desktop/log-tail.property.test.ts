import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { STARTUP_ERROR_TAIL_LINES, tailLines } from './log-tail'

// Feature: desktop-and-npm-distribution, Property 9: Log tail returns the last 50 lines in order
// **Validates: Requirements 7.1**

/** A single line: any text without line-break characters (may be empty). */
const lineArb = fc.string({ maxLength: 20 }).map((s) => s.replace(/[\r\n]/g, ''))

/**
 * A text built from `lines`, each terminated by \n or \r\n, with the final
 * terminator optional. Without a final terminator the last line must be
 * non-empty, otherwise "a\n" + "" would read back as one line, not two.
 */
const textArb = fc
  .array(fc.record({ line: lineArb, sep: fc.constantFrom('\n', '\r\n') }), { maxLength: 150 })
  .chain((entries) => fc.boolean().map((trailing) => ({ entries, trailing })))
  .map(({ entries, trailing }) => {
    const lines = entries.map((e) => e.line)
    const last = lines.length - 1
    if (!trailing && last >= 0 && lines[last] === '') {
      lines[last] = 'x'
    }
    const text = entries
      .map((e, i) => (i < last || trailing ? lines[i] + e.sep : lines[i]))
      .join('')
    return { lines, text }
  })

describe('Property 9: tailLines returns the last 50 lines in order', () => {
  it('equals the last min(50, n) lines of the original text', () => {
    fc.assert(
      fc.property(textArb, ({ lines, text }) => {
        const result = tailLines(text, 50)
        const expected = lines.slice(Math.max(0, lines.length - 50))
        expect(result).toHaveLength(Math.min(50, lines.length))
        expect(result).toEqual(expected)
      }),
      { numRuns: 200 },
    )
  })

  it('defaults to the last 50 lines', () => {
    fc.assert(
      fc.property(textArb, ({ text }) => {
        expect(STARTUP_ERROR_TAIL_LINES).toBe(50)
        expect(tailLines(text)).toEqual(tailLines(text, 50))
      }),
      { numRuns: 100 },
    )
  })
})
