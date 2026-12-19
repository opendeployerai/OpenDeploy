// Scratch org tools (org-lifecycle-management R13): get_dev_hub,
// list_scratch_orgs, create_scratch_org, delete_scratch_org,
// push_to_scratch_org, start_apex_tests, get_org_operation.
//
// - Every tool calls the OrgLifecycleService, the same operations the
//   Orgs_Screen uses (R13.2), with an `agent` actor carrying the session id.
// - Targets: every tool names the Designated_Dev_Hub (`dev_hub`); delete,
//   push, and tests name the scratch org (`scratch_org`), and push and
//   creation name the Local_Projects they use. `authorize` sends these calls
//   to `scratchToolGate` (mcp/access/scratch-gate.ts): `devhub_not_saved`
//   (R13.3), `read-only` for the reads (R13.4), `non-production` for the
//   writes with no Approval_Request (R13.5, R13.7), and Managed_Scratch_Orgs
//   only (R13.6).
// - `create_scratch_org` requires an idempotencyKey, so a repeated call
//   replays the earlier Org_Operation through the pipeline's IdempotencyGate
//   instead of starting a second creation (R13.8).
// - The pipeline writes one Agent_Activity_Log entry per call (R13.10).
// - There are no login, Dev Hub designation, or sandbox tools (R13.9), and no
//   tool saves a scratch org as an Environment: only the Local_User does that.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import { isExpiringSoon, type ScratchOrgRow } from '@/lib/orgs/dev-hub'
import { getOrgLifecycleService, type Actor, type OrgLifecycleError, type OrgLifecycleService } from '@/lib/orgs/service'
import type { OrgOperation, OrgOperationKind } from '@/lib/storage/types'
import type { ErrorSource, InputIssue } from '../errors'
import { buildSummary, readTimeNote } from '../results'
import { type AnyToolDefinition, defineTool, IDEMPOTENCY_KEY_FIELD, type HandlerResult, type TargetRef, type ToolContext } from '../tool'
import { findProject } from './project-lookup'

const READ_ORG = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const
const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

/** The Org_Operation kinds an agent can read: everything but the sandbox kinds (R13.9). */
export const SCRATCH_OPERATION_KINDS = ['scratch_create', 'scratch_delete', 'push', 'pull', 'test_run'] as const
type ScratchOperationKind = (typeof SCRATCH_OPERATION_KINDS)[number]

function isScratchKind(kind: OrgOperationKind): kind is ScratchOperationKind {
  return (SCRATCH_OPERATION_KINDS as readonly string[]).includes(kind)
}

// --- Shared helpers ----------------------------------------------------------------

function orgsOf(ctx: ToolContext): OrgLifecycleService {
  return ctx.services.orgs ?? getOrgLifecycleService()
}

function agentActor(ctx: ToolContext): Actor {
  return { kind: 'agent', sessionId: ctx.session.id }
}

function serviceFailure<T>(error: OrgLifecycleError, projectLabel?: string): HandlerResult<T> {
  const failure: ErrorSource = { from: 'org_lifecycle', error, ...(projectLabel ? { projectLabel } : {}) }
  return { ok: false, failure }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Progress and result as an object, so the output schema stays a record. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  return isPlainObject(value) ? value : { value }
}

const WAIT_NEXT = 'call `get_org_operation` with this operationId until its status is succeeded, failed, or canceled'

// --- Shared schemas ----------------------------------------------------------------

const ScratchOrgRef = z
  .string()
  .min(1)
  .max(255)
  .describe('Username or alias of a Managed_Scratch_Org, from list_scratch_orgs (managed: true)')

const ProjectLabel = z.string().min(1).max(200).describe('The Local_Project label, from list_projects')

/** An Org_Operation of a scratch org kind, for agents. `params` stay out: they hold internal ids. */
const OrgOperationSchema = z.object({
  id: z.string(),
  kind: z.enum(SCRATCH_OPERATION_KINDS),
  status: z.enum(['pending', 'running', 'succeeded', 'failed', 'canceled']),
  /** Alias or username of the org the operation acts on. */
  target: z.string(),
  /** The Designated_Dev_Hub for creations and deletions. */
  devHub: z.string().nullable(),
  projectId: z.string().nullable(),
  startedBy: z.enum(['user', 'agent']),
  progress: z.record(z.string(), z.unknown()).nullable(),
  /** Test_Run counts and coverage, push components or conflicts, or the new org's username. */
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** True once the status is succeeded, failed, or canceled. */
  final: z.boolean(),
})

