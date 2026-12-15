/**
 * Comparison scale test (R15.15), run with `pnpm test:integration`.
 *
 * Two generated export CSVs of about 2,000,000 rows each go through the full
 * `runComparison` pipeline: describe, export through a fake DataGateway that
 * streams the CSVs to disk, a real SQLite ScratchIndex, and the results and
 * diff files. The heap is sampled while it runs and must stay under 512 MB.
 *
 * Set `DATA_MIGRATION_SCALE_ROWS` to run a smaller case locally.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openScratchIndex } from '@/lib/storage'
import { MemoryStorage } from '../storage/memory'
import { type ComparisonContext, runComparison } from './compare'
import { createCsvFileWriter } from './csv'
import { createJobWaiter } from './executor'
import type { DataGateway, FieldInfo } from './gateway'
import type { ComparisonCategory } from './types'

const ROWS = Number(process.env.DATA_MIGRATION_SCALE_ROWS ?? 2_000_000)
/** Keys only in one org: the source has keys [0, ROWS), the target [GAP, ROWS + GAP). */
const GAP = Math.floor(ROWS / 20)
/** Extra target rows that repeat the first DUPLICATES target-only keys. */
const DUPLICATES = Math.min(1000, Math.floor(GAP / 2))
const HEAP_LIMIT = 512 * 1024 * 1024
/** Native memory (SQLite page cache, stream buffers) is outside the heap; this only catches runaway growth. */
const RSS_GROWTH_LIMIT = 1024 * 1024 * 1024
const MB = 1024 * 1024

const SRC_ORG = 'source@example.test'
const TGT_ORG = 'target@example.test'
const CONTEXT: ComparisonContext = {
  source: { org: SRC_ORG, orgId: '00D000000000001AAA' },
  target: { org: TGT_ORG, orgId: '00D000000000002AAA' },
}
const OBJECT = 'Widget__c'
const COLUMNS = ['Id', 'Ext__c', 'Name', 'Num__c']

function field(name: string, type: string, extra: Partial<FieldInfo> = {}): FieldInfo {
  return {
    name,
    type,
    length: null,
    createable: true,
    updateable: true,
    nillable: true,
    externalId: false,
    referenceTo: [],
    relationshipOrder: null,
    ...extra,
  }
}

const DESCRIBE: FieldInfo[] = [
  field('Id', 'id', { createable: false, updateable: false, nillable: false }),
  field('Ext__c', 'string', { externalId: true }),
  field('Name', 'string'),
  field('Num__c', 'double'),
]

const recordId = (prefix: string, n: number) => `${prefix}${String(n).padStart(11, '0')}AAA`

/** Every tenth matched key has a different Name; every seventh writes Num__c as `n.0`, which still compares equal. */
async function* sourceRows(): AsyncGenerator<string[]> {
  for (let k = 0; k < ROWS; k++) yield [recordId('a00S', k), `E${k}`, `name ${k}`, String(k % 1000)]
}

async function* targetRows(): AsyncGenerator<string[]> {
  for (let j = 0; j < ROWS; j++) {
    const k = j + GAP
    yield [
      recordId('a00T', j),
      `E${k}`,
      k % 10 === 0 ? `changed ${k}` : `name ${k}`,
      k % 7 === 0 ? `${k % 1000}.0` : String(k % 1000),
    ]
  }
  for (let d = 0; d < DUPLICATES; d++) {
    const k = ROWS + d
    yield [recordId('a00T', ROWS + d), `E${k}`, `name ${k}`, String(k % 1000)]
  }
}

