/**
 * Copy missing records from a Data_Comparison (Requirement 16; design
 * "Comparison", Copy missing).
 *
 * `copyMissingLine` and `selectCopyMissing` are the pure selection: the
 * source ids of the only in source records of each Plan_Object (R16.2), and
 * the matched source and target id pairs of objects compared by a
 * Composite_Key or External_Id_Field (R16.3). Duplicate keys, records only in
 * the target, and objects matched through the ID_Map add nothing.
 *
 * `startCopyMissing` applies them to a finished comparison: it checks that
 * the comparison finished within 24 hours (R16.4), writes the matched pairs
 * to the ID_Map with `origin = 'comparison'` before the copy starts (R16.3),
 * and creates a `copy_missing` Migration_Run of the comparison's plan with
 * `onlySourceIds` (R16.2). The executor runs that run with the stages of a
 * normal run, so the plan's Masking_Rules and Lookup_Rules apply and the
 * In_Plan_Lookups are rewritten from the ID_Map (R16.2, R16.5).
 *
 * Safety rules (R16.5, R13): the caller (DataMigrationService.copyMissing)
 * checks that both Environments are saved and available, the typed
 * production label for users, and the refusal for agents before calling
 * `startCopyMissing`, and resolves the org ids. The target busy rule is
 * checked here before the ID_Map is written and again by storage when the
 * run is created (R13.5).
 *
 * The results files are streamed: only the copy set is held in memory, and
 * matched pairs are written in batches of MIGRATION_BATCH_SIZE.
 */
import type { DataMigrationStorage, IdMapPut, IdMapScope } from '../storage/types'
import { MIGRATION_BATCH_SIZE } from '../storage/types'
import { type ComparisonResultLine, readComparisonResults } from './compare'
import type { Actor, DataComparison, DataResult, MatchKey, MigrationPlan, MigrationRun } from './types'

/** How long after it finished a comparison may be copied from (R16.4). */
export const COPY_MISSING_FRESHNESS_MS = 24 * 60 * 60 * 1000

/** What one results line contributes to a copy. */
export type CopyMissingLineEffect =
  | { kind: 'copy'; sourceId: string }
  | { kind: 'pair'; sourceId: string; targetId: string }
  | null

/**
 * The effect of one results line: an only in source record is copied, and a
 * matched record (identical or different) of an object compared by a
 * Composite_Key or External_Id_Field is an ID_Map pair. Pairs of objects
 * matched through the ID_Map are already in it.
 */
export function copyMissingLine(line: ComparisonResultLine, matchKey: MatchKey): CopyMissingLineEffect {
  if (line.category === 'only_in_source') {
    return line.sourceId ? { kind: 'copy', sourceId: line.sourceId } : null
  }
  if ((line.category === 'identical' || line.category === 'different') && matchKey.kind !== 'id_map') {
    return line.sourceId && line.targetId ? { kind: 'pair', sourceId: line.sourceId, targetId: line.targetId } : null
  }
  return null
}

/** Whether the comparison finished successfully within 24 hours of `now` (R16.4). */
export function isComparisonFresh(comparison: Pick<DataComparison, 'status' | 'finishedAt'>, now: Date): boolean {
  if (comparison.status !== 'succeeded' || comparison.finishedAt === null) return false
  const finished = Date.parse(comparison.finishedAt)
  if (Number.isNaN(finished)) return false
  return now.getTime() - finished <= COPY_MISSING_FRESHNESS_MS
}

/** The Plan_Object name that a compared object stands for (names are case-insensitive), or `null`. */
function planObjectName(plan: Pick<MigrationPlan, 'objects'>, object: string): string | null {
  const lower = object.toLowerCase()
  return plan.objects.find((o) => o.object.toLowerCase() === lower)?.object ?? null
}

