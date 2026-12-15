// Data migration tools (bulk-data-migration R14): list_migration_plans,
// get_migration_plan, start_migration_dry_run, start_migration_run,
// get_migration_run, start_data_comparison, get_data_comparison.
//
// - Every tool calls the DataMigrationService, the same operations the
//   Data_Migration_Screen uses, with the `agent` actor (R14.1). The service
//   refuses an agent run into a Production_Environment as well.
// - Targets: a plan, run, or comparison id resolves to its source and target
//   Environments (`migration_plan`, `migration_run`, `data_comparison`). The
//   six read tools need `read-only` on both through the ordinary `read` row
//   (R14.2). `start_migration_run` is `data-nonprod-write`: `authorize` sends
//   it to `migrationToolGate`, which needs `read-only` on the source and
//   `non-production` on the target and refuses a production target with
//   `production_migration_ui_only`, never an Approval_Request (R14.3, R14.4).
// - `list_migration_plans` names no target; it leaves out every plan whose
//   source or target is below `read-only` (R14.2, R6.7).
// - `start_migration_run` requires an idempotencyKey, so a repeated call
//   replays the earlier Migration_Run through the pipeline's IdempotencyGate
//   instead of starting another (R14.5).
// - Every output goes through `lib/data-migration/agent-views.ts`: ids,
//   labels, object and field names, counts, statuses, and value-stripped
//   error messages, never record field values, SOQL_Filter conditions,
//   masking replacement values, Error_File paths, or comparison differences
//   (R14.6).
// - There are no tools to create, edit, or delete plans, retry, roll back, or
//   copy missing records (R14.7).
// - The pipeline writes one Agent_Activity_Log entry per call (R14.8).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import {
  agentComparisonView,
  agentPlanView,
  agentRunView,
  type AgentComparison,
  type AgentRun,
} from '@/lib/data-migration/agent-views'
import { createDataMigrationService, type DataMigrationService } from '@/lib/data-migration/service'
import type { ComparisonObjectInput } from '@/lib/data-migration/service-comparisons'
import type { RunView } from '@/lib/data-migration/service-runs'
import {
  FINAL_RUN_STATUSES,
  type DataMigrationError,
  type DataResult,
  type MatchKey,
  type SoqlFilter,
} from '@/lib/data-migration/types'
import { rank } from '../access/levels'
import type { ErrorSource, InputIssue } from '../errors'
import { buildSummary } from '../results'
import { type AnyToolDefinition, defineTool, IDEMPOTENCY_KEY_FIELD, type HandlerResult, type TargetRef, type ToolContext } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const START_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const

// --- Shared helpers ----------------------------------------------------------------

function migrationsOf(ctx: ToolContext): DataMigrationService {
  return ctx.services.dataMigration ?? createDataMigrationService({ storage: () => ctx.services.storage })
}

function serviceFailure<T>(error: DataMigrationError, extra: { kind?: string; targetLabel?: string } = {}): HandlerResult<T> {
  const failure: ErrorSource = { from: 'data_migration', error, ...extra }
  return { ok: false, failure }
}

function missing<T>(kind: string, id: string): HandlerResult<T> {
  return serviceFailure({ code: 'not_found', message: `No ${kind} with id ${id} exists.` }, { kind })
}

/** The label of a saved Environment, or null when it is gone. */
async function labelOf(ctx: ToolContext, envId: string): Promise<string | null> {
  return (await ctx.services.storage.environments.get(envId))?.label ?? null
}

function isFinalRun(status: AgentRun['status']): boolean {
  return FINAL_RUN_STATUSES.includes(status)
}

function isFinalComparison(status: AgentComparison['status']): boolean {
  return status !== 'pending' && status !== 'running'
}

const RUN_WAIT_NEXT = 'call `get_migration_run` with this runId until its status is succeeded, partially_succeeded, failed, or canceled'
const COMPARISON_WAIT_NEXT = 'call `get_data_comparison` with this comparisonId until its status is succeeded, failed, or canceled'

// --- Shared schemas ----------------------------------------------------------------

const PlanId = z.string().min(1).max(200).describe('The Migration_Plan id, from list_migration_plans')

