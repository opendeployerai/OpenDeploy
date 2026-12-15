/**
 * Property 18: Rollback plan.
 *
 * For all run families (a run with its Retry_Runs and copy runs) with generated
 * `run_records` and Load_Orders, `rollbackPlan` deletes exactly the records
 * with `created = 1`, grouped by object in reverse Load_Order, and never
 * includes a record with `created = 0`. In the delete results, failures with
 * `ENTITY_IS_DELETED` or `INVALID_CROSS_REFERENCE_KEY` are counted as already
 * deleted and others as failed.
 *
 * A target id the family both inserted and later updated is deleted (the
 * family created it) and is not counted as updated; the oracle below models
 * that rule explicitly.
 *
 * **Validates: Requirements 12.2, 12.3, 12.4**
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyDeleteResult, countDeleteResults, rollbackPlan, runFamily } from './status'
import type { MigrationRun, RunKind, RunRecord } from './types'

const RUNS = { numRuns: 200 }

const OBJECTS = ['Account', 'Contact', 'Opportunity', 'Case', 'Lead', 'Zeta__c'] as const
const KINDS: RunKind[] = ['dry_run', 'run', 'retry', 'copy_missing', 'rollback']

type FamilyRun = Pick<MigrationRun, 'id' | 'kind' | 'parentRunId'>

/** Runs r0..rN; r0 is the root run, every other run may point at any run (cycles allowed). */
const runsArb: fc.Arbitrary<FamilyRun[]> = fc
  .integer({ min: 0, max: 8 })
  .chain((n) =>
    fc.array(
      fc.record({
        kind: fc.constantFrom(...KINDS),
        parent: fc.option(fc.integer({ min: 0, max: n + 1 }), { nil: null }),
      }),
      { minLength: n, maxLength: n },
    ),
  )
  .map((rest) => [
    { id: 'r0', kind: 'run' as RunKind, parentRunId: null },
    ...rest.map((r, i) => ({
      id: `r${i + 1}`,
      kind: r.kind,
      // index n+1 names a run that does not exist
      parentRunId: r.parent === null ? null : `r${r.parent}`,
    })),
  ])

const targetIdArb = fc.integer({ min: 0, max: 11 }).map((n) => `001T0000000${String(n).padStart(4, '0')}`)

function recordsArb(runIds: string[]): fc.Arbitrary<RunRecord[]> {
  return fc.array(
    fc.record({
      runId: fc.constantFrom(...runIds, 'other-run'),
      object: fc.constantFrom(...OBJECTS),
      targetId: targetIdArb,
      created: fc.boolean(),
    }),
    { maxLength: 60 },
  )
}

const loadOrderArb = fc.shuffledSubarray([...OBJECTS])

/** Independent oracle for the family: fixed point over parent links of retry and copy runs. */
function expectedFamily(rootId: string, runs: FamilyRun[]): Set<string> {
  const family = new Set([rootId])
  let changed = true
  while (changed) {
    changed = false
    for (const run of runs) {
      if (family.has(run.id)) continue
      if (run.kind !== 'retry' && run.kind !== 'copy_missing') continue
      if (run.parentRunId !== null && family.has(run.parentRunId)) {
        family.add(run.id)
        changed = true
      }
    }
  }
  return family
}

