/**
 * Property 11: CSV round trip.
 *
 * **Validates: Requirements 8.1**
 *
 * For all generated tables of strings (commas, quotes, CR, LF, CRLF, leading
 * and trailing spaces, empty strings, non-ASCII), writing with `CsvWriter` and
 * reading with `CsvReader` returns the same rows. Reading a valid RFC 4180
 * file and writing it again gives a file that reads back to the same rows.
 */
import { Writable } from 'node:stream'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { CsvReader, CsvWriter, parseCsv, stringifyCsv } from './csv'

const RUNS = { numRuns: 200 }

/** One "character" of a cell: CSV-significant text or any Unicode grapheme. */
const cellUnit = fc.oneof(
  fc.constantFrom(',', '"', '""', '\r', '\n', '\r\n', ' ', '\t', 'é', '日本', '😀', '\uFEFF'),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }),
)
const cell = fc.string({ unit: cellUnit, maxLength: 8 })
const row = fc.array(cell, { minLength: 1, maxLength: 6 })
const table = fc.array(row, { minLength: 1, maxLength: 12 })

/** Split points (sorted, unique, inside `length`) for chunked reads. */
function splitAt<T extends { slice(a: number, b?: number): T; length: number }>(value: T, cuts: number[]): T[] {
  const points = [...new Set(cuts.map((c) => c % (value.length + 1)))].sort((a, b) => a - b)
  const chunks: T[] = []
  let start = 0
  for (const p of points) {
    chunks.push(value.slice(start, p))
    start = p
  }
  chunks.push(value.slice(start))
  return chunks
}

async function readAll(source: Iterable<string | Uint8Array>): Promise<string[][]> {
  const rows: string[][] = []
  for await (const r of new CsvReader(source)) rows.push(r)
  return rows
}

async function writeAll(rows: string[][]): Promise<{ bytes: Buffer; writer: CsvWriter }> {
  const parts: Buffer[] = []
  const sink = new Writable({
    // Small buffer so the writer exercises the drain path.
    highWaterMark: 16,
    write(chunk: Buffer, _enc, cb) {
      parts.push(Buffer.from(chunk))
      setImmediate(cb)
    },
  })
  const writer = new CsvWriter(sink)
  await writer.writeRows(rows)
  await writer.end()
  return { bytes: Buffer.concat(parts), writer }
}

/** An RFC 4180 encoder with optional extra quoting, CRLF endings, and no final terminator. */
function encodeRfc4180(rows: string[][], quoteAll: boolean[], crlf: boolean, trailingEol: boolean): string {
  const eol = crlf ? '\r\n' : '\n'
  let q = 0
  const lines = rows.map((r) =>
    r
      .map((v) => {
        const force = quoteAll[q++ % quoteAll.length] || /[",\r\n]/.test(v) || (r.length === 1 && v === '')
        return force ? `"${v.replaceAll('"', '""')}"` : v
      })
      .join(','),
  )
  return lines.join(eol) + (trailingEol ? eol : '')
}

describe('Property 11: CSV round trip', () => {
  it('CsvWriter then CsvReader returns the same rows, for byte chunks split anywhere', async () => {
    await fc.assert(
      fc.asyncProperty(table, fc.array(fc.nat(), { maxLength: 8 }), async (rows, cuts) => {
        const { bytes, writer } = await writeAll(rows)
        expect(bytes.toString('utf8')).toBe(stringifyCsv(rows))
        expect(writer.bytesWritten).toBe(bytes.length)
        expect(writer.rowsWritten).toBe(rows.length)

        const byteChunks = splitAt(bytes, cuts).map((b) => new Uint8Array(b))
        expect(await readAll(byteChunks)).toEqual(rows)
      }),
      RUNS,
    )
  })

  it('parseCsv and CsvReader over text chunks split anywhere read back the written rows', async () => {
    await fc.assert(
      fc.asyncProperty(table, fc.array(fc.nat(), { maxLength: 8 }), async (rows, cuts) => {
        const text = stringifyCsv(rows)
        expect(parseCsv(text)).toEqual(rows)
        expect(await readAll(splitAt(text, cuts))).toEqual(rows)
        // The header is the first record.
        expect((await readAll([text]))[0]).toEqual(rows[0])
      }),
      RUNS,
    )
  })

  it('a valid RFC 4180 file reads, rewrites, and reads back to the same rows', async () => {
    await fc.assert(
      fc.asyncProperty(
        table,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.nat(), { maxLength: 8 }),
        async (rows, quoteAll, crlf, trailingEol, cuts) => {
          const original = encodeRfc4180(rows, quoteAll, crlf, trailingEol)
          const read = await readAll(splitAt(Buffer.from(original, 'utf8'), cuts).map((b) => new Uint8Array(b)))
          expect(read).toEqual(rows)

          const rewritten = stringifyCsv(read)
          expect(parseCsv(rewritten)).toEqual(rows)
          // Writing is canonical: rewriting the rewritten file changes nothing.
          expect(stringifyCsv(parseCsv(rewritten))).toBe(rewritten)
        },
      ),
      RUNS,
    )
  })
})
