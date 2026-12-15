/**
 * Property 12: Chunking.
 *
 * **Validates: Requirements 8.2**
 *
 * For all generated row sets and byte limits, `chunkRows` returns chunks that
 * each start with the header and are at most the limit in UTF-8 bytes.
 * Concatenating the chunks' data rows in order gives the input rows in order.
 * A single row larger than the limit is reported as an error rather than split.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { chunkRows, chunkToCsv } from './chunk'
import { parseCsv, stringifyCsv } from './csv'

const RUNS = { numRuns: 200 }

/** Cell text including CSV-significant and multi-byte characters. */
const cellUnit = fc.oneof(
  fc.constantFrom(',', '"', '\n', '\r\n', ' ', 'é', '日本', '😀'),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }),
)
const cell = fc.string({ unit: cellUnit, maxLength: 6 })

/** A header and rows with the same column count. */
const table = fc.integer({ min: 1, max: 4 }).chain((width) =>
  fc.record({
    header: fc.array(fc.string({ unit: cellUnit, minLength: 1, maxLength: 5 }), { minLength: width, maxLength: width }),
    rows: fc.array(fc.array(cell, { minLength: width, maxLength: width }), { maxLength: 25 }),
  }),
)

const bytesOf = (rows: readonly (readonly string[])[]) => Buffer.byteLength(stringifyCsv(rows), 'utf8')

describe('Property 12: Chunking', () => {
  it('chunks fit the limit, carry the header, and preserve rows; oversized rows are reported exactly', () => {
    fc.assert(
      // `extra` is the room left after the header, so both outcomes occur often.
      fc.property(table, fc.integer({ min: 0, max: 80 }), ({ header, rows }, extra) => {
        const maxBytes = bytesOf([header]) + extra
        const result = chunkRows(header, rows, { maxBytes })

        const expectedOversized = rows.flatMap((row, i) => {
          const bytes = bytesOf([header, row])
          return bytes > maxBytes ? [{ row: i, bytes }] : []
        })

        if (expectedOversized.length > 0) {
          expect(result).toEqual({ ok: false, oversized: expectedOversized, maxBytes })
          return
        }

        expect(result.ok).toBe(true)
        if (!result.ok) return
        const { chunks } = result
        if (rows.length === 0) expect(chunks).toEqual([])

        let next = 0
        chunks.forEach((chunk, i) => {
          expect(chunk.index).toBe(i)
          expect(chunk.startRow).toBe(next)
          expect(chunk.rows.length).toBeGreaterThan(0)
          const csv = chunkToCsv(chunk)
          const size = Buffer.byteLength(csv, 'utf8')
          expect(size).toBe(chunk.bytes)
          expect(size).toBeLessThanOrEqual(maxBytes)
          const parsed = parseCsv(csv)
          expect(parsed[0]).toEqual(header)
          expect(parsed.slice(1)).toEqual(chunk.rows)
          next += chunk.rows.length
        })
        expect(chunks.flatMap((c) => c.rows)).toEqual(rows)
      }),
      RUNS,
    )
  })
})