/** Adds `sourceId` to the copy set of `object` once. */
function addCopy(out: Record<string, string[]>, seen: Map<string, Set<string>>, object: string, sourceId: string) {
  let ids = seen.get(object)
  if (!ids) {
    ids = new Set()
    seen.set(object, ids)
    out[object] = []
  }
  if (ids.has(sourceId)) return
  ids.add(sourceId)
  out[object].push(sourceId)
}

export type CopyMissingObjectResults = {
  object: string
  matchKey: MatchKey
  lines: Iterable<ComparisonResultLine>
}

export type CopyMissingSelection = {
  /** By Plan_Object name: the only in source source ids, in results order. Objects with none are absent. */
  onlySourceIds: Record<string, string[]>
  /** Matched pairs of objects compared by a Composite_Key or External_Id_Field. */
  pairs: { object: string; sourceId: string; targetId: string }[]
}

/**
 * The copy selection of a comparison held in memory (R16.2, R16.3). Only
 * Plan_Objects get a copy set; pairs are kept for every compared object, so
 * that copied children can reference matched parents.
 */
export function selectCopyMissing(
  plan: Pick<MigrationPlan, 'objects'>,
  objects: readonly CopyMissingObjectResults[],
): CopyMissingSelection {
  const onlySourceIds: Record<string, string[]> = {}
  const seen = new Map<string, Set<string>>()
  const pairs: CopyMissingSelection['pairs'] = []
  for (const { object, matchKey, lines } of objects) {
    const planName = planObjectName(plan, object)
    for (const line of lines) {
      const effect = copyMissingLine(line, matchKey)
      if (effect?.kind === 'copy' && planName !== null) addCopy(onlySourceIds, seen, planName, effect.sourceId)
      else if (effect?.kind === 'pair') pairs.push({ object, sourceId: effect.sourceId, targetId: effect.targetId })
    }
  }
  return { onlySourceIds, pairs }
}

// ---------------------------------------------------------------------------
// Starting the copy

export type CopyMissingDeps = {
  storage: Pick<DataMigrationStorage, 'dataComparisons' | 'migrationPlans' | 'migrationRuns' | 'idMap'>
  /** Defaults to the configured Data_Directory. */
  dataDir?: string
  /** Defaults to the current time. */
  now?: () => Date
}

export type CopyMissingInput = {
  comparisonId: string
  /** Org ids of the comparison's source and target Environments (the ID_Map scope). */
  sourceOrgId: string
  targetOrgId: string
  actor: Actor
}

function failure(code: 'not_found' | 'comparison_stale' | 'nothing_to_copy' | 'target_busy' | 'invalid_plan', message: string): DataResult<never> {
  return { ok: false, error: { code, message } }
}

function busy(runningId: string): DataResult<never> {
  return failure('target_busy', `Another migration run (${runningId}) is pending or running for the target Environment.`)
}

/**
 * Writes the matched pairs of one object to the ID_Map, in batches. Pairs the
 * ID_Map already holds as active entries with the same target id are left
 * as they are, so their origin and run id are kept.
 */
async function writePairs(
  idMap: CopyMissingDeps['storage']['idMap'],
  scope: IdMapScope,
  pairs: readonly { sourceId: string; targetId: string }[],
): Promise<number> {
  if (pairs.length === 0) return 0
  const existing = await idMap.getMany(
    scope,
    pairs.map((p) => p.sourceId),
  )
  const puts: IdMapPut[] = pairs
    .filter((p) => existing.get(p.sourceId)?.targetId !== p.targetId)
    .map((p) => ({ ...scope, sourceId: p.sourceId, targetId: p.targetId, runId: null, origin: 'comparison' }))
  if (puts.length > 0) await idMap.putMany(puts)
  return puts.length
}

/**
 * Starts the copy of a comparison's only in source records (R16.2 to R16.5).
 * Refusals, in order: `not_found` (no comparison, not finished successfully,
 * not started from a plan, or the plan is gone), `comparison_stale` (finished
 * more than 24 hours ago, R16.4), `invalid_plan` (the plan's Environments
 * changed since the comparison), `nothing_to_copy` (no only in source records
 * of a Plan_Object), and `target_busy` (R13.5). Nothing is written when the
 * copy is refused before the ID_Map step.
 */
