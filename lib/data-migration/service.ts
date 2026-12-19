/**
 * DataMigrationService: the entry point of the Data_Migrator for routes, MCP
 * tools, and the Deployment_Assistant (design "DataMigrationService").
 *
 * The service follows `lib/orgs/service.ts`: a shared context
 * (`DataServiceContext`) and one group of operations per area. Each group is a
 * function of the context that returns its methods, and
 * `createDataMigrationService` spreads the groups into one object. The run and
 * comparison groups add their methods to `DataMigrationService` the same way.
 *
 * Plan group (R1, R2, R3.4, R3.5, R4.1, R4.7, R5.6):
 * - `listPlans` lists the live plans of the current mode with their
 *   Environment labels, object count, and latest non-dry run (R1.1).
 * - `getPlan` returns a live plan of the current mode, else null.
 * - `savePlan` creates a plan, or updates it when `id` is given. It checks, in
 *   this order: the plan lock (R1.8), the name, Environments, and shape
 *   (R1.2 to R1.4), every SOQL_Filter (R2.7, R2.8), that both Environments are
 *   saved and not removed, then the Field_Describes of every Plan_Object in
 *   both orgs (R2.3, R2.11, R5.6). Lookup_Rules on In_Plan_Lookups are dropped,
 *   because those fields are rewritten through the ID_Map. Each External_Lookup
 *   without a rule gets its default rule, and one with no default is rejected
 *   (R4.1 to R4.4). A cycle with no deferrable field is rejected (R3.4), and a
 *   fixed-id rule must name a record of the referenced object in the target
 *   org (R4.7). Only then is the plan stored (R1.5).
 * - `duplicatePlan` stores a copy under a new name (R1.6).
 * - `deletePlan` soft-deletes a plan; its runs and ID_Map stay (R1.7). Refused
 *   while a run of the plan is active (R1.8).
 * - `offeredObjects`, `describeObject`, `checkFilter`, and `loadOrder` read the
 *   orgs for the plan editor (R2.1, R2.3 to R2.6, R2.9, R3.5).
 *
 * Run group (`service-runs.ts`): Dry_Runs, Migration_Runs, retries, cancel,
 * Rollback with its preview, run views, and Error_File downloads, with the
 * safety checks that the context provides (`runnableEnvironments`,
 * `confirmTarget`, `targetFree`).
 *
 * Comparison group (`service-comparisons.ts`): Data_Comparisons with their
 * paged differences and CSV export, and copy missing with the same safety
 * checks (R15.1, R15.2, R15.12, R15.13, R16.1, R16.4). The MigrationExecutor
 * runs stored comparisons.
 *
 * The org argument of every gateway call is the Environment's username, as in
 * the executor. Gateway failures become `environment_unavailable` (org not
 * authorized), `unknown_object`, or `cli_error` with a redacted message.
 */

import { getConfig } from '../config'
import { availability, getOrgRegistry } from '../environments/registry'
import type { AuthorizedOrg } from '../salesforce/gateway'
import {
  getStorage,
  MIGRATION_LIST_MAX,
  StorageConstraintError,
  StorageNotFoundError,
  type Environment,
  type OrgSourceMode,
  type Storage,
} from '../storage'
import {
  fieldSelection,
  offeredObjects as offeredObjectList,
  preselectedFields,
  type FieldInfo,
  type FieldSelectionEntry,
  type SObjectSummary,
} from './describe'
import { buildCountQuery, checkFilter as checkFilterParts } from './filter'
import type { DataGateway, DetailReadOptions } from './gateway'
import { classifyLookups, planCycleError, planLoadOrder, type Edge, type ExternalLookup } from './graph'
import { getDataGateway } from './index'
import { checkFixedId, defaultLookupRule } from './lookups'
import { suggestMasks } from './masking'
import { duplicatePlan as duplicatePlanContents, validatePlan, type ValidatedPlan } from './plan'
import { fail, gatewayFailure, ok } from './service-results'
import { comparisonOperations, type ComparisonOperations } from './service-comparisons'
import { runOperations, type RunOperations } from './service-runs'
import type {
  Actor,
  DataResult,
  LookupRule,
  MaskingRule,
  MigrationPlan,
  PlanInput,
  PlanObject,
  PlanSummary,
  SoqlFilter,
} from './types'

