/**
 * Run statuses, retries, second-pass updates, and Rollback plans
 * (design: "Statuses and plans"; Requirements 9.2, 10.5, 10.6, 12.2-12.4).
 *
 * Pure functions: the executor and the service read steps, Error_File rows,
 * ID_Map entries, and `run_records` from storage and pass them in. Nothing here
 * runs a command or touches the file system.
 */
import type { MigrationRun, RunRecord, RunStatus, RunStep, StepKind } from './types'

// ---------------------------------------------------------------------------
// ID_Map lookups

/**
 * Looks up the target id of a source id in the ID_Map. Salesforce record ids
 * are unique within an org, so the source id alone names the entry.
 */
export type IdLookup = ReadonlyMap<string, string> | ((sourceId: string) => string | undefined)

function lookup(idMap: IdLookup, sourceId: string): string | undefined {
  const targetId = typeof idMap === 'function' ? idMap(sourceId) : idMap.get(sourceId)
  return targetId === undefined || targetId === null || targetId === '' ? undefined : targetId
}

// ---------------------------------------------------------------------------
// Run status fold (R10.5)

export type FoldableStep = Pick<RunStep, 'status' | 'counts'>

/**
 * The Final_Status of a run whose steps have all finished. `failed` when a
 * step could not run, otherwise `partially_succeeded` when a step has failed or
 * unprocessed rows, otherwise `succeeded`. Canceled runs are set directly by
 * the executor and never folded.
 */
export function foldRunStatus(steps: Iterable<FoldableStep>): Extract<RunStatus, 'succeeded' | 'partially_succeeded' | 'failed'> {
  let rowsFailed = false
  for (const step of steps) {
    if (step.status === 'failed') return 'failed'
    if ((step.counts.failed ?? 0) > 0 || (step.counts.unprocessed ?? 0) > 0) rowsFailed = true
  }
  return rowsFailed ? 'partially_succeeded' : 'succeeded'
}

// ---------------------------------------------------------------------------
// Retry set (R10.6)

/** Why a row is in an Error_File. */
export type ErrorRowOutcome = 'failed' | 'unprocessed'

/**
 * One Error_File row as the retry logic needs it. The Error_File also holds the
 * transformed values and `src:<field>` columns; callers keep them on `T`.
 */
export type RetryCandidate = {
  object: string
  /** Kind of the Run_Step whose Error_File holds the row. */
  stepKind: StepKind
  outcome: ErrorRowOutcome
  sourceId: string
}

/**
 * The rows a Retry_Run loads: the failed and unprocessed rows of the run's load
 * steps, per object, each source id once (first occurrence wins, in input
 * order). Rows of `deferred_update` steps are left out because their record
 * was already loaded (R9.3), and so are rows of export and delete steps.
 *
 * The returned rows keep their `srcLookups`; the Retry_Run rewrites their
 * In_Plan_Lookups through the current ID_Map in `transformRow`.
 */
export function retrySet<T extends RetryCandidate>(rows: Iterable<T>): Map<string, T[]> {
  const byObject = new Map<string, T[]>()
  const seen = new Map<string, Set<string>>()
  for (const row of rows) {
    if (row.stepKind !== 'load') continue
    if (row.outcome !== 'failed' && row.outcome !== 'unprocessed') continue
    let ids = seen.get(row.object)
    if (ids === undefined) {
      ids = new Set()
      seen.set(row.object, ids)
    }
    if (ids.has(row.sourceId)) continue
    ids.add(row.sourceId)
    let list = byObject.get(row.object)
    if (list === undefined) {
      list = []
      byObject.set(row.object, list)
    }
    list.push(row)
  }
  return byObject
}

/** `retrySet` as the `onlySourceIds` of a Retry_Run, or `null` when nothing is left to retry. */
export function retrySourceIds(set: ReadonlyMap<string, readonly RetryCandidate[]>): Record<string, string[]> | null {
  const out: Record<string, string[]> = {}
  let any = false
  for (const [object, rows] of set) {
    if (rows.length === 0) continue
    out[object] = rows.map((r) => r.sourceId)
    any = true
  }
  return any ? out : null
}

// ---------------------------------------------------------------------------
// Deferred update set (R9.2)

/** A loaded row of one object with the source ids of its Deferred_Lookups (from `srcLookups`). */
export type DeferredRow = {
  sourceId: string
  /** By Deferred_Lookup field name; `null` or `''` when the source record had no value. */
  deferred: Readonly<Record<string, string | null | undefined>>
}

/** One row of the second-pass `sf data update bulk` file. */
export type DeferredUpdate = {
  sourceId: string
  /** The loaded record in the target org. */
  targetId: string
  /** Exactly the Deferred_Lookups whose source ids map, set to their target ids. */
  fields: Record<string, string>
}

/**
 * The second-pass updates of one object: every row that has a target id and at
 * least one Deferred_Lookup whose source id has a target id. Each update sets
 * only the fields whose source ids map, so unmapped lookups stay blank.
 */
export function deferredUpdateSet(rows: Iterable<DeferredRow>, idMap: IdLookup): DeferredUpdate[] {
  const updates: DeferredUpdate[] = []
  for (const row of rows) {
    const targetId = lookup(idMap, row.sourceId)
    if (targetId === undefined) continue
    const fields: Record<string, string> = {}
    let any = false
    for (const [field, srcId] of Object.entries(row.deferred)) {
      if (srcId === null || srcId === undefined || srcId === '') continue
      const mapped = lookup(idMap, srcId)
      if (mapped === undefined) continue
      fields[field] = mapped
      any = true
    }
    if (any) updates.push({ sourceId: row.sourceId, targetId, fields })
  }
  return updates
}

