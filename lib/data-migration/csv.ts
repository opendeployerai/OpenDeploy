/**
 * Streaming RFC 4180 CSV for the Data_Migrator (Requirements 8.1, 10.2, 15.13;
 * design "Components": `csv.ts`).
 *
 * The writer emits UTF-8 with no BOM, a comma delimiter, and LF line endings,
 * which is what `sf data import|upsert bulk` and `sf data export bulk` are run
 * with (`--column-delimiter COMMA --line-ending LF`). A field is quoted when
 * it contains a comma, a double quote, CR, or LF; quotes are doubled.
 *
 * The reader accepts LF or CRLF record endings, so it also reads RFC 4180
 * files written with CRLF. A lone CR inside an unquoted field is kept as data.
 * The text is decoded as UTF-8 and is not otherwise changed (a leading BOM is
 * kept as part of the first cell). Malformed input, such as a quote inside an
 * unquoted field or an unterminated quoted field, throws a `CsvError`.
 */
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import type { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'

/** Malformed CSV input. `record` is the 1-based record number where parsing failed. */
export class CsvError extends Error {
  readonly record: number

  constructor(message: string, record: number) {
    super(`CSV record ${record}: ${message}`)
    this.name = 'CsvError'
    this.record = record
  }
}

// ---------------------------------------------------------------------------
// Writing

const NEEDS_QUOTES = /[",\r\n]/

/** One field as written to a CSV file. */
export function formatCsvField(value: string): string {
  return NEEDS_QUOTES.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

/**
 * One record as written to a CSV file, including its LF terminator. A record
 * of a single empty field is written as `""` so it is not a blank line.
 */
export function formatCsvRow(row: readonly string[]): string {
  if (row.length === 0) throw new RangeError('A CSV record must have at least one field')
  if (row.length === 1 && row[0] === '') return '""\n'
  return `${row.map(formatCsvField).join(',')}\n`
}

/** A whole CSV document as a string. Use `CsvWriter` for large outputs. */
export function stringifyCsv(rows: Iterable<readonly string[]>): string {
  let out = ''
  for (const row of rows) out += formatCsvRow(row)
  return out
}

/**
 * Writes CSV records to a Node writable stream and waits for `drain` when the
 * stream's buffer is full, so memory stays bounded for large files.
 */
export class CsvWriter {
  private readonly stream: Writable
  private bytes = 0
  private rows = 0

  constructor(stream: Writable) {
    this.stream = stream
  }

  /** UTF-8 bytes written so far, for splitting Load_Job files by size. */
  get bytesWritten(): number {
    return this.bytes
  }

  /** Records written so far, including the header. */
  get rowsWritten(): number {
    return this.rows
  }

  /** The UTF-8 size of `row` once written, including its LF. */
  static byteLength(row: readonly string[]): number {
    return Buffer.byteLength(formatCsvRow(row), 'utf8')
  }

  async writeRow(row: readonly string[]): Promise<void> {
    const text = formatCsvRow(row)
    this.bytes += Buffer.byteLength(text, 'utf8')
    this.rows += 1
    if (!this.stream.write(text, 'utf8')) await once(this.stream, 'drain')
  }

  async writeRows(rows: Iterable<readonly string[]> | AsyncIterable<readonly string[]>): Promise<void> {
    for await (const row of rows) await this.writeRow(row)
  }

  /** Ends the stream and waits until every byte has been flushed. */
  async end(): Promise<void> {
    this.stream.end()
    await finished(this.stream)
  }
}

/** A `CsvWriter` over a new file at `path`, replacing any existing file. */
export function createCsvFileWriter(path: string): CsvWriter {
  return new CsvWriter(createWriteStream(path, { encoding: 'utf8' }))
}

// ---------------------------------------------------------------------------
// Reading

const COMMA = 0x2c
const QUOTE = 0x22
const CR = 0x0d
const LF = 0x0a

const State = {
  /** At the start of a field. */
  FieldStart: 0,
  /** Inside an unquoted field. */
  Unquoted: 1,
  /** Inside a quoted field. */
  Quoted: 2,
  /** Just after a quote inside a quoted field: an escaped quote or the closing quote. */
  QuoteSeen: 3,
  /** After a CR in an unquoted field: a CRLF ending, or CR as data. */
  CrInField: 4,
  /** After a CR that follows a closing quote: must be a CRLF ending. */
  CrAfterQuote: 5,
} as const
type State = (typeof State)[keyof typeof State]

/** Incremental RFC 4180 parser. Text may be split at any character. */
class CsvParser {
  private state: State = State.FieldStart
  private field = ''
  private row: string[] = []
  private record = 1

  /** Parses `text` and appends each completed record to `out`. */
  push(text: string, out: string[][]): void {
    const length = text.length
    let i = 0
    while (i < length) {
      switch (this.state) {
        case State.FieldStart: {
          if (text.charCodeAt(i) === QUOTE) {
            this.state = State.Quoted
            i += 1
          } else {
            this.state = State.Unquoted
          }
          break
        }
        case State.Unquoted: {
          let j = i
          let c = 0
          while (j < length) {
            c = text.charCodeAt(j)
            if (c === COMMA || c === LF || c === CR || c === QUOTE) break
            j += 1
          }
          if (j > i) this.field += text.slice(i, j)
          i = j
          if (i >= length) break
          i += 1
          if (c === COMMA) this.endField()
          else if (c === LF) this.endRecord(out)
          else if (c === CR) this.state = State.CrInField
          else throw new CsvError('unexpected quote in an unquoted field', this.record)
          break
        }
        case State.Quoted: {
          const j = text.indexOf('"', i)
          if (j === -1) {
            this.field += text.slice(i)
            i = length
          } else {
            this.field += text.slice(i, j)
            i = j + 1
            this.state = State.QuoteSeen
          }
          break
        }
        case State.QuoteSeen: {
          const c = text.charCodeAt(i)
          i += 1
          if (c === QUOTE) {
            this.field += '"'
            this.state = State.Quoted
          } else if (c === COMMA) this.endField()
          else if (c === LF) this.endRecord(out)
          else if (c === CR) this.state = State.CrAfterQuote
          else throw new CsvError('unexpected character after a closing quote', this.record)
          break
        }
        case State.CrInField: {
          if (text.charCodeAt(i) === LF) {
            i += 1
            this.endRecord(out)
          } else {
            this.field += '\r'
            this.state = State.Unquoted
          }
          break
        }
        case State.CrAfterQuote: {
          if (text.charCodeAt(i) !== LF) {
            throw new CsvError('unexpected character after a closing quote', this.record)
          }
          i += 1
          this.endRecord(out)
          break
        }
      }
    }
  }

  /** Completes the last record, if any, at the end of the input. */
  end(out: string[][]): void {
    switch (this.state) {
      case State.FieldStart:
        if (this.row.length > 0) this.endRecord(out)
        break
      case State.Quoted:
        throw new CsvError('unterminated quoted field', this.record)
      case State.CrInField:
        this.field += '\r'
        this.endRecord(out)
        break
      default:
        this.endRecord(out)
    }
  }

  private endField(): void {
    this.row.push(this.field)
    this.field = ''
    this.state = State.FieldStart
  }

  private endRecord(out: string[][]): void {
    this.row.push(this.field)
    out.push(this.row)
    this.row = []
    this.field = ''
    this.state = State.FieldStart
    this.record += 1
  }
}

/** Parses a whole CSV document. Use `CsvReader` for large inputs. */
export function parseCsv(text: string): string[][] {
  const parser = new CsvParser()
  const out: string[][] = []
  parser.push(text, out)
  parser.end(out)
  return out
}

export type CsvSource = AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>

/**
 * Reads CSV records from a stream of UTF-8 bytes or text chunks, such as
 * `fs.createReadStream(path)`. Iterating yields every record, header
 * included; `records()` yields rows keyed by header name.
 */
export class CsvReader implements AsyncIterable<string[]> {
  private readonly source: CsvSource

  constructor(source: CsvSource) {
    this.source = source
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string[]> {
    const parser = new CsvParser()
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
    const out: string[][] = []
    for await (const chunk of this.source) {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      parser.push(text, out)
      if (out.length > 0) yield* out.splice(0)
    }
    parser.push(decoder.decode(), out)
    parser.end(out)
    yield* out
  }

  /**
   * Yields each data row as an object keyed by the header row's names, so
   * columns are read by name rather than position. Missing cells are `''`.
   */
  async *records(): AsyncGenerator<Record<string, string>> {
    let header: string[] | null = null
    for await (const row of this) {
      if (header === null) {
        header = row
        continue
      }
      const record: Record<string, string> = {}
      for (let i = 0; i < header.length; i++) record[header[i]] = row[i] ?? ''
      yield record
    }
  }
}

/** A `CsvReader` over the file at `path`. */
export function openCsvFile(path: string): CsvReader {
  return new CsvReader(createReadStream(path))
}