export async function startCopyMissing(
  input: CopyMissingInput,
  deps: CopyMissingDeps,
): Promise<DataResult<{ run: MigrationRun; pairsWritten: number }>> {
  const { storage } = deps
  const now = deps.now?.() ?? new Date()

  const comparison = await storage.dataComparisons.get(input.comparisonId)
  if (!comparison) return failure('not_found', 'The Data_Comparison does not exist.')
  if (comparison.status !== 'succeeded') {
    return failure('not_found', 'The Data_Comparison has no results: it has not finished successfully.')
  }
  if (comparison.planId === null) {
    return failure('not_found', 'Only a Data_Comparison started from a Migration_Plan can copy missing records.')
  }
  if (!isComparisonFresh(comparison, now)) {
    return failure('comparison_stale', 'The Data_Comparison finished more than 24 hours ago. Run a new comparison before copying.')
  }
  const plan = await storage.migrationPlans.get(comparison.planId)
  if (!plan) return failure('not_found', 'The Migration_Plan of the Data_Comparison does not exist.')
  if (plan.mode !== comparison.mode || plan.sourceEnvId !== comparison.sourceEnvId || plan.targetEnvId !== comparison.targetEnvId) {
    return failure('invalid_plan', "The Migration_Plan's Environments changed since the comparison. Run a new comparison before copying.")
  }

  // Pass 1: the copy set (R16.2).
  const onlySourceIds: Record<string, string[]> = {}
  const seen = new Map<string, Set<string>>()
  for (const [index, spec] of comparison.spec.objects.entries()) {
    const planName = planObjectName(plan, spec.object)
    if (planName === null) continue
    for await (const line of readComparisonResults(comparison, index, deps.dataDir)) {
      const effect = copyMissingLine(line, spec.matchKey)
      if (effect?.kind === 'copy') addCopy(onlySourceIds, seen, planName, effect.sourceId)
    }
  }
  if (Object.keys(onlySourceIds).length === 0) {
    return failure('nothing_to_copy', 'The Data_Comparison found no records only in the source org to copy.')
  }

  // Target busy before writing anything (storage checks again on create).
  const active = await storage.migrationRuns.listActive(comparison.mode)
  const holder = active.find((r) => r.kind !== 'dry_run' && r.targetEnvId === plan.targetEnvId)
  if (holder) return busy(holder.id)

  // Pass 2: matched pairs into the ID_Map before the copy starts (R16.3).
  let pairsWritten = 0
  for (const [index, spec] of comparison.spec.objects.entries()) {
    if (spec.matchKey.kind === 'id_map') continue
    const scope: IdMapScope = {
      mode: comparison.mode,
      sourceOrgId: input.sourceOrgId,
      targetOrgId: input.targetOrgId,
      object: planObjectName(plan, spec.object) ?? spec.object,
    }
    let batch: { sourceId: string; targetId: string }[] = []
    for await (const line of readComparisonResults(comparison, index, deps.dataDir)) {
      const effect = copyMissingLine(line, spec.matchKey)
      if (effect?.kind !== 'pair') continue
      batch.push({ sourceId: effect.sourceId, targetId: effect.targetId })
      if (batch.length >= MIGRATION_BATCH_SIZE) {
        pairsWritten += await writePairs(storage.idMap, scope, batch)
        batch = []
      }
    }
    pairsWritten += await writePairs(storage.idMap, scope, batch)
  }

  const created = await storage.migrationRuns.create({
    mode: plan.mode,
    planId: plan.id,
    kind: 'copy_missing',
    planSnapshot: plan,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    sourceOrgId: input.sourceOrgId,
    targetOrgId: input.targetOrgId,
    actor: input.actor,
    comparisonId: comparison.id,
    onlySourceIds,
  })
  if (!created.ok) return busy(created.runningId)
  return { ok: true, value: { run: created.run, pairsWritten } }
}