type OrgOperationView = z.infer<typeof OrgOperationSchema>

export function toOperationView(op: OrgOperation & { kind: ScratchOperationKind }): OrgOperationView {
  return {
    id: op.id,
    kind: op.kind,
    status: op.status,
    target: op.targetLabel,
    devHub: op.parentOrg,
    projectId: op.projectId,
    startedBy: op.actor,
    progress: asRecord(op.progress),
    result: asRecord(op.result),
    error: op.errorMessage,
    startedAt: op.startedAt,
    finishedAt: op.finishedAt,
    final: op.status !== 'pending' && op.status !== 'running',
  }
}

/** A freshly started operation as a view; every operation a tool starts has a scratch org kind. */
function startedView(op: OrgOperation): OrgOperationView {
  if (!isScratchKind(op.kind)) throw new Error(`a scratch org tool started a ${op.kind} operation`)
  return toOperationView({ ...op, kind: op.kind })
}

function describeOperation(op: OrgOperationView): string {
  const error = op.error ? `: ${op.error}` : ''
  return `Org_Operation ${op.id} (${op.kind} ${op.target}) is ${op.status}${error}`
}

const QuotaLimitSchema = z.object({ max: z.number(), remaining: z.number(), used: z.number() })

// --- get_dev_hub -------------------------------------------------------------------

export const getDevHub = defineTool({
  name: 'get_dev_hub',
  title: 'Get Dev Hub',
  description:
    'Returns the Designated_Dev_Hub (username, alias, and the label it is saved under), whether it is connected, ' +
    'and its Scratch_Org_Quota: used, remaining, and max for active and daily scratch orgs, and whether a creation ' +
    "is allowed now. Results can come from OpenDeployer's stored copy; pass refreshQuota true to read the org " +
    "again. Needs read-only on the Dev Hub's Environment. Changes nothing. Cannot start an Approval_Request.",
  group: 'org',
  category: 'read',
  needs: [],
  input: z.object({
    refreshQuota: z
      .boolean()
      .optional()
      .describe("Read the quota and the Dev Hub's entry in the list of authorized orgs again instead of using OpenDeployer's stored copies"),
  }),
  output: z.object({
    devHub: z.object({
      username: z.string(),
      alias: z.string().nullable(),
      /** The label of the Environment the Dev Hub is saved as. */
      label: z.string().nullable(),
      designatedAt: z.string(),
    }),
    available: z.boolean(),
    /** Why the Dev Hub cannot be used now, when `available` is false. */
    unavailableReason: z.string().nullable(),
    quota: z
      .object({
        active: QuotaLimitSchema,
        daily: QuotaLimitSchema,
        canCreate: z.boolean(),
        exhausted: z.array(z.enum(['active', 'daily'])),
        readAt: z.string(),
      })
      .nullable(),
    /** Set when the quota could not be read; the other fields still apply. */
    quotaError: z.string().nullable(),
    /** The quota's Read_Time (ISO 8601, R10.1); null when the quota was not read. */
    readAt: z.string().nullable(),
    /** True when the quota is older than its Freshness_Limit; a background refresh has started. */
    stale: z.boolean(),
  }),
  annotations: READ_ORG,
  targets: () => [{ scope: 'dev_hub' }],
  summarize: (out) => {
    const hub = out.devHub.alias ?? out.devHub.username
    const readNote = readTimeNote('Quota', out.readAt, out.stale, 'refreshQuota') ?? undefined
    if (!out.available) {
      return buildSummary({
        status: `Dev Hub ${hub} is not available: ${out.unavailableReason ?? 'unknown reason'}`,
        nextAction: 'ask the Local_User to reconnect the Dev Hub on the Orgs screen',
      })
    }
    if (!out.quota) return buildSummary({ status: `Dev Hub ${hub} is available; the quota could not be read: ${out.quotaError ?? 'unknown error'}` })
    const { active, daily } = out.quota
    return buildSummary({
      status: `Dev Hub ${hub}: ${active.remaining} of ${active.max} active and ${daily.remaining} of ${daily.max} daily scratch orgs left`,
      nextAction: out.quota.canCreate ? 'call `create_scratch_org` or `list_scratch_orgs`' : 'delete a managed scratch org with `delete_scratch_org`, or wait for the daily limit to reset',
      detail: readNote,
    })
  },
  handler: async (input, ctx) => {
    const orgs = orgsOf(ctx)
    // refreshQuota also reads the Org_List again, so `available` reflects the Dev Hub's current entry (R10.2).
    const view = await orgs.getDevHub(input.refreshQuota ? { refresh: true } : undefined)
    if (!view.designation) {
      return serviceFailure({ code: 'devhub_missing', message: 'No Dev Hub is designated.' })
    }
    const environments = await ctx.services.storage.environments.list()
    const label = environments.find((env) => env.id === view.designation!.environmentId)?.label ?? null
    const available = view.availability?.available === true
    const unavailableReason = view.availability && !view.availability.available ? view.availability.message : null

    const quotaSection = view.quota
    const quotaDetail = quotaSection && quotaSection.ok ? quotaSection.value.detail : undefined
    const quota =
      quotaSection && quotaSection.ok
        ? {
            active: quotaSection.value.active,
            daily: quotaSection.value.daily,
            canCreate: quotaSection.value.gate.allowed,
            exhausted: quotaSection.value.gate.allowed ? [] : [...quotaSection.value.gate.exhausted],
            readAt: quotaSection.value.readAt,
          }
        : null
    const quotaError = quotaSection && !quotaSection.ok ? quotaSection.error.message : null
    return {
      ok: true,
      value: {
        devHub: {
          username: view.designation.username,
          alias: view.designation.alias,
          label,
          designatedAt: view.designation.designatedAt,
        },
        available,
        unavailableReason,
        quota,
        quotaError,
        readAt: quotaDetail?.readAt ?? quota?.readAt ?? null,
        stale: quotaDetail?.stale ?? false,
      },
    }
  },
})