// ---------------------------------------------------------------------------
// Results

export { fail, gatewayFailure, ok } from './service-results'

/** Maps a storage error from a plan write; anything else is rethrown. */
function storageFailure<T = never>(error: unknown): DataResult<T> {
  if (error instanceof StorageConstraintError) {
    switch (error.constraint) {
      case 'migration_plan_name_taken':
        return fail('invalid_plan_name', error.message, { rule: 'duplicate' })
      case 'migration_plan_same_environment':
        return fail('same_environment', error.message)
      case 'environment_unknown':
        return fail('environment_unavailable', error.message)
    }
  }
  if (error instanceof StorageNotFoundError) return fail('not_found', error.message)
  throw error
}

/** How `savePlan` reads Object_Describes: stale stored copies are loaded and awaited (org-metadata-cache R5.4). */
const SAVE_PLAN_READ: DetailReadOptions = Object.freeze({ awaitStale: true })

// ---------------------------------------------------------------------------
// Context

export type DataMigrationServiceDeps = {
  storage?: () => Storage
  gateway?: () => Promise<DataGateway>
  mode?: () => OrgSourceMode
  now?: () => number
  /** The orgs `sf org list` reports, for availability and org ids. Defaults to the Org_Registry's cached list. */
  orgs?: () => Promise<AuthorizedOrg[]>
  /** Data_Directory holding the `migrations` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
}

export type EnvironmentRole = 'source' | 'target'

export type EnvironmentPair = { source: Environment; target: Environment }

/** Two available Environments with the org ids that scope the ID_Map (R11.1). */
export type RunnableEnvironments = EnvironmentPair & { sourceOrgId: string; targetOrgId: string }

/** Field_Describes of Plan_Objects in the source and target orgs, by object name. */
export type ObjectDescribes = Record<string, { source: FieldInfo[]; target: FieldInfo[] }>

/** What every operation group shares. */
export type DataServiceContext = {
  storage: () => Storage
  gateway: () => Promise<DataGateway>
  mode: () => OrgSourceMode
  now: () => number
  /** A saved, not removed Environment of the current mode, else `environment_unavailable` (R13.1). */
  availableEnvironment(id: string, role: EnvironmentRole): Promise<DataResult<Environment>>
  availableEnvironments(sourceEnvId: string, targetEnvId: string): Promise<DataResult<EnvironmentPair>>
  /** A live plan of the current mode, or null. */
  findPlan(id: string): Promise<MigrationPlan | null>
  /** The pending or running non-dry run of the plan, if any (R1.8). */
  activeRunOf(planId: string): Promise<{ id: string } | null>
  /** Describes each object in both orgs. `options` controls how stored describes are read. */
  describeBoth(
    envs: EnvironmentPair,
    objects: readonly string[],
    options?: DetailReadOptions,
  ): Promise<DataResult<ObjectDescribes>>
  /** The id of the user the target Environment is authorized as, or null when it cannot be read (R4.3). */
  runningUserId(target: Environment): Promise<string | null>
  dataDir: () => string
  /**
   * Safety check 1 of every start (R13.1): both Environments are saved, not
   * removed, authorized, and connected, with their org ids.
   */
  runnableEnvironments(sourceEnvId: string, targetEnvId: string): Promise<DataResult<RunnableEnvironments>>
  /**
   * Safety checks 2 and 3 of a start that writes to the target org: a
   * Production_Environment target needs the exact typed label from a user
   * (R13.2, R13.3) and is refused for an agent (R14.4).
   */
  confirmTarget(target: Environment, actor: Actor, typedLabel: string | undefined): DataResult<null>
  /** Safety check 4 (R13.5): no other non-dry run is pending or running for the target Environment. */
  targetFree(targetEnvId: string): Promise<DataResult<null>>
  /** The `target_busy` failure naming the running run. */
  targetBusy<T = never>(runningId: string): Promise<DataResult<T>>
}

function createContext(deps: DataMigrationServiceDeps): DataServiceContext {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getDataGateway
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? Date.now
  const orgs = deps.orgs ?? (async () => (await getOrgRegistry().listOrgs()).orgs)
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)

  async function availableEnvironment(id: string, role: EnvironmentRole): Promise<DataResult<Environment>> {
    const env = typeof id === 'string' && id !== '' ? await storage().environments.get(id) : null
    if (!env || env.mode !== mode()) {
      return fail('environment_unavailable', `The ${role} environment is not saved in OpenDeploy.`, { rule: role })
    }
    if (env.removedAt !== null) {
      return fail('environment_unavailable', `The ${role} environment "${env.label}" was removed.`, { rule: role })
    }
    return ok(env)
  }

  async function availableEnvironments(sourceEnvId: string, targetEnvId: string): Promise<DataResult<EnvironmentPair>> {
    const source = await availableEnvironment(sourceEnvId, 'source')
    if (!source.ok) return source
    const target = await availableEnvironment(targetEnvId, 'target')
    if (!target.ok) return target
    if (source.value.id === target.value.id) {
      return fail('same_environment', 'The source and target environments must be different.')
    }
    return ok({ source: source.value, target: target.value })
  }

  async function findPlan(id: string): Promise<MigrationPlan | null> {
    if (typeof id !== 'string' || id === '') return null
    const plan = await storage().migrationPlans.get(id)
    return plan && plan.mode === mode() ? plan : null
  }

  async function activeRunOf(planId: string): Promise<{ id: string } | null> {
    const active = await storage().migrationRuns.listActive(mode())
    return active.find((run) => run.planId === planId && run.kind !== 'dry_run') ?? null
  }

  async function describeBoth(
    envs: EnvironmentPair,
    objects: readonly string[],
    options: DetailReadOptions = {},
  ): Promise<DataResult<ObjectDescribes>> {
    const gw = await gateway()
    const describes: ObjectDescribes = {}
    for (const object of objects) {
      let source: FieldInfo[]
      let target: FieldInfo[]
      try {
        source = await gw.describe(envs.source.username, object, options)
      } catch (error) {
        return withSide(gatewayFailure(error, object), 'source')
      }
      try {
        target = await gw.describe(envs.target.username, object, options)
      } catch (error) {
        return withSide(gatewayFailure(error, object), 'target')
      }
      describes[object] = { source, target }
    }
    return ok(describes)
  }

  async function runningUserId(target: Environment): Promise<string | null> {
    try {
      return await (await gateway()).userId(target.username, target.username)
    } catch {
      return null
    }
  }

  async function runnableEnvironments(sourceEnvId: string, targetEnvId: string): Promise<DataResult<RunnableEnvironments>> {
    const envs = await availableEnvironments(sourceEnvId, targetEnvId)
    if (!envs.ok) return envs
    let authorized: AuthorizedOrg[]
    try {
      authorized = await orgs()
    } catch (error) {
      return gatewayFailure(error)
    }
    const orgIds: Partial<Record<EnvironmentRole, string>> = {}
    for (const role of ['source', 'target'] as const) {
      const env = envs.value[role]
      const state = availability(env, authorized)
      if (!state.available) {
        const why =
          state.reason === 'removed'
            ? 'was removed'
            : state.reason === 'not_authorized'
              ? 'is not authorized in the Salesforce CLI'
              : 'is not connected'
        const fix = state.loginCommand ? ` Authorize it again with \`${state.loginCommand}\`.` : ''
        return fail('environment_unavailable', `The ${role} environment "${env.label}" ${why}.${fix}`, { rule: role })
      }
      const orgId = authorized.find((o) => o.username === env.username)?.orgId ?? null
      if (orgId === null || orgId === '') {
        return fail('environment_unavailable', `The Salesforce CLI did not report the org id of the ${role} environment "${env.label}".`, {
          rule: role,
        })
      }
      orgIds[role] = orgId
    }
    return ok({ ...envs.value, sourceOrgId: orgIds.source!, targetOrgId: orgIds.target! })
  }

  function confirmTarget(target: Environment, actor: Actor, typedLabel: string | undefined): DataResult<null> {
    if (target.orgType !== 'production') return ok(null)
    if (actor === 'agent') {
      return fail(
        'production_migration_ui_only',
        `The target environment "${target.label}" is a production org. Production data migrations must be started on the Data_Migration_Screen.`,
      )
    }
    if (typedLabel !== target.label) {
      return fail(
        'confirmation_mismatch',
        `The target environment "${target.label}" is a production org. Type its label exactly to confirm.`,
      )
    }
    return ok(null)
  }

  async function targetBusy<T = never>(runningId: string): Promise<DataResult<T>> {
    const running = await storage().migrationRuns.get(runningId)
    const what = running ? `${running.kind.replace('_', ' ')} ${running.id} of plan "${running.planSnapshot.name}"` : runningId
    return fail('target_busy', `Another migration run (${what}) is pending or running for the target environment. Wait for it to finish or cancel it.`)
  }

  async function targetFree(targetEnvId: string): Promise<DataResult<null>> {
    const active = await storage().migrationRuns.listActive(mode())
    const holder = active.find((run) => run.kind !== 'dry_run' && run.targetEnvId === targetEnvId)
    return holder ? targetBusy(holder.id) : ok(null)
  }

  return {
    storage,
    gateway,
    mode,
    now,
    availableEnvironment,
    availableEnvironments,
    findPlan,
    activeRunOf,
    describeBoth,
    runningUserId,
    dataDir,
    runnableEnvironments,
    confirmTarget,
    targetFree,
    targetBusy,
  }
}

