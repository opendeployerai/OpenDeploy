/**
 * Property 16: Retry set.
 *
 * For all finished runs with generated Error_File rows, `retrySet` contains
 * exactly the failed and unprocessed rows per object, each once. The retried
 * rows' In_Plan_Lookups are rewritten from `srcLookups` through the current
 * ID_Map.
 *
 * **Validates: Requirements 10.6**
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { FieldInfo } from './describe'
import type { Edge } from './graph'
import { type ErrorRowOutcome, type RetryCandidate, retrySet, retrySourceIds } from './status'
import { buildTransformContext, transformRow } from './transform'
import type { StepKind } from './types'

const RUNS = { numRuns: 200 }

const OBJECTS = ['Account', 'Contact', 'Case'] as const
const STEP_KINDS: StepKind[] = ['export', 'load', 'deferred_update', 'delete', 'compare']
const OUTCOMES: ErrorRowOutcome[] = ['failed', 'unprocessed']

type Row = RetryCandidate & { index: number }

const sourceIdArb = fc.integer({ min: 0, max: 9 }).map((n) => `a0X00000000000${n}AAA`)

const rowsArb: fc.Arbitrary<Row[]> = fc
  .array(
    fc.record({
      object: fc.constantFrom(...OBJECTS),
      stepKind: fc.constantFrom(...STEP_KINDS),
      outcome: fc.constantFrom(...OUTCOMES),
      sourceId: sourceIdArb,
    }),
    { maxLength: 40 },
  )
  .map((rows) => rows.map((r, index) => ({ ...r, index })))

/** Reference model: per object, the first load-step Error_File row of each source id, in input order. */
function expectedRetrySet(rows: readonly Row[]): Map<string, number[]> {
  const out = new Map<string, number[]>()
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.stepKind !== 'load') continue
    const key = `${r.object}\u0000${r.sourceId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.set(r.object, [...(out.get(r.object) ?? []), r.index])
  }
  return out
}

describe('Property 16: Retry set', () => {
  it('holds exactly the failed and unprocessed load rows per object, each source id once', () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        const set = retrySet(rows)
        const expected = expectedRetrySet(rows)

        const actual = new Map([...set].map(([object, list]) => [object, list.map((r) => r.index)]))
        expect(actual).toEqual(expected)

        for (const [object, list] of set) {
          const ids = list.map((r) => r.sourceId)
          expect(new Set(ids).size).toBe(ids.length)
          for (const r of list) {
            expect(r.object).toBe(object)
            expect(r.stepKind).toBe('load')
          }
        }

        const onlySourceIds = retrySourceIds(set)
        if (expected.size === 0) expect(onlySourceIds).toBeNull()
        else {
          expect(onlySourceIds).toEqual(
            Object.fromEntries([...expected].map(([o, idx]) => [o, idx.map((i) => rows[i].sourceId)])),
          )
        }
      }),
      RUNS,
    )
  })

  // ---------------------------------------------------------------------------
  // In_Plan_Lookup rewrite of retried rows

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

  const targetFields: FieldInfo[] = [
    field('LastName', 'string', { length: 80, nillable: false }),
    field('AccountId', 'reference', { referenceTo: ['Account'], nillable: false }),
    field('Partner__c', 'reference', { referenceTo: ['Account'], nillable: true }),
  ]
  const edges: Edge[] = [
    { from: 'Contact', field: 'AccountId', to: 'Account', deferrable: false },
    { from: 'Contact', field: 'Partner__c', to: 'Account', deferrable: true },
  ]

  const accountSrcArb = fc.integer({ min: 0, max: 5 }).map((n) => `001000000000000${n}AA`)
  const lookupSrcArb = fc.oneof({ weight: 4, arbitrary: accountSrcArb }, { weight: 1, arbitrary: fc.constant('') })

  type ErrorFileRow = RetryCandidate & {
    srcLookups: Record<string, string>
    /** Transformed cells from the earlier run: stale target ids or blanks. */
    values: Record<string, string>
    lastName: string
  }

  const errorRowArb: fc.Arbitrary<ErrorFileRow> = fc.record({
    object: fc.constant('Contact'),
    stepKind: fc.constantFrom<StepKind>('load', 'deferred_update'),
    outcome: fc.constantFrom(...OUTCOMES),
    sourceId: sourceIdArb,
    srcLookups: fc.record({ AccountId: lookupSrcArb, Partner__c: lookupSrcArb }),
    values: fc.record({
      AccountId: fc.constantFrom('', '001STALE0000000AAA'),
      Partner__c: fc.constantFrom('', '001STALE0000001AAA'),
    }),
    lastName: fc.string({ minLength: 1, maxLength: 10 }).filter((s) => s.trim() !== ''),
  })

  // The current ID_Map of Account: a subset of source ids mapped to fresh target ids.
  const idMapArb = fc
    .subarray([0, 1, 2, 3, 4, 5])
    .map((ns) => new Map(ns.map((n) => [`001000000000000${n}AA`, `001NEW00000000${n}AAA`])))

  it("rewrites the retried rows' In_Plan_Lookups from srcLookups through the current ID_Map", () => {
    fc.assert(
      fc.property(fc.array(errorRowArb, { maxLength: 20 }), idMapArb, (rows, accountIds) => {
        const ctx = buildTransformContext({
          object: 'Contact',
          fields: ['LastName', 'AccountId', 'Partner__c'],
          targetFields,
          maskingRules: {},
          lookupRules: {},
          edges,
          deferred: [],
          skipMigrated: false,
          idMap: (object, id) => (object === 'Account' ? accountIds.get(id) : undefined),
          random: () => 0,
        })
        const accountCol = ctx.header.indexOf('AccountId')
        const partnerCol = ctx.header.indexOf('Partner__c')

        for (const r of retrySet(rows).get('Contact') ?? []) {
          // The Retry_Run rebuilds the source row from the Error_File's `src:<field>` columns.
          const result = transformRow(ctx, {
            Id: r.sourceId,
            LastName: r.lastName,
            AccountId: r.srcLookups.AccountId,
            Partner__c: r.srcLookups.Partner__c,
          })
          const account = r.srcLookups.AccountId === '' ? undefined : accountIds.get(r.srcLookups.AccountId)
          const partner = r.srcLookups.Partner__c === '' ? undefined : accountIds.get(r.srcLookups.Partner__c)

          if (result.status === 'skipped') throw new Error('skipMigrated is off')
          expect(result.sourceId).toBe(r.sourceId)
          // Never the stale cells of the earlier run.
          expect(result.values[accountCol]).toBe(account ?? '')
          expect(result.values[partnerCol]).toBe(partner ?? '')

          // AccountId is not nillable: a non-blank source id with no ID_Map entry fails the row.
          const accountMissing = r.srcLookups.AccountId !== '' && account === undefined
          expect(result.status).toBe(accountMissing ? 'failed' : 'ok')
          if (result.status === 'ok') {
            expect(result.pending.srcLookups).toEqual(r.srcLookups)
          } else {
            expect(result.srcLookups).toEqual(r.srcLookups)
          }
        }
      }),
      RUNS,
    )
  })
})