describe('Property 18: Rollback plan', () => {
  it('runFamily follows retries and copy runs transitively, excluding dry runs and rollbacks', () => {
    fc.assert(
      fc.property(runsArb, (runs) => {
        const family = runFamily('r0', runs)
        expect([...family].sort()).toEqual([...expectedFamily('r0', runs)].sort())
        for (const run of runs) {
          if (run.id !== 'r0' && family.has(run.id)) expect(['retry', 'copy_missing']).toContain(run.kind)
        }
      }),
      RUNS,
    )
  })

  it('deletes exactly the created records of the family, in reverse Load_Order, and never an updated-only record', () => {
    fc.assert(
      fc.property(
        runsArb.chain((runs) =>
          fc.tuple(fc.constant(runs), recordsArb(runs.map((r) => r.id)), loadOrderArb),
        ),
        ([runs, records, loadOrder]) => {
          const family = runFamily('r0', runs)
          const plan = rollbackPlan(records, loadOrder, family)
          const inFamily = records.filter((r) => family.has(r.runId))

          // Expected sets per object
          const insertedBy = new Map<string, Set<string>>()
          const updatedBy = new Map<string, Set<string>>()
          for (const r of inFamily) {
            const index = r.created ? insertedBy : updatedBy
            if (!index.has(r.object)) index.set(r.object, new Set())
            index.get(r.object)?.add(r.targetId)
          }
          const objectsWithRecords = new Set([...insertedBy.keys(), ...updatedBy.keys()])

          // One entry per object with records
          const planObjects = plan.objects.map((o) => o.object)
          expect(new Set(planObjects).size).toBe(planObjects.length)
          expect([...planObjects].sort()).toEqual([...objectsWithRecords].sort())

          // Order: objects missing from loadOrder first sorted by name, then reverse loadOrder
          const loadOrderNames: readonly string[] = loadOrder
          const missing = planObjects.filter((o) => !loadOrderNames.includes(o))
          const known = planObjects.filter((o) => loadOrderNames.includes(o))
          expect(planObjects).toEqual([...missing, ...known])
          expect(missing).toEqual([...missing].sort())
          const reversed = [...loadOrder].reverse().filter((o) => objectsWithRecords.has(o))
          expect(known).toEqual(reversed)

          let insertedTotal = 0
          let updatedTotal = 0
          for (const entry of plan.objects) {
            const ins = insertedBy.get(entry.object) ?? new Set<string>()
            const upd = updatedBy.get(entry.object) ?? new Set<string>()
            // Each inserted target id exactly once
            expect(new Set(entry.deleteIds).size).toBe(entry.deleteIds.length)
            expect([...entry.deleteIds].sort()).toEqual([...ins].sort())
            // Never a record that was only updated
            for (const id of entry.deleteIds) expect(ins.has(id)).toBe(true)
            for (const id of upd) if (!ins.has(id)) expect(entry.deleteIds).not.toContain(id)
            // Updated count excludes ids the family also inserted
            const expectedUpdated = [...upd].filter((id) => !ins.has(id)).length
            expect(entry.updatedCount).toBe(expectedUpdated)
            insertedTotal += ins.size
            updatedTotal += expectedUpdated
          }
          expect(plan.insertedTotal).toBe(insertedTotal)
          expect(plan.updatedTotal).toBe(updatedTotal)

          // Records outside the family never reach the plan
          const deleted = new Set(plan.objects.flatMap((o) => o.deleteIds.map((id) => `${o.object}|${id}`)))
          for (const r of records) {
            if (family.has(r.runId)) continue
            const key = `${r.object}|${r.targetId}`
            const alsoInFamily = inFamily.some((f) => f.created && `${f.object}|${f.targetId}` === key)
            if (!alsoInFamily) expect(deleted.has(key)).toBe(false)
          }
        },
      ),
      RUNS,
    )
  })

  it('counts ENTITY_IS_DELETED and INVALID_CROSS_REFERENCE_KEY failures as already deleted, other failures as failed', () => {
    const alreadyArb = fc
      .tuple(
        fc.constantFrom('ENTITY_IS_DELETED', 'INVALID_CROSS_REFERENCE_KEY'),
        fc.constantFrom('', ':entity is deleted:--', ': invalid cross reference id:--', ' extra'),
      )
      .map(([code, tail]) => ({ success: false, error: `${code}${tail}`, expected: 'already_deleted' as const }))
    const failedArb = fc
      .oneof(
        fc.constantFrom(
          'UNABLE_TO_LOCK_ROW:unable to obtain exclusive access',
          'DELETE_FAILED:cannot delete',
          'ENTITY_IS_DELETEDX:not the same code',
          'INSUFFICIENT_ACCESS_OR_READONLY:no access',
          '',
        ),
        fc.string({ maxLength: 20 }).filter((s) => !/^\s*(ENTITY_IS_DELETED|INVALID_CROSS_REFERENCE_KEY)(\s|:|$)/.test(s)),
      )
      .chain((error) => fc.constantFrom<string | null | undefined>(error, ...(error === '' ? [null, undefined] : [])))
      .map((error) => ({ success: false, error, expected: 'failed' as const }))
    const successArb = fc
      .option(fc.string({ maxLength: 10 }), { nil: null })
      .map((error) => ({ success: true, error, expected: 'deleted' as const }))

    fc.assert(
      fc.property(fc.array(fc.oneof(alreadyArb, failedArb, successArb), { maxLength: 40 }), (results) => {
        for (const r of results) expect(classifyDeleteResult(r)).toBe(r.expected)
        const counts = countDeleteResults(results)
        expect(counts).toEqual({
          succeeded: results.filter((r) => r.expected === 'deleted').length,
          alreadyDeleted: results.filter((r) => r.expected === 'already_deleted').length,
          failed: results.filter((r) => r.expected === 'failed').length,
        })
      }),
      RUNS,
    )
  })
})