/** Says which org an `unknown_object` came from. */
function withSide<T>(result: DataResult<T>, side: EnvironmentRole): DataResult<T> {
  if (result.ok || result.error.code !== 'unknown_object' || !result.error.object) return result
  return fail('unknown_object', `${result.error.object} was not found in the ${side} org.`, {
    object: result.error.object,
    rule: `missing_in_${side}`,
  })
}

// ---------------------------------------------------------------------------
// Plan operations (R1, R2, R3.4, R3.5, R4, R5.6)

/** Where the editor reads org metadata from: a saved plan, or two Environments. */
export type EnvironmentsInput = { planId: string } | { sourceEnvId: string; targetEnvId: string }

export type SavePlanInput = PlanInput & {
  /** Set to update this plan; leave out to create one. */
  id?: string
}

export type DescribeObjectInput = { sourceEnvId: string; targetEnvId: string; object: string }

/** One object's fields as the plan editor shows them (R2.3 to R2.6, R2.10, R4.2 to R4.4, R5.8). */
export type FieldSelectionView = {
  object: string
  /** Every field name in either describe with its status and the reason it cannot be selected. */
  fields: FieldSelectionEntry[]
  /** What a new Plan_Object starts with (R2.4). */
  preselected: string[]
  /** Fields the upsert Operation may use: External ID in the target and present in the source (R2.10, R2.11). */
  externalIdFields: string[]
  /** The default Lookup_Rule of each selectable lookup field, or null when it has none (R4.2 to R4.4). */
  defaultLookupRules: Record<string, LookupRule | null>
  /** Masking_Rules to suggest when the source is production and the target is not (R5.8). */
  suggestedMasks: Record<string, MaskingRule>
}

