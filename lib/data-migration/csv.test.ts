import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import {
  CsvError,
  CsvReader,
  CsvWriter,
  createCsvFileWriter,
  formatCsvField,
  formatCsvRow,
  openCsvFile,
  parseCsv,
  stringifyCsv,
} from './csv'

async function readAll(reader: CsvReader): Promise<string[][]> {
  const rows: string[][] = []
  for await (const row of reader) rows.push(row)
  return rows
}

describe('formatCsvField and formatCsvRow', () => {
  it('quotes only fields with a comma, quote, CR, or LF and doubles quotes', () => {
    expect(formatCsvField('plain text')).toBe('plain text')
    expect(formatCsvField(' padded ')).toBe(' padded ')
    expect(formatCsvField('a,b')).toBe('"a,b"')
    expect(formatCsvField('say "hi"')).toBe('"say ""hi"""')
    expect(formatCsvField('a\rb')).toBe('"a\rb"')
    expect(formatCsvField('a\nb')).toBe('"a\nb"')
  })

  it('ends records with LF and writes a lone empty field as ""', () => {
    expect(formatCsvRow(['Id', 'Name'])).toBe('Id,Name\n')
    expect(formatCsvRow(['', ''])).toBe(',\n')
    expect(formatCsvRow([''])).toBe('""\n')
    expect(() => formatCsvRow([])).toThrow(RangeError)
  })
})

describe('parseCsv', () => {
  it('reads quoted fields with commas, escaped quotes, and line breaks', () => {
    expect(parseCsv('a,"b,c","d ""e""","f\r\ng"\n')).toEqual([['a', 'b,c', 'd "e"', 'f\r\ng']])
  })

  it('accepts LF and CRLF endings and a missing final line ending', () => {
    expect(parseCsv('a,b\r\nc,d\ne,f')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
    ])
  })

  it('reads empty fields, empty lines, and empty input', () => {
    expect(parseCsv('a,,\n\n""\n')).toEqual([['a', '', ''], [''], ['']])
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('a,')).toEqual([['a', '']])
  })

  it('keeps a lone CR in an unquoted field and a leading BOM as data', () => {
    expect(parseCsv('a\rb,c\n')).toEqual([['a\rb', 'c']])
    expect(parseCsv('\uFEFFId\n')).toEqual([['\uFEFFId']])
  })

  it('throws CsvError with the record number for malformed input', () => {
    expect(() => parseCsv('ok\nab"c\n')).toThrow(CsvError)
    expect(() => parseCsv('ok\nab"c\n')).toThrow(/record 2/)
    expect(() => parseCsv('"ab"c\n')).toThrow(CsvError)
    expect(() => parseCsv('"ab"\rc')).toThrow(CsvError)
    expect(() => parseCsv('a\n"unterminated')).toThrow(/record 2: unterminated/)
  })
})

describe('CsvReader', () => {
  it('parses chunks split inside quotes, escapes, CRLF, and UTF-8 characters', async () => {
    const text = 'Id,Name\r\n001,"Zoë ""Z"", Ltd"\r\n002,"multi\nline"\n'
    const bytes = Buffer.from(text, 'utf8')
    const chunks: Uint8Array[] = []
    for (let i = 0; i < bytes.length; i++) chunks.push(bytes.subarray(i, i + 1))
    expect(await readAll(new CsvReader(chunks))).toEqual([
      ['Id', 'Name'],
      ['001', 'Zoë "Z", Ltd'],
      ['002', 'multi\nline'],
    ])
  })

  it('accepts string chunks', async () => {
    expect(await readAll(new CsvReader(['a,"b', '""', '"\r', '\nc,d']))).toEqual([
      ['a', 'b"'],
      ['c', 'd'],
    ])
  })

  it('yields records keyed by header name', async () => {
    const reader = new CsvReader(['sf__Id,sf__Created,Name\n001,true,Acme\n002,false\n'])
    const records: Record<string, string>[] = []
    for await (const record of reader.records()) records.push(record)
    expect(records).toEqual([
      { sf__Id: '001', sf__Created: 'true', Name: 'Acme' },
      { sf__Id: '002', sf__Created: 'false', Name: '' },
    ])
  })
})

describe('CsvWriter', () => {
  it('writes UTF-8 with no BOM and LF endings to a file that reads back the same', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'csv-test-'))
    try {
      const path = join(dir, 'out.csv')
      const rows = [
        ['Id', 'Name', 'Notes'],
        ['001', 'Zoë, Inc.', 'line1\r\nline2'],
        ['002', '', ' "quoted" '],
      ]
      const writer = createCsvFileWriter(path)
      await writer.writeRows(rows)
      await writer.end()

      const bytes = await readFile(path)
      expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)
      expect(bytes.toString('utf8')).toBe(stringifyCsv(rows))
      expect(bytes.toString('utf8')).toBe(
        'Id,Name,Notes\n001,"Zoë, Inc.","line1\r\nline2"\n002,," ""quoted"" "\n',
      )
      expect(writer.bytesWritten).toBe(bytes.length)
      expect(writer.rowsWritten).toBe(3)
      expect(await readAll(openCsvFile(path))).toEqual(rows)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('waits for drain when the stream buffer is full', async () => {
    const stream = new PassThrough({ highWaterMark: 8 })
    const received: Buffer[] = []
    stream.on('data', (chunk: Buffer) => received.push(chunk))
    const writer = new CsvWriter(stream)
    for (let i = 0; i < 100; i++) await writer.writeRow([`row-${i}`, 'value'])
    await writer.end()
    const rows = parseCsv(Buffer.concat(received).toString('utf8'))
    expect(rows).toHaveLength(100)
    expect(rows[99]).toEqual(['row-99', 'value'])
  })

  it('reports the UTF-8 size of a row', () => {
    expect(CsvWriter.byteLength(['é', 'a,b'])).toBe(Buffer.byteLength('é,"a,b"\n'))
  })
})
