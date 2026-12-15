/**
 * Property 26: Sample results arrive out of order.
 *
 * **Validates: Requirements 17.2**
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseCsv, stringifyCsv } from './csv'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import { createPairer } from './pair'
import { SampleDataGateway } from './sample-data-gateway'

const TARGET = 'sample-dev@opendeploy.sample'
const HEADER = ['Name', 'Phone', 'Legacy_Id__c']
const TYPES = ['string', 'phone', 'string']

type Outcome = 'success' | 'failed' | 'unprocessed'

let dir: string
let counter = 0

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sample-data-gw-pbt-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function readFileRows(file: string | null): Promise<{ header: string[]; rows: string[][] }> {
  if (file === null) return { header: [], rows: [] }
  const [header, ...rows] = parseCsv(await readFile(file, 'utf8'))
  return { header, rows }
}

/** The uploaded cells a result row echoes, in upload header order. */
function echoed(header: string[], row: string[]): string[] {
  return HEADER.map((name) => row[header.indexOf(name)])
}

/** A cell value: starts with a non-space character, may hold commas, quotes, and newlines. */
const cell = fc
  .tuple(fc.stringMatching(/^[A-Za-z0-9]$/), fc.stringMatching(/^[A-Za-z0-9 ,"\n]{0,10}$/))
  .map(([head, tail]) => head + tail)

const rowArb = fc.record({ name: cell, phone: fc.oneof(fc.constant(''), cell), outcome: fc.constantFrom<Outcome>('success', 'failed', 'unprocessed') })

async function runJob(gw: SampleDataGateway, sent: string[][]) {
  const file = path.join(dir, `upload-${++counter}.csv`)
  await writeFile(file, stringifyCsv([HEADER, ...sent]), 'utf8')
  const { jobId } = await gw.startIngest({ org: TARGET, sobject: 'Account', op: 'insert', file })
  expect(await gw.waitIngest({ org: TARGET, jobId, op: 'insert' })).toEqual({ done: true })
  const files = await gw.ingestResults({ org: TARGET, jobId, dir: path.join(dir, `results-${counter}`) })
  return {
    success: await readFileRows(files.success),
    failed: await readFileRows(files.failed),
    unprocessed: await readFileRows(files.unprocessed),
  }
}

describe('Property 26: Sample results arrive out of order', () => {
  it('returns a permutation of the sent rows with echoed values, never in upload order', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(rowArb, { minLength: 2, maxLength: 12 }), fc.boolean(), async (specs, allSuccess) => {
        const gw = new SampleDataGateway()
        // Unique Legacy_Id__c values identify each sent row.
        const sent = specs.map((s, i) => [s.name, s.phone, `PBT-${counter}-${i}`])
        const outcomes = specs.map((s) => (allSuccess ? 'success' : s.outcome))
        const failedIds = new Set(sent.filter((_, i) => outcomes[i] === 'failed').map((r) => r[2]))
        const skippedIds = new Set(sent.filter((_, i) => outcomes[i] === 'unprocessed').map((r) => r[2]))
        gw.injectRowFailures(
          { sobject: 'Account', match: (row) => failedIds.has(row.Legacy_Id__c) },
          { sobject: 'Account', match: (row) => skippedIds.has(row.Legacy_Id__c), outcome: 'unprocessed' },
        )

        const results = await runJob(gw, sent)
        const byFile: Record<Outcome, string[][]> = {
          success: results.success.rows.map((r) => echoed(results.success.header, r)),
          failed: results.failed.rows.map((r) => echoed(results.failed.header, r)),
          unprocessed: results.unprocessed.rows.map((r) => echoed(results.unprocessed.header, r)),
        }

        // Each file holds exactly the rows sent with that outcome, echoed exactly.
        for (const kind of ['success', 'failed', 'unprocessed'] as const) {
          const expected = sent.filter((_, i) => outcomes[i] === kind)
          expect([...byFile[kind]].sort()).toEqual([...expected].sort())
          // A file with two or more rows never keeps the upload order.
          if (expected.length >= 2) expect(byFile[kind]).not.toEqual(expected)
        }

        // All result rows together are a permutation of the rows sent.
        const combined = [...byFile.success, ...byFile.failed, ...byFile.unprocessed]
        expect([...combined].sort()).toEqual([...sent].sort())
        if (allSuccess) expect(combined).not.toEqual(sent)

        // Pairing by Row_Fingerprint maps every processed result row back to its own source row.
        const pairer = createPairer(
          sent.map((row) => ({ sourceId: row[2], exact: exactFingerprint(row), normalized: normalizedFingerprint(row, TYPES) })),
        )
        for (const row of [...byFile.success, ...byFile.failed]) {
          expect(pairer.pair({ exact: exactFingerprint(row), normalized: normalizedFingerprint(row, TYPES) })).toBe(row[2])
        }
        expect(pairer.remaining().sort()).toEqual(byFile.unprocessed.map((r) => r[2]).sort())
      }),
      { numRuns: 100 },
    )
  })
})