// --- list_scratch_orgs ---------------------------------------------------------------

const ScratchOrgSchema = z.object({
  username: z.string(),
  alias: z.string().nullable(),
  orgId: z.string().nullable(),
  edition: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdDate: z.string().nullable(),
  /** YYYY-MM-DD */
  expirationDate: z.string().nullable(),
  /** Expires within 24 hours. */
  expiringSoon: z.boolean(),
  /** `sf org list` reports it as expired or deleted. */
  expired: z.boolean(),
  /** Created by OpenDeployer: agents can delete, push to, and run tests in it. */
  managed: z.boolean(),
  /** Authorized in the Salesforce CLI on this machine. */
  authorized: z.boolean(),
  /** Has an ActiveScratchOrg record in the Dev Hub. */
  inDevHub: z.boolean(),
  /** Saved as an Environment by the Local_User. */
  saved: z.boolean(),
})

function toScratchOrgView(row: ScratchOrgRow, now: number): z.infer<typeof ScratchOrgSchema> {
  return {
    username: row.username,
    alias: row.alias,
    orgId: row.orgId,
    edition: row.edition,
    createdBy: row.createdBy,
    createdDate: row.createdDate,
    expirationDate: row.expirationDate,
    expiringSoon: !row.expired && isExpiringSoon(row.expirationDate, now),
    expired: row.expired,
    managed: row.managed,
    authorized: row.authorized,
    inDevHub: row.inDevHub,
    saved: row.environment,
  }
}