export type CheckFilterInput = { sourceEnvId: string; object: string; filter: SoqlFilter }

export type LoadOrderView = {
  /** Plan_Objects in Load_Order (R3.2). */
  order: string[]
  /** In_Plan_Lookups set by a second-pass update (R3.3, R3.5). */
  deferred: Edge[]
  /** Every In_Plan_Lookup. */
  inPlanLookups: Edge[]
  /** Selected lookups to objects outside the plan; each has a Lookup_Rule (R4.1). */
  externalLookups: ExternalLookup[]
}

export type PlanOperations = {
  listPlans(): Promise<PlanSummary[]>
  getPlan(id: string): Promise<MigrationPlan | null>
  savePlan(input: SavePlanInput): Promise<DataResult<MigrationPlan>>
  duplicatePlan(id: string, name: string): Promise<DataResult<MigrationPlan>>
  deletePlan(id: string): Promise<DataResult<null>>
  /** `options` controls how the stored Object_Lists are read; `options.detail` records them (R3.1). */
  offeredObjects(input: EnvironmentsInput, options?: DetailReadOptions): Promise<DataResult<SObjectSummary[]>>
  /** `options` controls how the stored Object_Describes are read; `options.detail` records them (R3.2). */
  describeObject(input: DescribeObjectInput, options?: DetailReadOptions): Promise<DataResult<FieldSelectionView>>
  checkFilter(input: CheckFilterInput): Promise<DataResult<{ count: number }>>
  loadOrder(planId: string): Promise<DataResult<LoadOrderView>>
}

