/**
 * DataMigrationService comparison operations (bulk-data-migration task 11.3;
 * design "DataMigrationService" and "Comparison").
 *
 * The service only stores comparisons. The MigrationExecutor picks up pending
 * Data_Comparisons on its next tick (Monitor_Lease holder only) and runs
 * `runComparison`, so `startComparison` returns as soon as the comparison is
 * stored.
 *
 * - `startComparison` starts a comparison of every Plan_Object of a plan, or
 *   of one object between any two saved Environments (R15.1, R15.2). Both
 *   Environments must be saved and available (R13.1). A comparison only runs
 *   describe, query, and export commands (R15.14), so it needs no typed
 *   label, is allowed for agents, and is not blocked by a busy target. Each
 *   object gets its Compared_Fields, filters, and Match_Key here:
 *   - Compared_Fields must exist in both orgs with compatible types. The
 *     default for a Plan_Object is its selected fields without masked ones,
 *     and for one object every offered field (R15.6).
 *   - The target uses the source filter unless a target filter is given
 *     (R15.3).
 *   - The Match_Key defaults to `defaultMatchKey` (R15.4). An object without
 *     one is refused with rule `match_key_required` (R15.5).
 * - `getComparison` returns the comparison with its category counts and one
 *   page of the different records of one object (R15.12).
 * - `exportComparison` writes the CSV export (R15.13).
 * - `copyMissing` checks, in order: the comparison is finished, started from
 *   a plan, and within 24 hours (R16.1, R16.4); both Environments are
 *   available (R13.1); a production target needs the typed label from a user
 *   and is refused for an agent (R13.2, R13.3, R14.4); the target is free
 *   (R13.5); and the plan lock (R1.8). Then `startCopyMissing` writes the
 *   matched pairs to the ID_Map and creates the `copy_missing` run (R16.2,
 *   R16.3, R16.5).
 */

import { MIGRATION_LIST_MAX } from '../storage'
import { COMPARISON_CATEGORIES, type ComparisonDifference, defaultMatchKey, exportComparisonCsv, offeredComparedFields, readComparisonDifferences } from './compare'
import { isComparisonFresh, startCopyMissing } from './copy-missing'
import { comparedFields as compatibleFields, fieldSelection, type FieldSelectionEntry } from './describe'
import { checkFilter as checkFilterParts } from './filter'
import type { DataServiceContext, RunnableEnvironments } from './service'
import { fail, ok } from './service-results'
import type {
  Actor,
  ComparisonCategory,
  ComparisonObjectSpec,
  DataComparison,
  DataResult,
  MatchKey,
  MigrationPlan,
  MigrationRun,
  PlanObject,
  SoqlFilter,
} from './types'

// ---------------------------------------------------------------------------
// Types

/** Choices for one compared object. Anything left out gets its default. */
export type ComparisonObjectInput = {
  object: string
  /** Fields compared in both orgs (R15.2, R15.6). */
  comparedFields?: string[]
  /** For a plan comparison, defaults to the Plan_Object's filter. */
  sourceFilter?: SoqlFilter
  /** `null` or left out: the source filter is used in the target org too (R15.3). */
  targetFilter?: SoqlFilter | null
  /** Required when the object has no default Match_Key (R15.4, R15.5). */
  matchKey?: MatchKey
}

export type ComparisonInput =
  /** Every Plan_Object of the plan (R15.1), with optional choices per object. */
  | { planId: string; objects?: ComparisonObjectInput[] }
  /** One object between any two saved Environments (R15.1, R15.2). */
  | { sourceEnvId: string; targetEnvId: string; object: ComparisonObjectInput }

/** Which page of differences `getComparison` returns. */
export type ComparisonPage = {
  /** Defaults to the first compared object. */
  object?: string
  offset?: number
  limit?: number
}

export const COMPARISON_PAGE_DEFAULT = 50
export const COMPARISON_PAGE_MAX = 200

export type ComparisonDifferencePage = {
  object: string
  offset: number
  limit: number
  items: ComparisonDifference[]
  hasMore: boolean
}

export type ComparisonView = {
  comparison: DataComparison
  sourceLabel: string | null
  targetLabel: string | null
  /** Records only in the source, summed over the objects; 0 until the comparison has finished. */
  onlyInSourceTotal: number
  /** True when the Data_Migration_Screen should offer "Copy missing records" (R16.1, R16.4). */
  canCopyMissing: boolean
  /** True when the copy needs the target's typed label (R13.2). */
  requiresTypedLabel: boolean
  /** The requested page of different records, once the comparison succeeded (R15.12). */
  differences: ComparisonDifferencePage | null
}

