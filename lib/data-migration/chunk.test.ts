import { describe, expect, it } from 'vitest'
import { MAX_CHUNK_BYTES, chunkRows, chunkToCsv } from './chunk'
import { parseCsv } from './csv'

const header = ['Id', 'Name']
// "Id,Name\n" = 8 bytes; "a,bb\n" = 5 bytes.
const row = (i: number) => [String.fromCharCode(97 + i), 'bb']

describe('chunkRows', () => {
  it('defaults to a 100 MB limit', () => {
    expect(MAX_CHUNK_BYTES).toBe(100_000_000)
    const result = chunkRows(header, [row(0), row(1)])
    expect(result.ok && result.chunks.length).toBe(1)
  })

  it('returns no chunks for no rows', () => {
    expect(chunkRows(header, [], { maxBytes: 10 })).toEqual({ ok: true, chunks: [] })
  })

  it('splits greedily so each chunk with its header fits the limit', () => {
    const rows = [0, 1, 2, 3, 4].map(row)
    // 8 + 2 * 5 = 18 fits; a third row would be 23.
    const result = chunkRows(header, rows, { maxBytes: 18 })
    if (!result.ok) throw new Error('expected ok')
    expect(result.chunks.map((c) => [c.index, c.startRow, c.rows.length, c.bytes])).toEqual([
      [0, 0, 2, 18],
      [1, 2, 2, 18],
      [2, 4, 1, 13],
    ])
    for (const chunk of result.chunks) {
      const text = chunkToCsv(chunk)
      expect(Buffer.byteLength(text, 'utf8')).toBe(chunk.bytes)
      expect(parseCsv(text)[0]).toEqual(header)
    }
    expect(result.chunks.flatMap((c) => c.rows)).toEqual(rows)
  })

  it('counts UTF-8 bytes and quoting, not characters', () => {
    // '"é,"' quoted: "\"é,\",x\n" = 1 + 2 + 1 + 1 + 1 + 1 + 1 = 8 bytes.
    const rows = [['é,', 'x'], ['é,', 'x']]
    const result = chunkRows(header, rows, { maxBytes: 16 })
    if (!result.ok) throw new Error('expected ok')
    expect(result.chunks.map((c) => c.rows.length)).toEqual([1, 1])
    expect(result.chunks[0].bytes).toBe(16)
  })

  it('reports every row that cannot fit with the header', () => {
    const rows = [row(0), ['b', 'x'.repeat(20)], row(2), ['d', 'y'.repeat(30)]]
    const result = chunkRows(header, rows, { maxBytes: 18 })
    expect(result).toEqual({
      ok: false,
      maxBytes: 18,
      oversized: [
        { row: 1, bytes: 8 + 23 },
        { row: 3, bytes: 8 + 33 },
      ],
    })
  })

  it('rejects a non-positive limit', () => {
    expect(() => chunkRows(header, [], { maxBytes: 0 })).toThrow(RangeError)
  })
})
