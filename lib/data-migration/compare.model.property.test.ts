/**
 * Property 23: Comparison matches a reference model.
 *
 * **Validates: Requirements 15.8, 15.9, 15.10**
 *
 * For all generated source and target record sets (with duplicate keys,
 * missing keys, and lookup fields), Match_Keys (ID_Map, External_Id_Field, or
 * Composite_Key), and ID_Maps, the ScratchIndex categorization of
 * `runComparison` gives the same category counts and the same per-key
 * categories as a naive in-memory reference implementation. Every key is in
 * exactly one category, duplicate keys are never compared, and lookup fields
 * with untranslatable source ids are marked not comparable.
 *
 * The full pipeline runs for every case (describe, export through a small
 * fake DataGateway that writes the generated CSVs, a real SQLite ScratchIndex,
 * and the results files), so the run count is kept at 100.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MemoryStorage } from '../storage/memory'
import { openScratchIndex } from '../storage/sqlite/scratch-index'
import { type ComparisonContext, type ComparisonResultLine, runComparison } from './compare'
import { stringifyCsv } from './csv'
import { createJobWaiter } from './executor'
import type { DataGateway, FieldInfo } from './gateway'
import type { ComparisonCategory, MatchKey } from './types'

const RUNS = { numRuns: 100 }

const SRC_ORG = 'source@example.test'
const TGT_ORG = 'target@example.test'
const CONTEXT: ComparisonContext = {
  source: { org: SRC_ORG, orgId: '00D000000000001AAA' },
  target: { org: TGT_ORG, orgId: '00D000000000002AAA' },
}
const OBJECT = 'Widget__c'
const COLUMNS = ['Id', 'Ext__c', 'Code__c', 'Num__c', 'Name', 'Account__c'] as const
const COMPARED = ['Name', 'Num__c', 'Account__c'] as const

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
  field('Code__c', 'string'),
  field('Num__c', 'double'),
  field('Name', 'string'),
  field('Account__c', 'reference', { referenceTo: ['Account'] }),
]
const TYPES: Record<string, string> = Object.fromEntries(DESCRIBE.map((f) => [f.name, f.type]))

/** 18-character ids whose 15-character forms are distinct. */
const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(11, '0')}AAA`
const srcWidgetId = (n: number) => id('a00S', n)
const tgtWidgetId = (n: number) => id('a00T', n)
const srcAccountId = (n: number) => id('001S', n)
const tgtAccountId = (n: number) => id('001T', n)

type Row = Record<(typeof COLUMNS)[number], string>

/** A DataGateway that serves the generated records as export CSVs. */
class CsvGateway implements DataGateway {
  readonly mode = 'sample' as const
  private jobs = 0
  constructor(private readonly rows: Record<string, Row[]>) {}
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
    const rows = this.rows[input.org] ?? []
    await writeFile(input.outputFile, stringifyCsv([[...COLUMNS], ...rows.map((r) => COLUMNS.map((c) => r[c]))]))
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

// ---------------------------------------------------------------------------
// Generators: small value pools so keys collide, repeat, and go missing.

const extArb = fc.constantFrom('k1', 'k2', ' k1', 'k3 ', 'k4', '', '  ')
const codeArb = fc.constantFrom('c1', 'c2', ' c1', '')
const numArb = fc.constantFrom('', '1', '1.0', ' 01', '1e0', '2', '2.50', '2.5', '-0', '0')
const nameArb = fc.constantFrom('x', ' x', 'x ', 'y', '')

type RecordGen = { ext: string; code: string; num: string; name: string }
const recordArb: fc.Arbitrary<RecordGen> = fc.record({ ext: extArb, code: codeArb, num: numArb, name: nameArb })

const ACCOUNTS = 4
/** Source lookup: blank, a source account (mapped or not), or an id no map has. */
const srcRefArb = fc.oneof(
  fc.constant(''),
  fc.integer({ min: 0, max: ACCOUNTS - 1 }).map(srcAccountId),
  fc.constant(id('001S', 99)),
)
/** Target lookup: blank, or a target account in its 18- or 15-character form. */
const tgtRefArb = fc.oneof(
  fc.constant(''),
  fc
    .tuple(fc.integer({ min: 0, max: ACCOUNTS - 1 }), fc.boolean())
    .map(([n, short]) => (short ? tgtAccountId(n).slice(0, 15) : tgtAccountId(n))),
)

const matchKeyArb: fc.Arbitrary<MatchKey> = fc.constantFrom<MatchKey>(
  { kind: 'id_map' },
  { kind: 'external_id', field: 'Ext__c' },
  { kind: 'composite', fields: ['Code__c', 'Num__c'] },
)

const caseArb = fc.record({
  matchKey: matchKeyArb,
  src: fc.array(fc.tuple(recordArb, srcRefArb), { maxLength: 10 }),
  tgt: fc.array(fc.tuple(recordArb, tgtRefArb), { maxLength: 10 }),
  /** Account ID_Map: source account i maps to target account accountMap[i] when set. */
  accountMap: fc.array(fc.option(fc.integer({ min: 0, max: ACCOUNTS - 1 }), { nil: null }), {
    minLength: ACCOUNTS,
    maxLength: ACCOUNTS,
  }),
  /** Widget ID_Map: source widget i maps to target widget widgetMap[i]; indexes past the target set do not exist. */
  widgetMap: fc.array(fc.option(fc.integer({ min: 0, max: 12 }), { nil: null }), { minLength: 10, maxLength: 10 }),
})
type Case = typeof caseArb extends fc.Arbitrary<infer C> ? C : never

function rowsOf(c: Case): { src: Row[]; tgt: Row[] } {
  const toRow = (rid: string, r: RecordGen, ref: string): Row => ({
    Id: rid,
    Ext__c: r.ext,
    Code__c: r.code,
    Num__c: r.num,
    Name: r.name,
    Account__c: ref,
  })
  return {
    src: c.src.map(([r, ref], i) => toRow(srcWidgetId(i), r, ref)),
    tgt: c.tgt.map(([r, ref], i) => toRow(tgtWidgetId(i), r, ref)),
  }
}

function idMaps(c: Case): { accounts: Map<string, string>; widgets: Map<string, string> } {
  const accounts = new Map<string, string>()
  c.accountMap.forEach((t, i) => {
    if (t !== null) accounts.set(srcAccountId(i), tgtAccountId(t))
  })
  const widgets = new Map<string, string>()
  c.widgetMap.forEach((t, i) => {
    if (t !== null && i < c.src.length) widgets.set(srcWidgetId(i), tgtWidgetId(t))
  })
  return { accounts, widgets }
}

// ---------------------------------------------------------------------------
// The reference model: plain maps and arrays, no ScratchIndex.

function normalize(type: string, value: string): string {
  const t = value.trim()
  if (t === '') return ''
  return type === 'double' ? String(Number(t)) : t
}

function sameRef(a: string, b: string): boolean {
  if (a === b) return true
  const ok = (v: string) => v.length === 15 || v.length === 18
  return ok(a) && ok(b) && a.slice(0, 15) === b.slice(0, 15)
}

type ModelLine = {
  key: string
  category: ComparisonCategory
  sourceId: string | null
  targetId: string | null
  fields: string[]
  notComparable: string[]
  sourceCount: number | null
  targetCount: number | null
}

function referenceModel(c: Case, rows: { src: Row[]; tgt: Row[] }, maps: ReturnType<typeof idMaps>): ModelLine[] {
  const mk = c.matchKey
  const keyFields = mk.kind === 'id_map' ? [] : mk.kind === 'external_id' ? [mk.field] : mk.fields
  // Returns [internal key, display key].
  const keyOf = (r: Row, side: 'src' | 'tgt'): [string, string] => {
    if (mk.kind === 'id_map') {
      if (side === 'tgt') return [r.Id, r.Id]
      const mapped = maps.widgets.get(r.Id)
      return mapped === undefined ? [`unmapped ${r.Id}`, ''] : [mapped, mapped]
    }
    const values = keyFields.map((f) => normalize(TYPES[f], r[f as keyof Row]))
    if (values.every((v) => v === '')) return [`blank ${side} ${r.Id}`, '']
    const display = values.length === 1 ? values[0] : JSON.stringify(values)
    return [`value ${display}`, display]
  }

  const groups = new Map<string, { display: string; src: Row[]; tgt: Row[] }>()
  for (const side of ['src', 'tgt'] as const) {
    for (const r of rows[side]) {
      const [k, display] = keyOf(r, side)
      const g = groups.get(k) ?? { display, src: [], tgt: [] }
      g[side].push(r)
      groups.set(k, g)
    }
  }

  const lines: ModelLine[] = []
  const base = { fields: [], notComparable: [], sourceCount: null, targetCount: null }
  for (const g of groups.values()) {
    if (g.src.length > 1 || g.tgt.length > 1) {
      lines.push({
        ...base,
        key: g.display,
        category: 'duplicate_key',
        sourceId: null,
        targetId: null,
        sourceCount: g.src.length,
        targetCount: g.tgt.length,
      })
    } else if (g.tgt.length === 0) {
      lines.push({ ...base, key: g.display, category: 'only_in_source', sourceId: g.src[0].Id, targetId: null })
    } else if (g.src.length === 0) {
      lines.push({ ...base, key: g.display, category: 'only_in_target', sourceId: null, targetId: g.tgt[0].Id })
    } else {
      const s = g.src[0]
      const t = g.tgt[0]
      const fields: string[] = []
      const notComparable: string[] = []
      for (const f of COMPARED) {
        if (f === 'Account__c') {
          const value = s.Account__c.trim()
          const translated = value === '' ? '' : maps.accounts.get(value)
          if (translated === undefined) notComparable.push(f)
          else if (!sameRef(translated, t.Account__c.trim())) fields.push(f)
        } else if (normalize(TYPES[f], s[f]) !== normalize(TYPES[f], t[f])) {
          fields.push(f)
        }
      }
      lines.push({
        ...base,
        key: g.display,
        category: fields.length > 0 ? 'different' : 'identical',
        sourceId: s.Id,
        targetId: t.Id,
        fields,
        notComparable,
      })
    }
  }
  return lines
}

// ---------------------------------------------------------------------------

const canonical = (lines: ModelLine[]) =>
  lines
    .map((l) =>
      JSON.stringify([l.key, l.category, l.sourceId, l.targetId, l.fields, l.notComparable, l.sourceCount, l.targetCount]),
    )
    .sort()

function fromResult(l: ComparisonResultLine): ModelLine {
  const dup = l.category === 'duplicate_key'
  return {
    key: l.key,
    category: l.category,
    sourceId: l.sourceId,
    targetId: l.targetId,
    fields: l.fields,
    notComparable: l.notComparable,
    sourceCount: dup ? (l.sourceCount ?? 0) : null,
    targetCount: dup ? (l.targetCount ?? 0) : null,
  }
}

let dataDir: string

beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'compare-model-'))
})

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

describe('Property 23: comparison matches a reference model', () => {
  it('gives the reference categories and counts for every key', { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const rows = rowsOf(c)
        const maps = idMaps(c)
        const storage = new MemoryStorage()
        const gateway = new CsvGateway({ [SRC_ORG]: rows.src, [TGT_ORG]: rows.tgt })
        const scope = {
          mode: 'sample' as const,
          sourceOrgId: CONTEXT.source.orgId,
          targetOrgId: CONTEXT.target.orgId,
          runId: null,
          origin: 'comparison' as const,
        }
        await storage.idMap.putMany([
          ...[...maps.accounts].map(([sourceId, targetId]) => ({ ...scope, object: 'Account', sourceId, targetId })),
          ...[...maps.widgets].map(([sourceId, targetId]) => ({ ...scope, object: OBJECT, sourceId, targetId })),
        ])
        const comparison = await storage.dataComparisons.create({
          mode: 'sample',
          planId: null,
          sourceEnvId: 'env-src',
          targetEnvId: 'env-tgt',
          spec: {
            objects: [
              {
                object: OBJECT,
                comparedFields: [...COMPARED],
                sourceFilter: { condition: null, limit: null },
                targetFilter: null,
                matchKey: c.matchKey,
              },
            ],
          },
          actor: 'user',
        })

        const done = await runComparison(comparison.id, CONTEXT, {
          gateway,
          storage,
          waiter: createJobWaiter({ gateway: () => gateway, storage: () => storage, sleep: async () => {} }),
          openIndex: openScratchIndex,
          dataDir,
        })
        expect(done.status, done.errorMessage ?? '').toBe('succeeded')

        const resultsFile = path.join(dataDir, 'comparisons', comparison.id, 'results', '0.jsonl')
        const actual = readFileSync(resultsFile, 'utf8')
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => fromResult(JSON.parse(l) as ComparisonResultLine))
        rmSync(path.join(dataDir, 'comparisons', comparison.id), { recursive: true, force: true })

        const expected = referenceModel(c, rows, maps)
        expect(canonical(actual)).toEqual(canonical(expected))

        const counts: Record<ComparisonCategory, number> = {
          only_in_source: 0,
          only_in_target: 0,
          identical: 0,
          different: 0,
          duplicate_key: 0,
        }
        for (const l of expected) counts[l.category]++
        expect(done.counts).toEqual({ [OBJECT]: counts })

        // Every exported record is accounted for by exactly one key.
        const covered = (side: 'sourceId' | 'targetId', count: 'sourceCount' | 'targetCount') =>
          actual.reduce((n, l) => n + (l.category === 'duplicate_key' ? (l[count] ?? 0) : l[side] ? 1 : 0), 0)
        expect(covered('sourceId', 'sourceCount')).toBe(rows.src.length)
        expect(covered('targetId', 'targetCount')).toBe(rows.tgt.length)
        // Duplicate keys are never compared.
        for (const l of actual.filter((x) => x.category === 'duplicate_key')) {
          expect(l.fields).toEqual([])
          expect(l.notComparable).toEqual([])
        }
      }),
      RUNS,
    )
  })
})
