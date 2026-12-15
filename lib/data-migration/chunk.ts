/**
 * Splits a Plan_Object's rows into Load_Job CSV parts (Requirement 8.2;
 * design "Components": `chunk.ts`, Property 12).
 *
 * Each chunk is a complete CSV file: the header record followed by one or
 * more data rows, at most `maxBytes` UTF-8 bytes in total as written by
 * `csv.ts` (LF endings, no BOM). Rows keep their input order across chunks.
 * A row that does not fit in a chunk on its own (header + row > limit) cannot
 * be loaded without splitting it, so it is reported instead of chunked.
 */
import { CsvWriter, stringifyCsv } from './csv'

/** Largest CSV part sent in one Load_Job: 100 MB. */
export const MAX_CHUNK_BYTES = 100 * 1000 * 1000

export type CsvChunk = {
  /** 0-based chunk index, as recorded on the Load_Job. */
  index: number
  header: readonly string[]
  /** The data rows in this chunk, in input order. */
  rows: readonly (readonly string[])[]
  /** 0-based index in the input of this chunk's first data row. */
  startRow: number
  /** UTF-8 size of the chunk's CSV text, header included. */
  bytes: number
}

export type OversizedRow = {
  /** 0-based index of the row in the input. */
  row: number
  /** UTF-8 size of the header plus this row. */
  bytes: number
}

export type ChunkResult =
  | { ok: true; chunks: CsvChunk[] }
  | { ok: false; oversized: OversizedRow[]; maxBytes: number }

export type ChunkOptions = {
  /** Byte limit per chunk. Defaults to `MAX_CHUNK_BYTES`. */
  maxBytes?: number
}

/**
 * Groups `rows` into chunks of at most `maxBytes` bytes, each starting with
 * `header`. Fills each chunk greedily. No rows gives no chunks. If any row is
 * too large to fit with the header, no chunks are returned and every such row
 * is listed in `oversized`.
 */
export function chunkRows(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  options: ChunkOptions = {},
): ChunkResult {
  const maxBytes = options.maxBytes ?? MAX_CHUNK_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`)
  }
  const headerBytes = CsvWriter.byteLength(header)

  const chunks: CsvChunk[] = []
  const oversized: OversizedRow[] = []
  let start = 0
  let bytes = headerBytes

  const close = (end: number) => {
    if (end > start) {
      chunks.push({ index: chunks.length, header, rows: rows.slice(start, end), startRow: start, bytes })
    }
    start = end
    bytes = headerBytes
  }

  for (let i = 0; i < rows.length; i++) {
    const rowBytes = CsvWriter.byteLength(rows[i])
    if (headerBytes + rowBytes > maxBytes) {
      oversized.push({ row: i, bytes: headerBytes + rowBytes })
      close(i)
      start = i + 1
      continue
    }
    if (bytes + rowBytes > maxBytes) close(i)
    bytes += rowBytes
  }
  close(rows.length)

  if (oversized.length > 0) return { ok: false, oversized, maxBytes }
  return { ok: true, chunks }
}

/** The CSV text of a chunk: its header followed by its rows. */
export function chunkToCsv(chunk: CsvChunk): string {
  return stringifyCsv([chunk.header, ...chunk.rows])
}