const RUN_KINDS = ['dry_run', 'run', 'retry', 'copy_missing', 'rollback'] as const
const RUN_STATUSES = ['pending', 'running', 'succeeded', 'partially_succeeded', 'failed', 'canceled'] as const
const RUN_STAGES = ['prepare', 'export', 'transform-only', 'load', 'deferred', 'delete', 'finish'] as const
const STEP_KINDS = ['export', 'load', 'deferred_update', 'delete', 'compare'] as const
const STEP_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'skipped'] as const
const COMPARISON_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'canceled'] as const
const COMPARISON_STAGES = ['prepare', 'export-both', 'index', 'categorize', 'finish'] as const
const ACTORS = ['user', 'agent'] as const

const Count = z.number().int().min(0)

const StepCountsSchema = z.object({
  exported: Count.optional(),
  skipped: Count.optional(),
  processed: Count.optional(),
  succeeded: Count.optional(),
  failed: Count.optional(),
  unprocessed: Count.optional(),
  unmapped: Count.optional(),
  alreadyDeleted: Count.optional(),
  updated: Count.optional(),
  lookupBlanked: Count.optional(),
  lookupFailed: Count.optional(),
  wouldLoad: Count.optional(),
  wouldFail: Count.optional(),
  loadJobs: Count.optional(),
})

const DryRunReportSchema = z.object({
  objects: z.array(
    z.object({
      object: z.string(),
      exported: Count,
      skipped: Count,
      wouldLoad: Count,
      wouldFail: Count,
      loadJobs: Count,
      excludedFields: z.array(
        z.object({ field: z.string(), status: z.enum(['not_createable', 'incompatible', 'source_only', 'target_only']), reason: z.string() }),
      ),
      deferredFields: z.array(z.string()),
      lookupBlanked: Count,
      lookupFailed: Count,
    }),
  ),
  totalRows: Count,
  loadJobs: Count,
  problems: z.array(
    z.object({
      object: z.string().nullable(),
      field: z.string().nullable(),
      message: z.string(),
      rows: Count.nullable(),
      blocking: z.boolean(),
    }),
  ),
})

const RunTotalsSchema = z.object({
  exported: Count,
  skipped: Count,
  processed: Count,
  succeeded: Count,
  failed: Count,
  unprocessed: Count,
  unmapped: Count,
  /** Dry_Runs only: what a Migration_Run of the plan would do. */
  dryRun: DryRunReportSchema.optional(),
})

/** A Migration_Run as `agentRunView` returns it: counts and statuses, no record values. */
const RunSchema = z.object({
  id: z.string(),
  planId: z.string(),
  planName: z.string(),
  kind: z.enum(RUN_KINDS),
  parentRunId: z.string().nullable(),
  comparisonId: z.string().nullable(),
  sourceEnvId: z.string(),
  targetEnvId: z.string(),
  status: z.enum(RUN_STATUSES),
  stage: z.enum(RUN_STAGES),
  cancelRequested: z.boolean(),
  actor: z.enum(ACTORS),
  totals: RunTotalsSchema.nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  steps: z.array(
    z.object({
      seq: z.number().int(),
      object: z.string(),
      kind: z.enum(STEP_KINDS),
      status: z.enum(STEP_STATUSES),
      counts: StepCountsSchema,
      jobCount: Count,
      errorMessage: z.string().nullable(),
      /** True when an Error_File exists; its rows are read on the Data_Migration_Screen only. */
      hasErrorFile: z.boolean(),
    }),
  ),
})

const RunOutput = z.object({
  run: RunSchema,
  sourceLabel: z.string().nullable(),
  targetLabel: z.string().nullable(),
  /** True once the status is succeeded, partially_succeeded, failed, or canceled. */
  final: z.boolean(),
  nextAction: z.string().nullable(),
})

type RunOutputValue = z.infer<typeof RunOutput>

async function runOutput(ctx: ToolContext, view: Pick<RunView, 'run' | 'steps'>): Promise<RunOutputValue> {
  const run = agentRunView(view.run, view.steps)
  const final = isFinalRun(run.status)
  const [sourceLabel, targetLabel] = await Promise.all([labelOf(ctx, run.sourceEnvId), labelOf(ctx, run.targetEnvId)])
  return { run, sourceLabel, targetLabel, final, nextAction: final ? null : RUN_WAIT_NEXT }
}