export type ComparisonExport = { path: string; fileName: string; rows: number }

export type ComparisonOperations = {
  listComparisons(limit?: number): Promise<DataComparison[]>
  startComparison(input: ComparisonInput, actor: Actor): Promise<DataResult<DataComparison>>
  getComparison(id: string, page?: ComparisonPage): Promise<ComparisonView | null>
  exportComparison(id: string): Promise<DataResult<ComparisonExport>>
  copyMissing(comparisonId: string, typedLabel?: string, actor?: Actor): Promise<DataResult<MigrationRun>>
}

// ---------------------------------------------------------------------------
// Helpers

const MAX_COMPOSITE_FIELDS = 3

function comparisonNotFound<T = never>(id: string): DataResult<T> {
  return fail('not_found', `No data comparison with id ${id} exists.`)
}

function normalizedFilter(filter: SoqlFilter | null | undefined): SoqlFilter {
  return { condition: filter?.condition ?? null, limit: filter?.limit ?? null }
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function onlyInSource(comparison: DataComparison): number {
  let total = 0
  for (const counts of Object.values(comparison.counts ?? {})) total += counts.only_in_source ?? 0
  return total
}

function emptyCounts(): Record<ComparisonCategory, number> {
  return Object.fromEntries(COMPARISON_CATEGORIES.map((c) => [c, 0])) as Record<ComparisonCategory, number>
}

/** Resolves names to the describe's spelling among `allowed`; the first unknown name fails. */
function resolveFields(
  object: string,
  names: readonly unknown[],
  allowed: readonly string[],
  what: string,
): DataResult<string[]> {
  const out: string[] = []
  for (const name of names) {
    const found = typeof name === 'string' ? allowed.find((a) => sameName(a, name)) : undefined
    if (found === undefined) {
      return fail('unknown_field', `${object}.${String(name)} cannot be ${what}: it must exist in both orgs with compatible types.`, {
        object,
        field: typeof name === 'string' ? name : undefined,
      })
    }
    if (!out.includes(found)) out.push(found)
  }
  return ok(out)
}

/** Checks a chosen Match_Key against the fields both orgs have (R15.5). */
function checkMatchKey(object: string, key: MatchKey, allowed: readonly string[]): DataResult<MatchKey> {
  switch (key?.kind) {
    case 'id_map':
      return ok({ kind: 'id_map' })
    case 'external_id': {
      const fields = resolveFields(object, [key.field], allowed, 'the Match_Key')
      return fields.ok ? ok({ kind: 'external_id', field: fields.value[0] }) : fields
    }
    case 'composite': {
      const names = Array.isArray(key.fields) ? key.fields : []
      const fields = resolveFields(object, names, allowed, 'part of the Match_Key')
      if (!fields.ok) return fields
      if (fields.value.length < 1 || fields.value.length > MAX_COMPOSITE_FIELDS) {
        return fail('invalid_plan', `${object}: a Composite_Key has one to ${MAX_COMPOSITE_FIELDS} different fields.`, {
          rule: 'composite_key_size',
          object,
        })
      }
      return ok({ kind: 'composite', fields: fields.value })
    }
    default:
      return fail('invalid_plan', `${object}: the Match_Key must be the ID_Map, an External_Id_Field, or a Composite_Key.`, {
        rule: 'match_key_kind',
        object,
      })
  }
}

// ---------------------------------------------------------------------------
// Operations

export function comparisonOperations(ctx: DataServiceContext): ComparisonOperations {
  async function findComparison(id: string): Promise<DataComparison | null> {
    if (typeof id !== 'string' || id === '') return null
    const comparison = await ctx.storage().dataComparisons.get(id)
    return comparison && comparison.mode === ctx.mode() ? comparison : null
  }

  /**
   * The spec of one object. `planObject` is set for a plan comparison and
   * gives the defaults; `choice` holds what the caller chose.
   */
  async function objectSpec(
    envs: RunnableEnvironments,
    object: string,
    selection: readonly FieldSelectionEntry[],
    planObject: PlanObject | null,
    choice: ComparisonObjectInput | undefined,
  ): Promise<DataResult<ComparisonObjectSpec>> {
    const allowed = compatibleFields(selection).filter((name) => name !== 'Id')

    let comparedFields: string[]
    if (choice?.comparedFields !== undefined) {
      if (!Array.isArray(choice.comparedFields)) {
        return fail('invalid_plan', `${object}: the Compared_Fields must be a list of field names.`, { object })
      }
      // The Local_User may include masked fields explicitly (R15.6).
      const resolved = resolveFields(object, choice.comparedFields, allowed, 'compared')
      if (!resolved.ok) return resolved
      comparedFields = resolved.value
    } else {
      const offered = offeredComparedFields(selection, planObject?.maskingRules ?? {})
      const fromPlan = planObject ? offered.filter((name) => planObject.fields.some((f) => sameName(f, name))) : []
      comparedFields = fromPlan.length > 0 ? fromPlan : offered
    }
    if (comparedFields.length === 0) {
      return fail('invalid_plan', `${object} has no fields to compare: no field exists in both orgs with compatible types.`, {
        rule: 'no_compared_fields',
        object,
      })
    }

    const sourceFilter = normalizedFilter(choice?.sourceFilter ?? planObject?.filter)
    const targetFilter = choice?.targetFilter ? normalizedFilter(choice.targetFilter) : null
    for (const [side, filter] of [['source', sourceFilter], ['target', targetFilter]] as const) {
      if (filter === null) continue
      const check = checkFilterParts(filter)
      if (!check.ok) return fail('invalid_filter', `${object} (${side} filter): ${check.reason}`, { object, rule: side })
    }

    let matchKey: MatchKey | null
    if (choice?.matchKey !== undefined) {
      const checked = checkMatchKey(object, choice.matchKey, allowed)
      if (!checked.ok) return checked
      matchKey = checked.value
    } else {
      const idMapCount = await ctx.storage().idMap.count({
        mode: ctx.mode(),
        sourceOrgId: envs.sourceOrgId,
        targetOrgId: envs.targetOrgId,
        object,
      })
      matchKey = defaultMatchKey(planObject ?? { operation: { kind: 'insert' } }, idMapCount)
      if (matchKey?.kind === 'external_id') {
        const checked = checkMatchKey(object, matchKey, allowed)
        if (!checked.ok) return checked
        matchKey = checked.value
      }
    }
    if (matchKey === null) {
      return fail(
        'invalid_plan',
        `${object} has no Match_Key: choose an External_Id_Field or a Composite_Key of up to ${MAX_COMPOSITE_FIELDS} fields.`,
        { rule: 'match_key_required', object },
      )
    }

    return ok({ object, comparedFields, sourceFilter, targetFilter, matchKey })
  }

  async function startComparison(input: ComparisonInput, actor: Actor): Promise<DataResult<DataComparison>> {
    let plan: MigrationPlan | null = null
    let sourceEnvId: string
    let targetEnvId: string
    let requested: { object: string; planObject: PlanObject | null; choice: ComparisonObjectInput | undefined }[]

    if (input && 'planId' in input) {
      plan = await ctx.findPlan(input.planId)
      if (!plan) return fail('not_found', `No migration plan with id ${input.planId} exists.`)
      if (plan.objects.length === 0) return fail('invalid_plan', 'The plan has no objects to compare.')
      const choices = Array.isArray(input.objects) ? input.objects : []
      for (const choice of choices) {
        if (!plan.objects.some((o) => sameName(o.object, choice?.object ?? ''))) {
          return fail('unknown_object', `${String(choice?.object)} is not an object of the plan.`, { object: choice?.object })
        }
      }
      sourceEnvId = plan.sourceEnvId
      targetEnvId = plan.targetEnvId
      requested = plan.objects.map((planObject) => ({
        object: planObject.object,
        planObject,
        choice: choices.find((c) => sameName(c.object, planObject.object)),
      }))
    } else if (input && typeof input.object?.object === 'string' && input.object.object.trim() !== '') {
      sourceEnvId = input.sourceEnvId
      targetEnvId = input.targetEnvId
      requested = [{ object: input.object.object.trim(), planObject: null, choice: input.object }]
    } else {
      return fail('invalid_plan', 'Choose a plan, or an object and two Environments, to compare.')
    }

    const envs = await ctx.runnableEnvironments(sourceEnvId, targetEnvId)
    if (!envs.ok) return envs
    const describes = await ctx.describeBoth(
      envs.value,
      requested.map((r) => r.object),
    )
    if (!describes.ok) return describes

    const objects: ComparisonObjectSpec[] = []
    for (const r of requested) {
      const { source, target } = describes.value[r.object]
      const spec = await objectSpec(envs.value, r.object, fieldSelection(source, target), r.planObject, r.choice)
      if (!spec.ok) return spec
      objects.push(spec.value)
    }

    const comparison = await ctx.storage().dataComparisons.create({
      mode: ctx.mode(),
      planId: plan?.id ?? null,
      sourceEnvId: envs.value.source.id,
      targetEnvId: envs.value.target.id,
      spec: { objects },
      actor,
    })
    return ok(comparison)
  }

  async function differencesPage(comparison: DataComparison, page: ComparisonPage | undefined): Promise<ComparisonDifferencePage | null> {
    if (comparison.status !== 'succeeded') return null
    const objects = comparison.spec.objects
    const object = page?.object !== undefined ? objects.find((o) => o.object === page.object)?.object : objects[0]?.object
    if (object === undefined) return null
    const offset = Number.isFinite(page?.offset) ? Math.max(0, Math.floor(page!.offset!)) : 0
    const rawLimit = Number.isFinite(page?.limit) ? Math.floor(page!.limit!) : COMPARISON_PAGE_DEFAULT
    const limit = Math.min(COMPARISON_PAGE_MAX, Math.max(1, rawLimit))
    const read = await readComparisonDifferences(
      { storage: ctx.storage(), dataDir: ctx.dataDir() },
      comparison.id,
      object,
      { offset, limit },
    )
    if (!read.ok) return null
    return { object, offset, limit, ...read.value }
  }

  return {
    listComparisons: (limit) => ctx.storage().dataComparisons.list(ctx.mode(), Math.min(limit ?? MIGRATION_LIST_MAX, MIGRATION_LIST_MAX)),

    startComparison,

    async getComparison(id, page) {
      const comparison = await findComparison(id)
      if (!comparison) return null
      const storage = ctx.storage()
      const [source, target] = await Promise.all([
        storage.environments.get(comparison.sourceEnvId),
        storage.environments.get(comparison.targetEnvId),
      ])
      const total = onlyInSource(comparison)
      const counts = comparison.counts
        ? Object.fromEntries(Object.entries(comparison.counts).map(([o, c]) => [o, { ...emptyCounts(), ...c }]))
        : null
      return {
        comparison: { ...comparison, counts },
        sourceLabel: source?.label ?? null,
        targetLabel: target?.label ?? null,
        onlyInSourceTotal: total,
        canCopyMissing: comparison.planId !== null && total > 0 && isComparisonFresh(comparison, new Date(ctx.now())),
        requiresTypedLabel: target?.orgType === 'production',
        differences: await differencesPage(comparison, page),
      }
    },

    async exportComparison(id) {
      const comparison = await findComparison(id)
      if (!comparison) return comparisonNotFound(id)
      const exported = await exportComparisonCsv({ storage: ctx.storage(), dataDir: ctx.dataDir() }, comparison.id)
      if (!exported.ok) return exported
      return ok({ path: exported.value.path, fileName: `comparison-${comparison.id}.csv`, rows: exported.value.rows })
    },

    async copyMissing(comparisonId, typedLabel, actor = 'user') {
      const comparison = await findComparison(comparisonId)
      if (!comparison) return comparisonNotFound(comparisonId)
      if (comparison.status !== 'succeeded') {
        return fail('not_found', 'The data comparison has no results: it has not finished successfully.')
      }
      if (comparison.planId === null) {
        return fail('not_found', 'Only a data comparison started from a migration plan can copy missing records.')
      }
      if (!isComparisonFresh(comparison, new Date(ctx.now()))) {
        return fail('comparison_stale', 'The data comparison finished more than 24 hours ago. Run a new comparison before copying.')
      }

      // Safety checks in the design's order (R13.1 to R13.3, R13.5, R14.4, R1.8).
      const envs = await ctx.runnableEnvironments(comparison.sourceEnvId, comparison.targetEnvId)
      if (!envs.ok) return envs
      const confirmed = ctx.confirmTarget(envs.value.target, actor, typedLabel)
      if (!confirmed.ok) return confirmed
      const free = await ctx.targetFree(envs.value.target.id)
      if (!free.ok) return free
      const active = await ctx.activeRunOf(comparison.planId)
      if (active) {
        return fail('plan_locked', `The plan has a run (${active.id}) that is still running.`, { rule: 'run_active' })
      }

      const started = await startCopyMissing(
        { comparisonId: comparison.id, sourceOrgId: envs.value.sourceOrgId, targetOrgId: envs.value.targetOrgId, actor },
        { storage: ctx.storage(), dataDir: ctx.dataDir(), now: () => new Date(ctx.now()) },
      )
      if (!started.ok) {
        if (started.error.code === 'target_busy') {
          // Storage refused the run: name the run that holds the target.
          const holder = (await ctx.storage().migrationRuns.listActive(ctx.mode())).find(
            (r) => r.kind !== 'dry_run' && r.targetEnvId === comparison.targetEnvId,
          )
          if (holder) return ctx.targetBusy(holder.id)
        }
        return started
      }
      return ok(started.value.run)
    },
  }
}