export const listScratchOrgs = defineTool({
  name: 'list_scratch_orgs',
  title: 'List scratch orgs',
  description:
    'Lists the scratch orgs of the Designated_Dev_Hub with alias, username, edition, creation and expiration dates, ' +
    'expiringSoon (expires within 24 hours), and managed true for the Managed_Scratch_Orgs OpenDeployer created. ' +
    "Agents can delete, push to, and run tests in managed scratch orgs only. Results can come from OpenDeployer's " +
    "stored copy; pass refresh true to read the org again. Needs read-only on the Dev Hub's Environment. Changes " +
    'nothing. Cannot start an Approval_Request.',
  group: 'org',
  category: 'read',
  needs: [],
  input: z.object({
    refresh: z
      .boolean()
      .optional()
      .describe("Read the scratch org list, the quota, and the list of authorized orgs again instead of using OpenDeployer's stored copies"),
  }),
  output: z.object({
    devHub: z.string(),
    scratchOrgs: z.array(ScratchOrgSchema),
    total: z.number().int(),
    managed: z.number().int(),
    /** The scratch org list's Read_Time (ISO 8601, R10.1); null when the service reported none. */
    readAt: z.string().nullable(),
    /** True when the list is older than its Freshness_Limit; a background refresh has started. */
    stale: z.boolean(),
  }),
  annotations: READ_ORG,
  targets: () => [{ scope: 'dev_hub' }],
  summarize: (out) =>
    buildSummary({
      status: `${out.total} scratch org${out.total === 1 ? '' : 's'} in Dev Hub ${out.devHub}, ${out.managed} managed by OpenDeployer`,
      nextAction: out.managed > 0 ? 'use a managed scratch org with `push_to_scratch_org` or `start_apex_tests`' : 'call `create_scratch_org`',
      detail: readTimeNote('Scratch org list', out.readAt, out.stale) ?? undefined,
    }),
  handler: async (input, ctx) => {
    const view = await orgsOf(ctx).getDevHub(input.refresh ? { refresh: true } : undefined)
    if (!view.designation) return serviceFailure({ code: 'devhub_missing', message: 'No Dev Hub is designated.' })
    if (view.availability && !view.availability.available) {
      return serviceFailure({ code: 'devhub_unavailable', message: view.availability.message, ...(view.reconnect ? { reconnect: view.reconnect } : {}) })
    }
    if (!view.scratchOrgs) return serviceFailure({ code: 'devhub_unavailable', message: 'The Dev Hub is not available.' })
    if (!view.scratchOrgs.ok) return serviceFailure(view.scratchOrgs.error)
    const now = ctx.now().getTime()
    const scratchOrgs = view.scratchOrgs.value.map((row) => toScratchOrgView(row, now))
    return {
      ok: true,
      value: {
        devHub: view.designation.alias ?? view.designation.username,
        scratchOrgs,
        total: scratchOrgs.length,
        managed: scratchOrgs.filter((org) => org.managed).length,
        readAt: view.scratchOrgsDetail?.readAt ?? null,
        stale: view.scratchOrgsDetail?.stale ?? false,
      },
    }
  },
})

// --- create_scratch_org --------------------------------------------------------------

const CreateInput = z.object({
  alias: z
    .string()
    .min(1)
    .max(80)
    .describe('Org_Alias for the new org: a letter or digit, then letters, digits, _, ., or -; not used by another org'),
  durationDays: z.number().int().min(1).max(30).optional().describe('Days until the org expires, 1 to 30; default 7'),
  definition: z
    .object({
      project: ProjectLabel,
      path: z.string().min(1).max(1024).describe("Path of a scratch org definition JSON file inside the project's root"),
    })
    .optional()
    .describe("A definition file inside a Local_Project; omitted means OpenDeployer's Default_Definition"),
  pushProject: ProjectLabel.optional().describe('Push this Local_Project to the new org when it is ready'),
})