/** A DataGateway that streams the generated rows to the export CSV without holding them. */
class GeneratedGateway implements DataGateway {
  readonly mode = 'sample' as const
  private jobs = 0
  async listObjects() {
    return []
  }
  async describe(_org: string, sobject: string) {
    if (sobject !== OBJECT) throw new Error(`unexpected describe of ${sobject}`)
    return DESCRIBE
  }
  async count(): Promise<number> {
    throw new Error('not used')
  }
  async userId(): Promise<string> {
    throw new Error('not used')
  }
  async startExport(input: { org: string; query: string; outputFile: string }) {
    const writer = createCsvFileWriter(input.outputFile)
    await writer.writeRow(COLUMNS)
    await writer.writeRows(input.org === SRC_ORG ? sourceRows() : targetRows())
    await writer.end()
    return { jobId: `750${String(++this.jobs).padStart(15, '0')}` }
  }
  async waitExport() {
    return { done: true } as const
  }
  async startIngest(): Promise<{ jobId: string }> {
    throw new Error('a comparison never ingests')
  }
  async waitIngest(): Promise<{ done: true }> {
    throw new Error('a comparison never ingests')
  }
  async ingestResults(): Promise<never> {
    throw new Error('a comparison never ingests')
  }
}

/** A full garbage collection, made available without starting Node with `--expose-gc`. */
function collector(): () => void {
  const existing = (globalThis as { gc?: () => void }).gc
  if (typeof existing === 'function') return existing
  try {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as unknown
    if (typeof gc === 'function') return gc as () => void
  } catch {
    // Fall through: measure without forcing a collection.
  }
  return () => {}
}

function expectedCounts(): Record<ComparisonCategory, number> {
  let different = 0
  for (let k = GAP; k < ROWS; k++) if (k % 10 === 0) different++
  const matched = ROWS - GAP
  return {
    only_in_source: GAP,
    only_in_target: GAP - DUPLICATES,
    identical: matched - different,
    different,
    duplicate_key: DUPLICATES,
  }
}

let dataDir: string

beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'compare-scale-'))
})

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

describe('comparison scale (R15.15)', () => {
  it(`compares ${ROWS} rows per org with the heap under 512 MB`, { timeout: 1_800_000 }, async () => {
    const gc = collector()
    const storage = new MemoryStorage()
    const gateway = new GeneratedGateway()
    const comparison = await storage.dataComparisons.create({
      mode: 'sample',
      planId: null,
      sourceEnvId: 'env-src',
      targetEnvId: 'env-tgt',
      spec: {
        objects: [
          {
            object: OBJECT,
            comparedFields: ['Name', 'Num__c'],
            sourceFilter: { condition: null, limit: null },
            targetFilter: null,
            matchKey: { kind: 'external_id', field: 'Ext__c' },
          },
        ],
      },
      actor: 'user',
    })

    gc()
    const baseline = process.memoryUsage()
    let peakHeap = baseline.heapUsed
    let peakRss = baseline.rss
    const sample = () => {
      const m = process.memoryUsage()
      peakHeap = Math.max(peakHeap, m.heapUsed)
      peakRss = Math.max(peakRss, m.rss)
    }
    const timer = setInterval(sample, 50)
    const started = Date.now()
    let done: Awaited<ReturnType<typeof runComparison>>
    try {
      done = await runComparison(comparison.id, CONTEXT, {
        gateway,
        storage,
        waiter: createJobWaiter({ gateway: () => gateway, storage: () => storage, sleep: async () => {} }),
        openIndex: openScratchIndex,
        dataDir,
      })
    } finally {
      clearInterval(timer)
      sample()
    }

    console.info(
      `comparison of ${ROWS} rows per org: ${Math.round((Date.now() - started) / 1000)} s, ` +
        `heap ${Math.round(baseline.heapUsed / MB)} MB -> peak ${Math.round(peakHeap / MB)} MB, ` +
        `rss ${Math.round(baseline.rss / MB)} MB -> peak ${Math.round(peakRss / MB)} MB`,
    )

    expect(done.status, done.errorMessage ?? '').toBe('succeeded')
    expect(done.counts).toEqual({ [OBJECT]: expectedCounts() })
    expect(peakHeap).toBeLessThan(HEAP_LIMIT)
    expect(peakRss - baseline.rss).toBeLessThan(RSS_GROWTH_LIMIT)
  })
})