function planNotFound<T = never>(id: string): DataResult<T> {
  return fail('not_found', `No migration plan with id ${id} exists.`)
}

function planLocked<T = never>(runId: string): DataResult<T> {
  return fail('plan_locked', `The plan cannot be changed or deleted while its run ${runId} is running.`, {
    rule: 'run_active',
  })
}

function referencesUser(field: FieldInfo): boolean {
  return field.type === 'reference' && field.referenceTo.includes('User')
}

function planOperations(ctx: DataServiceContext): PlanOperations {
  async function otherPlanNames(exceptId: string | null): Promise<string[]> {
    const plans = await ctx.storage().migrationPlans.list(ctx.mode())
    return plans.filter((p) => p.id !== exceptId).map((p) => p.name)
  }

  /**
   * Checks the Plan_Objects against both orgs and returns them with Lookup_Rules
   * completed: rules on In_Plan_Lookups dropped, defaults filled in (R4.1 to R4.4).
   */
  async function checkAgainstOrgs(
    plan: ValidatedPlan,
    envs: EnvironmentPair,
    existingNames: readonly string[],
  ): Promise<DataResult<PlanObject[]>> {
    if (plan.objects.length === 0) return ok(plan.objects)
    // Fresh stored describes are reused; stale ones are read from the orgs and awaited (org-metadata-cache R5.4).
    const describes = await ctx.describeBoth(
      envs,
      plan.objects.map((o) => o.object),
      SAVE_PLAN_READ,
    )
    if (!describes.ok) return describes

    // Fields, Operations, rule types, and blank masks against the describes (R2.11, R4.7, R5.1, R5.6).
    const checked = validatePlan(
      { ...plan, objects: plan.objects },
      { existingNames, describes: describes.value },
    )
    if (!checked.ok) return checked

    const { inPlan, external } = classifyLookups(plan.objects, describes.value)
    const inPlanFields = new Set(inPlan.map((e) => `${e.from}.${e.field}`))
    const order = planLoadOrder(
      plan.objects.map((o) => o.object),
      inPlan,
    )
    if (!order.ok) return { ok: false, error: planCycleError(order.cycle) }

    let userId: string | null | undefined
    const objects: PlanObject[] = []
    const userFixed = new Set<string>()
    for (const planObject of plan.objects) {
      const lookupRules: Record<string, LookupRule> = {}
      for (const [field, rule] of Object.entries(planObject.lookupRules)) {
        if (!inPlanFields.has(`${planObject.object}.${field}`)) lookupRules[field] = rule
      }
      const describe = describes.value[planObject.object]
      for (const lookup of external.filter((e) => e.object === planObject.object)) {
        if (Object.hasOwn(lookupRules, lookup.field)) continue
        const source = describe.source.find((f) => f.name === lookup.field)!
        const target = describe.target.find((f) => f.name === lookup.field) ?? null
        if (referencesUser(source) && userId === undefined) userId = await ctx.runningUserId(envs.target)
        const rule = defaultLookupRule(source, target, userId ?? null)
        if (!rule) {
          return fail(
            'invalid_lookup_rule',
            `${planObject.object}.${lookup.field} is required in the target org and references ` +
              `${lookup.referenceTo.join(', ')}, which is not in the plan. Choose how to fill it.`,
            { rule: 'required', object: planObject.object, field: lookup.field },
          )
        }
        if (rule.kind === 'fixed') userFixed.add(`${planObject.object}.${lookup.field}`)
        lookupRules[lookup.field] = rule
      }
      objects.push({ ...planObject, lookupRules })
    }

    // Fixed ids chosen by the Local_User must name a record of the referenced object (R4.7).
    for (const planObject of objects) {
      const describe = describes.value[planObject.object]
      for (const [field, rule] of Object.entries(planObject.lookupRules)) {
        if (rule.kind !== 'fixed' || userFixed.has(`${planObject.object}.${field}`)) continue
        const referenceTo = describe.source.find((f) => f.name === field)?.referenceTo ?? []
        const found = await findTargetRecord(envs.target, rule.targetId, referenceTo)
        if (!found.ok) return found
        const check = checkFixedId(rule.targetId, referenceTo, found.value)
        if (!check.ok) {
          return fail('invalid_lookup_rule', `${planObject.object}.${field}: ${check.error.message}`, {
            rule: check.error.rule,
            object: planObject.object,
            field,
          })
        }
      }
    }
    return ok(objects)
  }

  /** Looks for a record with the id in each referenced object of the target org with `SELECT COUNT()`. */
  async function findTargetRecord(
    target: Environment,
    targetId: string,
    referenceTo: readonly string[],
  ): Promise<DataResult<{ id: string; object: string } | null>> {
    const gw = await ctx.gateway()
    for (const object of referenceTo) {
      let fields: FieldInfo[]
      try {
        fields = await gw.describe(target.username, object, SAVE_PLAN_READ)
      } catch (error) {
        const failure = gatewayFailure(error, object)
        if (!failure.ok && failure.error.code === 'unknown_object') continue
        return failure
      }
      // The id passed SALESFORCE_ID_PATTERN (letters and digits only) in validatePlan.
      const query = buildCountQuery(object, { condition: `Id = '${targetId}'`, limit: null }, { name: object, fields })
      if (!query.ok) return query
      try {
        if ((await gw.count(target.username, query.value)) > 0) return ok({ id: targetId, object })
      } catch (error) {
        return gatewayFailure(error, object)
      }
    }
    return ok(null)
  }

  async function savePlan(input: SavePlanInput): Promise<DataResult<MigrationPlan>> {
    const id = typeof input?.id === 'string' && input.id !== '' ? input.id : null
    if (id !== null) {
      if (!(await ctx.findPlan(id))) return planNotFound(id)
      const active = await ctx.activeRunOf(id)
      if (active) return planLocked(active.id)
    }

    const existingNames = await otherPlanNames(id)
    // Name, Environments, and shape first: no org is read for a plan that fails them (R1.2 to R1.4).
    const validated = validatePlan(input, { existingNames })
    if (!validated.ok) return validated
    const plan = validated.value
    for (const planObject of plan.objects) {
      const filter = checkFilterParts(planObject.filter)
      if (!filter.ok) {
        return fail('invalid_filter', `${planObject.object}: ${filter.reason}`, { object: planObject.object })
      }
    }

    const envs = await ctx.availableEnvironments(plan.sourceEnvId, plan.targetEnvId)
    if (!envs.ok) return envs

    const objects = await checkAgainstOrgs(plan, envs.value, existingNames)
    if (!objects.ok) return objects

    const values = {
      name: plan.name,
      sourceEnvId: plan.sourceEnvId,
      targetEnvId: plan.targetEnvId,
      objects: objects.value,
      options: plan.options,
    }
    try {
      const plans = ctx.storage().migrationPlans
      const saved = id === null ? await plans.create({ mode: ctx.mode(), ...values }) : await plans.update(id, values)
      return ok(saved)
    } catch (error) {
      return storageFailure(error)
    }
  }

  async function environmentsOf(input: EnvironmentsInput): Promise<DataResult<EnvironmentPair>> {
    if ('planId' in input) {
      const plan = await ctx.findPlan(input.planId)
      if (!plan) return planNotFound(input.planId)
      return ctx.availableEnvironments(plan.sourceEnvId, plan.targetEnvId)
    }
    return ctx.availableEnvironments(input.sourceEnvId, input.targetEnvId)
  }

  return {
    async listPlans() {
      const storage = ctx.storage()
      const [plans, environments] = await Promise.all([
        storage.migrationPlans.list(ctx.mode()),
        storage.environments.list(),
      ])
      const labels = new Map(environments.map((env) => [env.id, env.label]))
      return Promise.all(
        plans.map(async (plan): Promise<PlanSummary> => {
          const runs = await storage.migrationRuns.listForPlan(plan.id, MIGRATION_LIST_MAX)
          const latest = runs.find((run) => run.kind !== 'dry_run') ?? null
          return {
            id: plan.id,
            name: plan.name,
            sourceEnvId: plan.sourceEnvId,
            sourceLabel: labels.get(plan.sourceEnvId) ?? null,
            targetEnvId: plan.targetEnvId,
            targetLabel: labels.get(plan.targetEnvId) ?? null,
            objectCount: plan.objects.length,
            latestRun: latest ? { id: latest.id, status: latest.status, finishedAt: latest.finishedAt } : null,
          }
        }),
      )
    },

    getPlan: (id) => ctx.findPlan(id),

    savePlan,

    async duplicatePlan(id, name) {
      const source = await ctx.findPlan(id)
      if (!source) return planNotFound(id)
      const copy = duplicatePlanContents(source, typeof name === 'string' ? name : '', await otherPlanNames(null), {
        id: source.id,
        now: new Date(ctx.now()).toISOString(),
      })
      if (!copy.ok) return copy
      try {
        const saved = await ctx.storage().migrationPlans.create({
          mode: copy.value.mode,
          name: copy.value.name,
          sourceEnvId: copy.value.sourceEnvId,
          targetEnvId: copy.value.targetEnvId,
          objects: copy.value.objects,
          options: copy.value.options,
        })
        return ok(saved)
      } catch (error) {
        return storageFailure(error)
      }
    },

    async deletePlan(id) {
      if (!(await ctx.findPlan(id))) return planNotFound(id)
      const active = await ctx.activeRunOf(id)
      if (active) return planLocked(active.id)
      await ctx.storage().migrationPlans.delete(id)
      return ok(null)
    },

    async offeredObjects(input, options = {}) {
      const envs = await environmentsOf(input)
      if (!envs.ok) return envs
      const gw = await ctx.gateway()
      try {
        const [source, target] = await Promise.all([
          gw.listObjects(envs.value.source.username, options),
          gw.listObjects(envs.value.target.username, options),
        ])
        return ok(offeredObjectList(source, target))
      } catch (error) {
        return gatewayFailure(error)
      }
    },

    async describeObject(input, options = {}) {
      const envs = await ctx.availableEnvironments(input.sourceEnvId, input.targetEnvId)
      if (!envs.ok) return envs
      const described = await ctx.describeBoth(envs.value, [input.object], options)
      if (!described.ok) return described
      const { source, target } = described.value[input.object]

      const fields = fieldSelection(source, target)
      const preselected = preselectedFields(fields)
      const sourceNames = new Set(source.map((f) => f.name))
      const externalIdFields = target.filter((f) => f.externalId && sourceNames.has(f.name)).map((f) => f.name)

      const lookups = fields.filter((e) => e.status === 'selectable' && e.source?.type === 'reference')
      const userId = lookups.some((e) => referencesUser(e.source!)) ? await ctx.runningUserId(envs.value.target) : null
      const defaultLookupRules: Record<string, LookupRule | null> = {}
      for (const entry of lookups) defaultLookupRules[entry.name] = defaultLookupRule(entry.source!, entry.target, userId)

      const suggested = suggestMasks({
        sourceIsProduction: envs.value.source.orgType === 'production',
        targetIsProduction: envs.value.target.orgType === 'production',
        objects: [{ object: input.object, fields: preselected, maskingRules: {} }],
        describes: { [input.object]: source },
      })

      return ok({
        object: input.object,
        fields,
        preselected,
        externalIdFields,
        defaultLookupRules,
        suggestedMasks: suggested[input.object] ?? {},
      })
    },

    async checkFilter(input) {
      const filter: SoqlFilter = {
        condition: input.filter?.condition ?? null,
        limit: input.filter?.limit ?? null,
      }
      const check = checkFilterParts(filter)
      if (!check.ok) return fail('invalid_filter', check.reason, { object: input.object })
      const source = await ctx.availableEnvironment(input.sourceEnvId, 'source')
      if (!source.ok) return source
      const gw = await ctx.gateway()
      let fields: FieldInfo[]
      try {
        fields = await gw.describe(source.value.username, input.object)
      } catch (error) {
        return withSide(gatewayFailure(error, input.object), 'source')
      }
      const query = buildCountQuery(input.object, filter, { name: input.object, fields })
      if (!query.ok) return query
      try {
        // Salesforce validates the condition here; its error is shown as is (R2.9).
        return ok({ count: await gw.count(source.value.username, query.value) })
      } catch (error) {
        return gatewayFailure(error, input.object)
      }
    },

    async loadOrder(planId) {
      const plan = await ctx.findPlan(planId)
      if (!plan) return planNotFound(planId)
      const envs = await ctx.availableEnvironments(plan.sourceEnvId, plan.targetEnvId)
      if (!envs.ok) return envs
      const describes = await ctx.describeBoth(
        envs.value,
        plan.objects.map((o) => o.object),
      )
      if (!describes.ok) return describes
      const { inPlan, external } = classifyLookups(plan.objects, describes.value)
      const order = planLoadOrder(
        plan.objects.map((o) => o.object),
        inPlan,
      )
      if (!order.ok) return { ok: false, error: planCycleError(order.cycle) }
      return ok({ order: order.order, deferred: order.deferred, inPlanLookups: inPlan, externalLookups: external })
    },
  }
}

// ---------------------------------------------------------------------------
// Service

/** One group per area. */
export type DataMigrationService = PlanOperations & RunOperations & ComparisonOperations

export function createDataMigrationService(deps: DataMigrationServiceDeps = {}): DataMigrationService {
  const ctx = createContext(deps)
  return {
    ...planOperations(ctx),
    ...runOperations(ctx),
    ...comparisonOperations(ctx),
  }
}

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one service. */
const SERVICE_KEY = Symbol.for('opendeploy.dataMigrationService')
type ServiceHolder = { [SERVICE_KEY]?: DataMigrationService }
const holder = globalThis as ServiceHolder

/** The process-wide service, using the process-wide gateway and storage. */
export function getDataMigrationService(): DataMigrationService {
  holder[SERVICE_KEY] ??= createDataMigrationService()
  return holder[SERVICE_KEY]
}

/** Test hook: forget the process-wide service. */
export function resetDataMigrationServiceForTests(): void {
  delete holder[SERVICE_KEY]
}