/** The stored run with its steps, right after a start. */
async function startedRun(ctx: ToolContext, svc: DataMigrationService, started: DataResult<{ id: string }>): Promise<HandlerResult<RunOutputValue>> {
  if (!started.ok) return serviceFailure(started.error, { kind: 'migration plan' })
  const view = await svc.getRun(started.value.id)
  if (!view) return missing('migration run', started.value.id)
  return { ok: true, value: await runOutput(ctx, view) }
}

function describeRun(out: RunOutputValue): string {
  const run = out.run
  const what = run.kind === 'dry_run' ? 'Dry_Run' : 'Migration_Run'
  const route = `${out.sourceLabel ?? run.sourceEnvId} to ${out.targetLabel ?? run.targetEnvId}`
  const totals = run.totals ? `: ${run.totals.succeeded} succeeded, ${run.totals.failed} failed, ${run.totals.skipped} skipped` : ''
  const error = run.errorMessage ? ` (${run.errorMessage})` : ''
  return `${what} ${run.id} of plan "${run.planName}" (${route}) is ${run.status}${totals}${error}`
}

const MatchKeySchema = z.union([
  z.object({ kind: z.literal('id_map') }),
  z.object({ kind: z.literal('external_id'), field: z.string() }),
  z.object({ kind: z.literal('composite'), fields: z.array(z.string()) }),
])

const CategoryCounts = z.object({
  only_in_source: Count,
  only_in_target: Count,
  identical: Count,
  different: Count,
  duplicate_key: Count,
})

/** A Data_Comparison as `agentComparisonView` returns it: category counts only. */
const ComparisonSchema = z.object({
  id: z.string(),
  planId: z.string().nullable(),
  sourceEnvId: z.string(),
  targetEnvId: z.string(),
  sourceLabel: z.string().nullable(),
  targetLabel: z.string().nullable(),
  status: z.enum(COMPARISON_STATUSES),
  stage: z.enum(COMPARISON_STAGES),
  actor: z.enum(ACTORS),
  objects: z.array(z.object({ object: z.string(), comparedFields: z.array(z.string()), matchKey: MatchKeySchema })),
  /** Category counts by object; null until the comparison has finished. */
  counts: z.record(z.string(), CategoryCounts).nullable(),
  onlyInSourceTotal: Count,
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
})

const ComparisonOutput = z.object({
  comparison: ComparisonSchema,
  /** True once the status is succeeded, failed, or canceled. */
  final: z.boolean(),
  nextAction: z.string().nullable(),
})

type ComparisonOutputValue = z.infer<typeof ComparisonOutput>

function comparisonOutput(comparison: AgentComparison): ComparisonOutputValue {
  const final = isFinalComparison(comparison.status)
  return { comparison, final, nextAction: final ? null : COMPARISON_WAIT_NEXT }
}

function describeComparison(c: AgentComparison): string {
  const route = `${c.sourceLabel ?? c.sourceEnvId} to ${c.targetLabel ?? c.targetEnvId}`
  const objects = c.objects.map((o) => o.object).join(', ')
  const head = `Data_Comparison ${c.id} of ${objects} (${route}) is ${c.status}`
  if (c.counts === null) return c.errorMessage ? `${head} (${c.errorMessage})` : head
  const parts = Object.entries(c.counts).map(
    ([object, n]) =>
      `${object}: ${n.only_in_source} only in source, ${n.only_in_target} only in target, ${n.different} different, ${n.identical} identical, ${n.duplicate_key} duplicate key`,
  )
  return `${head}; ${parts.join('; ')}`
}

// --- list_migration_plans -------------------------------------------------------------

const PlanSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceEnvId: z.string(),
  sourceLabel: z.string().nullable(),
  targetEnvId: z.string(),
  targetLabel: z.string().nullable(),
  objectCount: Count,
  /** The latest run that is not a Dry_Run, or null. */
  latestRun: z.object({ id: z.string(), status: z.enum(RUN_STATUSES), finishedAt: z.string().nullable() }).nullable(),
})