export const createScratchOrg = defineTool({
  name: 'create_scratch_org',
  title: 'Create scratch org',
  description:
    'Starts creating a Scratch_Org in the Designated_Dev_Hub from the Default_Definition or a JSON definition file ' +
    'inside a Local_Project, with an alias and a duration of 1 to 30 days (default 7). Returns the scratch_create ' +
    'Org_Operation at once; call get_org_operation until it succeeds. With pushProject, that Local_Project is pushed ' +
    'to the new org when it is ready. idempotencyKey is required: a call with a key used before returns the earlier ' +
    'Org_Operation instead of starting a second creation. Uses one active and one daily scratch org of the quota. ' +
    "Needs non-production on the Dev Hub's Environment and on the Local_Projects named. Changes the Dev Hub org " +
    'and the Local_Database. Cannot start an Approval_Request.',
  group: 'org',
  category: 'scratch-org-write',
  needs: [],
  input: CreateInput,
  output: z.object({ operation: OrgOperationSchema, nextAction: z.string() }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // R13.8: without a key a retry could start a second creation.
  crossCheck: (input) => {
    const key = (input as Record<string, unknown>)[IDEMPOTENCY_KEY_FIELD]
    const issues: InputIssue[] = []
    if (key === undefined) {
      issues.push({
        path: [IDEMPOTENCY_KEY_FIELD],
        message: 'create_scratch_org needs an idempotencyKey, so a retry returns the same Org_Operation',
      })
    }
    return issues
  },
  targets: (input) => {
    const refs: TargetRef[] = [{ scope: 'dev_hub' }]
    const projects = new Set([input.definition?.project, input.pushProject].filter((p): p is string => typeof p === 'string'))
    for (const label of projects) refs.push({ scope: 'project', label })
    return refs
  },
  summarize: (out) =>
    buildSummary({ status: `Started creating scratch org ${out.operation.target}: ${describeOperation(out.operation)}`, nextAction: out.nextAction }),
  handler: async (input, ctx) => {
    let definitionProjectId: string | null = null
    if (input.definition) {
      const found = await findProject(ctx.services, input.definition.project)
      if (!found.ok) return { ok: false, failure: found.failure }
      definitionProjectId = found.project.id
    }
    let pushProjectId: string | null = null
    if (input.pushProject) {
      const found = await findProject(ctx.services, input.pushProject)
      if (!found.ok) return { ok: false, failure: found.failure }
      pushProjectId = found.project.id
    }
    const result = await orgsOf(ctx).createScratchOrg(
      {
        alias: input.alias,
        definition:
          input.definition && definitionProjectId
            ? { kind: 'project', projectId: definitionProjectId, path: input.definition.path }
            : { kind: 'default' },
        durationDays: input.durationDays ?? null,
        saveAsEnvironment: null,
        pushProjectId,
      },
      agentActor(ctx),
    )
    if (!result.ok) return serviceFailure(result.error)
    return { ok: true, value: { operation: startedView(result.value), nextAction: WAIT_NEXT } }
  },
})

// --- delete_scratch_org --------------------------------------------------------------

export const deleteScratchOrg = defineTool({
  name: 'delete_scratch_org',
  title: 'Delete scratch org',
  description:
    'Deletes one Managed_Scratch_Org: with `sf org delete scratch` when it is authorized here, otherwise through its ' +
    'ActiveScratchOrg record in the Designated_Dev_Hub. OpenDeployer also drops its own saved entry for the org and ' +
    'frees one active scratch org of the quota. Only scratch orgs OpenDeployer created can be deleted; others are ' +
    "refused with not_managed_scratch_org. Needs non-production on the Dev Hub's Environment and on the scratch " +
    "org's saved entry when it has one. Changes the scratch org, the Dev Hub org, and the Local_Database. Cannot " +
    'start an Approval_Request.',
  group: 'org',
  category: 'scratch-org-write',
  needs: [],
  input: z.object({ org: ScratchOrgRef }),
  output: z.object({
    org: z.string(),
    username: z.string(),
    /** `cli`: `sf org delete scratch`; `record`: the ActiveScratchOrg record in the Dev Hub. */
    method: z.enum(['cli', 'record']),
    operationId: z.string(),
    /** True when the Local_User had saved the org and that saved entry was dropped with it. */
    savedEntryRemoved: z.boolean(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  targets: (input) => [{ scope: 'scratch_org', org: input.org }],
  summarize: (out) =>
    buildSummary({
      status: `Deleted scratch org ${out.org} (${out.username}) by ${out.method === 'cli' ? 'sf org delete scratch' : 'its Dev Hub record'}`,
      detail: `Org_Operation ${out.operationId}.`,
    }),
  handler: async (input, ctx) => {
    const result = await orgsOf(ctx).deleteScratchOrgs([input.org], agentActor(ctx))
    if (!result.ok) return serviceFailure(result.error)
    const outcome = result.value[0]
    if (!outcome) return serviceFailure({ code: 'unknown_org', message: `${input.org} is not an authorized org.` })
    if (!outcome.ok) return serviceFailure(outcome.error)
    return {
      ok: true,
      value: {
        org: input.org,
        username: outcome.username,
        method: outcome.method,
        operationId: outcome.operationId,
        savedEntryRemoved: outcome.environmentId !== null,
      },
    }
  },
})

// --- push_to_scratch_org -------------------------------------------------------------

export const pushToScratchOrg = defineTool({
  name: 'push_to_scratch_org',
  title: 'Push to scratch org',
  description:
    'Starts a Scratch_Push: deploys the source of a Local_Project to a Managed_Scratch_Org with ' +
    "`sf project deploy start`, holding the project's Project_Lock while it runs. Returns the push Org_Operation at " +
    'once; call get_org_operation until it finishes. A push that stops on Source_Conflicts fails with the conflicts ' +
    'in its result; call again with ignoreConflicts true to overwrite them in the scratch org. Needs non-production ' +
    "on the Local_Project, the Dev Hub's Environment, and the scratch org's saved entry when it has one. Changes " +
    'the scratch org and the Local_Database. Cannot start an Approval_Request.',
  group: 'org',
  category: 'scratch-org-write',
  needs: ['projects'],
  input: z.object({
    project: ProjectLabel,
    org: ScratchOrgRef,
    ignoreConflicts: z.boolean().optional().describe('Overwrite Source_Conflicts in the scratch org; default false'),
  }),
  output: z.object({ operation: OrgOperationSchema, nextAction: z.string() }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  targets: (input) => [
    { scope: 'scratch_org', org: input.org },
    { scope: 'project', label: input.project },
  ],
  summarize: (out) => buildSummary({ status: `Started pushing to ${out.operation.target}: ${describeOperation(out.operation)}`, nextAction: out.nextAction }),
  handler: async (input, ctx) => {
    const found = await findProject(ctx.services, input.project)
    if (!found.ok) return { ok: false, failure: found.failure }
    const result = await orgsOf(ctx).push(
      { projectId: found.project.id, org: input.org, ignoreConflicts: input.ignoreConflicts === true },
      agentActor(ctx),
    )
    if (!result.ok) return serviceFailure(result.error, found.project.label)
    return { ok: true, value: { operation: startedView(result.value), nextAction: WAIT_NEXT } }
  },
})

// --- start_apex_tests ---------------------------------------------------------------

export const startApexTests = defineTool({
  name: 'start_apex_tests',
  title: 'Start Apex tests',
  description:
    'Starts an Apex Test_Run in a Managed_Scratch_Org: RunLocalTests when classNames is omitted, otherwise the ' +
    'named Apex test classes. Returns the test_run Org_Operation at once; call get_org_operation until it finishes ' +
    'to read the passed, failed, and skipped counts, the failures, and the code coverage. Needs non-production on ' +
    "the Dev Hub's Environment and on the scratch org's saved entry when it has one. Changes the scratch org, where " +
    'the tests run, and the Local_Database. Cannot start an Approval_Request.',
  group: 'org',
  category: 'scratch-org-write',
  needs: [],
  input: z.object({
    org: ScratchOrgRef,
    classNames: z
      .array(z.string().min(1).max(255))
      .min(1)
      .max(100)
      .optional()
      .describe('Apex test class names to run; omitted runs RunLocalTests'),
  }),
  output: z.object({ operation: OrgOperationSchema, nextAction: z.string() }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  targets: (input) => [{ scope: 'scratch_org', org: input.org }],
  summarize: (out) => buildSummary({ status: `Started Apex tests in ${out.operation.target}: ${describeOperation(out.operation)}`, nextAction: out.nextAction }),
  handler: async (input, ctx) => {
    const result = await orgsOf(ctx).startTests(
      input.classNames ? { org: input.org, classNames: input.classNames } : { org: input.org, level: 'RunLocalTests' },
      agentActor(ctx),
    )
    if (!result.ok) return serviceFailure(result.error)
    return { ok: true, value: { operation: startedView(result.value), nextAction: WAIT_NEXT } }
  },
})

// --- get_org_operation --------------------------------------------------------------

export const getOrgOperation = defineTool({
  name: 'get_org_operation',
  title: 'Get org operation',
  description:
    'Returns one scratch org Org_Operation (scratch_create, scratch_delete, push, pull, or test_run) by id: its ' +
    'status, progress, result (for a Test_Run the counts, failures, and coverage; for a push the deployed components ' +
    "or the conflicts), and error message. Needs read-only on the Dev Hub's Environment. Changes nothing. Cannot " +
    'start an Approval_Request.',
  group: 'org',
  category: 'read',
  needs: [],
  input: z.object({
    operationId: z.string().min(1).max(200).describe('The Org_Operation id, from the scratch org tool that started it'),
  }),
  output: z.object({ operation: OrgOperationSchema, nextAction: z.string().nullable() }),
  annotations: READ_LOCAL,
  targets: () => [{ scope: 'dev_hub' }],
  summarize: (out) => buildSummary({ status: describeOperation(out.operation), nextAction: out.nextAction ?? undefined }),
  handler: async (input, ctx) => {
    const op = await ctx.services.storage.orgOperations.get(input.operationId)
    if (!op || op.mode !== getConfig().orgSource || !isScratchKind(op.kind)) {
      const failure: ErrorSource = {
        from: 'org_lifecycle',
        error: { code: 'unknown_operation', operationId: input.operationId, message: 'Org operation not found.' },
      }
      return { ok: false, failure }
    }
    const operation = toOperationView({ ...op, kind: op.kind })
    return { ok: true, value: { operation, nextAction: operation.final ? null : WAIT_NEXT } }
  },
})

export const scratchOrgTools: AnyToolDefinition[] = [
  getDevHub,
  listScratchOrgs,
  createScratchOrg,
  deleteScratchOrg,
  pushToScratchOrg,
  startApexTests,
  getOrgOperation,
]