// ---------------------------------------------------------------------------
// Rollback plan (R12.1-12.4)

type FamilyRun = Pick<MigrationRun, 'id' | 'kind' | 'parentRunId'>

/**
 * The ids of a run and the Retry_Runs and copy runs that belong to it,
 * following `parentRunId` transitively (a retry of a retry belongs to the same
 * family). Dry_Runs and Rollbacks are never part of a family.
 */
export function runFamily(rootId: string, runs: Iterable<FamilyRun>): Set<string> {
  const children = new Map<string, FamilyRun[]>()
  for (const run of runs) {
    if (run.parentRunId === null) continue
    if (run.kind !== 'retry' && run.kind !== 'copy_missing') continue
    const list = children.get(run.parentRunId)
    if (list === undefined) children.set(run.parentRunId, [run])
    else list.push(run)
  }
  const family = new Set<string>([rootId])
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop() as string
    for (const child of children.get(id) ?? []) {
      if (family.has(child.id)) continue
      family.add(child.id)
      stack.push(child.id)
    }
  }
  return family
}

export type RollbackObjectPlan = {
  object: string
  /** Target ids of the records the family inserted, each once. */
  deleteIds: string[]
  /** Records an upsert updated; they keep their migrated values (R12.3). */
  updatedCount: number
}

export type RollbackPlan = {
  /** One entry per object with records, in delete order: reverse Load_Order (R12.2). */
  objects: RollbackObjectPlan[]
  insertedTotal: number
  updatedTotal: number
}

/**
 * Plans the Rollback of a run family. Only `run_records` with `created` true
 * are deleted; updated records are counted and never deleted (R12.2, R12.3).
 * A target id that the family both inserted and later updated is deleted,
 * because the family created it, and is not counted as updated.
 *
 * Objects are ordered by reverse `loadOrder`. Objects that are not in
 * `loadOrder` (the plan changed after the run) come first, sorted by name,
 * since nothing in the current plan loads after them.
 *
 * `familyIds` limits the records to the family; when omitted, every record
 * passed in is used.
 */
export function rollbackPlan(
  records: Iterable<RunRecord>,
  loadOrder: readonly string[],
  familyIds?: ReadonlySet<string>,
): RollbackPlan {
  const inserted = new Map<string, Set<string>>()
  const updated = new Map<string, Set<string>>()
  const add = (index: Map<string, Set<string>>, object: string, id: string) => {
    let set = index.get(object)
    if (set === undefined) {
      set = new Set()
      index.set(object, set)
    }
    set.add(id)
  }
  for (const record of records) {
    if (familyIds !== undefined && !familyIds.has(record.runId)) continue
    add(record.created ? inserted : updated, record.object, record.targetId)
  }

  const objects = new Set<string>([...inserted.keys(), ...updated.keys()])
  const position = new Map(loadOrder.map((o, i) => [o, i] as const))
  const ordered = [...objects].sort((a, b) => {
    const pa = position.get(a)
    const pb = position.get(b)
    if (pa === undefined && pb === undefined) return a < b ? -1 : a > b ? 1 : 0
    if (pa === undefined) return -1
    if (pb === undefined) return 1
    return pb - pa
  })

  let insertedTotal = 0
  let updatedTotal = 0
  const plan: RollbackObjectPlan[] = ordered.map((object) => {
    const ins = inserted.get(object) ?? new Set<string>()
    let updatedCount = 0
    for (const id of updated.get(object) ?? []) if (!ins.has(id)) updatedCount++
    insertedTotal += ins.size
    updatedTotal += updatedCount
    return { object, deleteIds: [...ins], updatedCount }
  })
  return { objects: plan, insertedTotal, updatedTotal }
}

// ---------------------------------------------------------------------------
// Delete results (R12.4)

/** Bulk API error codes that mean the record is already gone from the target org. */
export const ALREADY_DELETED_CODES = ['ENTITY_IS_DELETED', 'INVALID_CROSS_REFERENCE_KEY'] as const

export type DeleteOutcome = 'deleted' | 'already_deleted' | 'failed'

/**
 * Classifies one row of a delete job's results. `error` is the `sf__Error`
 * text of a failed row, which starts with the status code, for example
 * `ENTITY_IS_DELETED:entity is deleted:--`.
 */
export function classifyDeleteResult(result: { success: boolean; error?: string | null }): DeleteOutcome {
  if (result.success) return 'deleted'
  const error = (result.error ?? '').trim()
  for (const code of ALREADY_DELETED_CODES) {
    if (error === code || error.startsWith(`${code}:`) || error.startsWith(`${code} `)) return 'already_deleted'
  }
  return 'failed'
}

export type DeleteCounts = { succeeded: number; alreadyDeleted: number; failed: number }

/** Counts delete results for a Rollback's Run_Step. */
export function countDeleteResults(results: Iterable<{ success: boolean; error?: string | null }>): DeleteCounts {
  const counts: DeleteCounts = { succeeded: 0, alreadyDeleted: 0, failed: 0 }
  for (const result of results) {
    const outcome = classifyDeleteResult(result)
    if (outcome === 'deleted') counts.succeeded++
    else if (outcome === 'already_deleted') counts.alreadyDeleted++
    else counts.failed++
  }
  return counts
}