export const listMigrationPlans = defineTool({
  name: 'list_migration_plans',
  title: 'List migration plans',
  description:
    'Lists the saved Migration_Plans: id, name, source and target Environment labels, object count, and the status ' +
    'of the latest Migration_Run. A plan is listed only when the agent has read-only or higher on both its source and ' +
    'target Environments. Plans are created and edited by the Local_User on the Data_Migration_Screen. Changes ' +
    'nothing. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: z.object({}),
  output: z.object({ plans: z.array(PlanSummarySchema), total: Count }),
  annotations: READ_LOCAL,
  targets: () => [],
  summarize: (out) => {
    if (out.total === 0) {
      return buildSummary({
        status: 'No Migration_Plans are available to the agent',
        nextAction: 'ask the Local_User to save a plan on the Data_Migration_Screen or raise the Agent_Access_Level of its Environments',
      })
    }
    return buildSummary({
      status: `${out.total} Migration_Plan${out.total === 1 ? '' : 's'}`,
      nextAction: 'call `get_migration_plan`, `start_migration_dry_run`, or `start_migration_run` with a plan id',
      detail: out.plans.map((p) => `${p.name} (${p.id}): ${p.sourceLabel ?? p.sourceEnvId} to ${p.targetLabel ?? p.targetEnvId}`).join('; '),
    })
  },
  handler: async (_input, ctx) => {
    const [plans, levelRows] = await Promise.all([migrationsOf(ctx).listPlans(), ctx.services.storage.accessLevels.list('environment')])
    const levels = new Map(levelRows.map((row) => [row.scopeId, row.level] as const))
    // A missing level counts as `off`, the same reading authorize uses (R6.7).
    const readable = (envId: string) => rank(levels.get(envId) ?? 'off') >= rank('read-only')
    const visible = plans
      .filter((p) => readable(p.sourceEnvId) && readable(p.targetEnvId))
      .map((p) => ({
        id: p.id,
        name: p.name,
        sourceEnvId: p.sourceEnvId,
        sourceLabel: p.sourceLabel,
        targetEnvId: p.targetEnvId,
        targetLabel: p.targetLabel,
        objectCount: p.objectCount,
        latestRun: p.latestRun ? { id: p.latestRun.id, status: p.latestRun.status, finishedAt: p.latestRun.finishedAt } : null,
      }))
    return { ok: true, value: { plans: visible, total: visible.length } }
  },
})

// --- get_migration_plan ---------------------------------------------------------------

const PlanSchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceEnvId: z.string(),
  targetEnvId: z.string(),
  skipMigrated: z.boolean(),
  objects: z.array(
    z.object({
      object: z.string(),
      fields: z.array(z.string()),
      operation: z.union([z.object({ kind: z.literal('insert') }), z.object({ kind: z.literal('upsert'), externalIdField: z.string() })]),
      /** True when the object has a SOQL_Filter condition; the condition is not returned. */
      filtered: z.boolean(),
      limit: z.number().int().nullable(),
      lookupRules: z.record(z.string(), z.object({ kind: z.enum(['match', 'fixed', 'blank']), matchField: z.string().optional() })),
      /** Masking_Rule kinds by field; a fixed replacement value is not returned. */
      maskingRules: z.record(z.string(), z.enum(['fixed', 'scramble', 'masked_email', 'blank'])),
    }),
  ),
})

export const getMigrationPlan = defineTool({
  name: 'get_migration_plan',
  title: 'Get migration plan',
  description:
    'Returns one Migration_Plan: its source and target Environment labels, and for each Plan_Object the fields, the ' +
    'insert or upsert operation, whether a SOQL_Filter applies, the row limit, and the Lookup_Rule and Masking_Rule ' +
    'kinds by field. Filter conditions and masking values are not returned. Needs read-only on the source and ' +
    'target Environments. Changes nothing. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: z.object({ planId: PlanId }),
  output: z.object({ plan: PlanSchema, sourceLabel: z.string().nullable(), targetLabel: z.string().nullable() }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'migration_plan', id: input.planId }],
  summarize: (out) =>
    buildSummary({
      status: `Migration_Plan "${out.plan.name}" (${out.plan.id}): ${out.sourceLabel ?? out.plan.sourceEnvId} to ${out.targetLabel ?? out.plan.targetEnvId}, ${out.plan.objects.length} object${out.plan.objects.length === 1 ? '' : 's'}`,
      nextAction: 'call `start_migration_dry_run` to check the plan, then `start_migration_run`',
      detail: out.plan.objects.map((o) => `${o.object} (${o.operation.kind}, ${o.fields.length} fields)`).join('; '),
    }),
  handler: async (input, ctx) => {
    const plan = await migrationsOf(ctx).getPlan(input.planId)
    if (!plan) return missing('migration plan', input.planId)
    const [sourceLabel, targetLabel] = await Promise.all([labelOf(ctx, plan.sourceEnvId), labelOf(ctx, plan.targetEnvId)])
    return { ok: true, value: { plan: agentPlanView(plan), sourceLabel, targetLabel } }
  },
})

// --- start_migration_dry_run ----------------------------------------------------------

export const startMigrationDryRun = defineTool({
  name: 'start_migration_dry_run',
  title: 'Start migration dry run',
  description:
    'Starts a Dry_Run of a Migration_Plan: exports and transforms the records in the source org and reports, per ' +
    'object, how many rows would be loaded or would fail, the Load_Jobs, the fields left out, and the problems ' +
    'found, without writing to the target org. Returns the run at once; call get_migration_run until it finishes. ' +
    'Needs read-only on the source and target Environments. Changes nothing in either org; the Dry_Run and its ' +
    'report are stored in the Local_Database. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: z.object({ planId: PlanId }),
  output: RunOutput,
  annotations: START_READ,
  targets: (input) => [{ scope: 'migration_plan', id: input.planId }],
  summarize: (out) => buildSummary({ status: `Started ${describeRun(out)}`, nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const svc = migrationsOf(ctx)
    return startedRun(ctx, svc, await svc.startDryRun(input.planId, 'agent'))
  },
})

// --- start_migration_run --------------------------------------------------------------

export const startMigrationRun = defineTool({
  name: 'start_migration_run',
  title: 'Start migration run',
  description:
    'Starts a Migration_Run of a Migration_Plan: exports the records from the source org and inserts or upserts ' +
    'them in the target org in Load_Order with Bulk API 2.0. Returns the run at once; call get_migration_run until ' +
    'it finishes to read the succeeded, failed, and skipped counts per object. idempotencyKey is required: a call ' +
    'with a key used before returns the earlier Migration_Run instead of starting another. Needs read-only on the ' +
    'source Environment and non-production on the target Environment. A run into a Production_Environment is ' +
    'refused with production_migration_ui_only and must be started by the Local_User on the Data_Migration_Screen. ' +
    'Changes the target org and the Local_Database. Cannot start an Approval_Request.',
  group: 'data',
  category: 'data-nonprod-write',
  needs: [],
  input: z.object({ planId: PlanId }),
  output: RunOutput,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // R14.5: without a key a retry could start a second run into the target org.
  crossCheck: (input) => {
    const key = (input as Record<string, unknown>)[IDEMPOTENCY_KEY_FIELD]
    const issues: InputIssue[] = []
    if (key === undefined) {
      issues.push({ path: [IDEMPOTENCY_KEY_FIELD], message: 'start_migration_run needs an idempotencyKey, so a retry returns the same Migration_Run' })
    }
    return issues
  },
  targets: (input) => [{ scope: 'migration_plan', id: input.planId, targetRole: 'change' }],
  summarize: (out) => buildSummary({ status: `Started ${describeRun(out)}`, nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const svc = migrationsOf(ctx)
    const started = await svc.startRun(input.planId, {}, 'agent')
    if (!started.ok && started.error.code === 'production_migration_ui_only') {
      const plan = await svc.getPlan(input.planId)
      const targetLabel = plan ? ((await labelOf(ctx, plan.targetEnvId)) ?? undefined) : undefined
      return serviceFailure(started.error, targetLabel ? { targetLabel } : {})
    }
    return startedRun(ctx, svc, started)
  },
})

// --- get_migration_run ----------------------------------------------------------------

const RunChildSchema = z.object({
  id: z.string(),
  kind: z.enum(RUN_KINDS),
  status: z.enum(RUN_STATUSES),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
})

export const getMigrationRun = defineTool({
  name: 'get_migration_run',
  title: 'Get migration run',
  description:
    'Returns one Migration_Run or Dry_Run by id: its status, stage, totals, and for each Run_Step the object, the ' +
    'status, the exported, succeeded, failed, unprocessed, and skipped counts, and the error message; for a Dry_Run ' +
    'also its report. Record field values and Error_File rows are not returned. Also lists the Retry_Runs, copy ' +
    'runs, and Rollbacks the Local_User started from it. Needs read-only on the source and target Environments. ' +
    'Changes nothing. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: z.object({ runId: z.string().min(1).max(200).describe('The run id, from start_migration_run or start_migration_dry_run') }),
  output: RunOutput.extend({ children: z.array(RunChildSchema) }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'migration_run', id: input.runId }],
  summarize: (out) => buildSummary({ status: describeRun(out), nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const view = await migrationsOf(ctx).getRun(input.runId)
    if (!view) return missing('migration run', input.runId)
    const children = view.children.map((c) => ({ id: c.id, kind: c.kind, status: c.status, startedAt: c.startedAt, finishedAt: c.finishedAt }))
    return { ok: true, value: { ...(await runOutput(ctx, view)), children } }
  },
})

// --- start_data_comparison ------------------------------------------------------------

const FilterInput = z
  .object({
    condition: z.string().min(1).max(4000).optional().describe('SOQL WHERE condition without the WHERE keyword'),
    maxRows: z.number().int().min(1).max(50_000_000).optional().describe('Row limit for the query'),
  })
  .describe('A SOQL_Filter')

const ObjectChoice = z.object({
  object: z.string().min(1).max(255).describe('Object API name, such as Account'),
  comparedFields: z.array(z.string().min(1).max(255)).min(1).max(500).optional().describe('Field API names to compare; default: the plan fields, or every compatible field'),
  matchKey: MatchKeySchema.optional().describe(
    'How records are paired: the ID_Map, an External_Id_Field, or a Composite_Key of one to three fields. Required when the object has no default',
  ),
  sourceFilter: FilterInput.optional().describe('Default: the Plan_Object filter, or none'),
  targetFilter: FilterInput.optional().describe('Default: the source filter is used in the target org too'),
})

type ObjectChoiceValue = z.infer<typeof ObjectChoice>

function toFilter(filter: z.infer<typeof FilterInput> | undefined): SoqlFilter | undefined {
  return filter ? { condition: filter.condition ?? null, limit: filter.maxRows ?? null } : undefined
}

function toChoice(choice: ObjectChoiceValue): ComparisonObjectInput {
  const out: ComparisonObjectInput = { object: choice.object }
  if (choice.comparedFields) out.comparedFields = [...choice.comparedFields]
  if (choice.matchKey) out.matchKey = choice.matchKey as MatchKey
  const sourceFilter = toFilter(choice.sourceFilter)
  if (sourceFilter) out.sourceFilter = sourceFilter
  const targetFilter = toFilter(choice.targetFilter)
  if (targetFilter) out.targetFilter = targetFilter
  return out
}

const EnvLabel = z.string().min(1).max(200)

const ComparisonInputSchema = z.object({
  planId: PlanId.optional().describe('Compare every Plan_Object of this Migration_Plan; leave out to compare one object'),
  objects: z.array(ObjectChoice).min(1).max(100).optional().describe('With planId: choices for some Plan_Objects'),
  source: EnvLabel.optional().describe('Without planId: the source Environment label, from list_environments'),
  target: EnvLabel.optional().describe('Without planId: the target Environment label, from list_environments'),
  object: ObjectChoice.optional().describe('Without planId: the one object to compare'),
})

/** The saved, not removed Environment of the current mode with this label (or id). */
async function environmentId(ctx: ToolContext, label: string): Promise<string | null> {
  const mode = getConfig().orgSource
  const envs = (await ctx.services.storage.environments.list()).filter((e) => e.mode === mode && e.removedAt === null)
  return (envs.find((e) => e.label === label) ?? envs.find((e) => e.id === label))?.id ?? null
}

export const startDataComparison = defineTool({
  name: 'start_data_comparison',
  title: 'Start data comparison',
  description:
    'Starts a Data_Comparison: exports the records of an object from the source and target orgs, pairs them by the ' +
    'Match_Key, and counts the records only in the source, only in the target, identical, different, and with a ' +
    'duplicate key. Give planId to compare every Plan_Object of a Migration_Plan, or source, target, and object to ' +
    'compare one object between two saved Environments. Returns the comparison at once; call get_data_comparison ' +
    'until it finishes. Needs read-only on the source and target Environments. Changes nothing in either org; the ' +
    'comparison is stored in the Local_Database. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: ComparisonInputSchema,
  output: ComparisonOutput,
  annotations: START_READ,
  crossCheck: (input) => {
    const issues: InputIssue[] = []
    if (input.planId !== undefined) {
      for (const field of ['source', 'target', 'object'] as const) {
        if (input[field] !== undefined) issues.push({ path: [field], message: `leave out ${field} when planId is given` })
      }
    } else {
      if (input.objects !== undefined) issues.push({ path: ['objects'], message: 'objects needs planId; use object to compare one object' })
      for (const field of ['source', 'target', 'object'] as const) {
        if (input[field] === undefined) issues.push({ path: [field], message: `give planId, or source, target, and object` })
      }
    }
    return issues
  },
  targets: (input) => {
    if (input.planId !== undefined) return [{ scope: 'migration_plan', id: input.planId }]
    const refs: TargetRef[] = []
    for (const label of [input.source, input.target]) {
      if (label !== undefined) refs.push({ scope: 'environment', label, role: 'read' })
    }
    return refs
  },
  summarize: (out) => buildSummary({ status: `Started ${describeComparison(out.comparison)}`, nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const svc = migrationsOf(ctx)
    let started
    if (input.planId !== undefined) {
      started = await svc.startComparison({ planId: input.planId, ...(input.objects ? { objects: input.objects.map(toChoice) } : {}) }, 'agent')
    } else {
      const [sourceEnvId, targetEnvId] = await Promise.all([environmentId(ctx, input.source!), environmentId(ctx, input.target!)])
      if (!sourceEnvId || !targetEnvId) {
        return serviceFailure({ code: 'environment_unavailable', message: 'The source or target Environment is not saved.' })
      }
      started = await svc.startComparison({ sourceEnvId, targetEnvId, object: toChoice(input.object!) }, 'agent')
    }
    if (!started.ok) return serviceFailure(started.error, { kind: 'migration plan' })
    const view = await svc.getComparison(started.value.id)
    if (!view) return missing('data comparison', started.value.id)
    return { ok: true, value: comparisonOutput(agentComparisonView(view)) }
  },
})

// --- get_data_comparison --------------------------------------------------------------

export const getDataComparison = defineTool({
  name: 'get_data_comparison',
  title: 'Get data comparison',
  description:
    "Returns one Data_Comparison by id: its status, the compared objects with their fields and Match_Key, and each " +
    "object's counts of records only in the source, only in the target, identical, different, and with a duplicate " +
    'key. The differing records and their values are shown to the Local_User on the Data_Migration_Screen only. ' +
    'Needs read-only on the source and target Environments. Changes nothing. Cannot start an Approval_Request.',
  group: 'data',
  category: 'read',
  needs: [],
  input: z.object({ comparisonId: z.string().min(1).max(200).describe('The Data_Comparison id, from start_data_comparison') }),
  output: ComparisonOutput,
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'data_comparison', id: input.comparisonId }],
  summarize: (out) => buildSummary({ status: describeComparison(out.comparison), nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const view = await migrationsOf(ctx).getComparison(input.comparisonId)
    if (!view) return missing('data comparison', input.comparisonId)
    return { ok: true, value: comparisonOutput(agentComparisonView(view)) }
  },
})

export const dataMigrationTools: AnyToolDefinition[] = [
  listMigrationPlans,
  getMigrationPlan,
  startMigrationDryRun,
  startMigrationRun,
  getMigrationRun,
  startDataComparison,
  getDataComparison,
]
