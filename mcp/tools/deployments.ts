// Deployment tools: list_deployments ... cancel_deployment, compare_deployment, get_change_diff (R11, R12.7, R12.8).
//
// Every handler goes through the deployment service, so an agent deployment
// meets the same run checks as one from the screens (R9.4): the run gate, a
// successful Check_Only_Validation of the current selection and RunLocalTests
// for a Production_Environment target, and quick deploy when eligible.
// A production `deploy` never starts work: it requests an Approval_Request
// (R7, R11.9). Every result about a deployment or approval carries its screen
// address (R10.12), and who started a deployment comes from `agent_origins`
// (R11.11, R25.5).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import type { DeploymentStatus } from '@/lib/deployment-types'
import { selectTestLevel } from '@/lib/deployments/run-gate'
import type { ServiceFailure } from '@/lib/deployments/service'
import { deploymentApproval, deploymentDisplayStatus, toDeploymentResource } from '@/lib/deployments/view'
import { historySidesFor } from '@/lib/org-history/history-sides'
import { compareChanges, type ChangeComparison } from '@/lib/salesforce/compare'
import type { Deployment, Environment, Storage, TestLevel } from '@/lib/storage/types'
import { touchesProduction } from '../access/authorize'
import { addresses } from '../addresses'
import { tryElicitApproval } from '../approvals/elicitation'
import type { ApprovalRequest, RequestApprovalResult } from '../approvals/service'
import type { ErrorSource } from '../errors'
import type { AgentJobView } from '../jobs/service'
import { recordDeploymentOrigin, startedBy, startedByMap } from '../origins'
import { PageInput, TestLevelSchema } from '../schema'
import { buildSummary, cursorFailure, hashFilters, paginate } from '../results'
import { type AnyToolDefinition, defineTool, type HandlerResult, type TargetRef, type ToolContext } from '../tool'
import { latestComparison, saveComparison } from './comparison-store'
import { findProject, StartedBySchema } from './project-lookup'

// --- Annotations (catalog table) ------------------------------------------------

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

// --- Shared schemas ----------------------------------------------------------------

const DEPLOYMENT_STATUSES = ['draft', 'queued', 'running', 'succeeded', 'failed', 'canceled'] as const satisfies readonly DeploymentStatus[]
const DeploymentStatusSchema = z.enum(DEPLOYMENT_STATUSES)
const DisplayStatusSchema = z.enum(['draft', 'queued', 'awaiting_approval', 'running', 'succeeded', 'failed', 'canceled'])
const ApprovalStatusSchema = z.enum(['pending', 'approved', 'consumed', 'rejected', 'expired', 'invalidated', 'canceled', 'failed_to_start'])
const JobKindSchema = z.enum(['retrieve', 'compare', 'validation', 'deployment', 'promotion'])
const JobStatusSchema = z.enum(['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled'])
const SourceKindSchema = z.enum(['org', 'project', 'promotion'])

const DeploymentId = z.string().min(1).max(200).describe('The deployment id, from create_deployment or list_deployments')

const TruncatedSchema = z.object({ fields: z.array(z.string()), fullAt: z.string() }).optional()

const ApprovalSummarySchema = z.object({
  id: z.string(),
  status: ApprovalStatusSchema,
  expiresAt: z.string(),
  /** The label the Local_User types to approve. */
  targetLabel: z.string(),
  /** The approval screen in OpenDeployer. */
  address: z.string(),
})
type ApprovalSummary = z.infer<typeof ApprovalSummarySchema>

/** The fields every tool that starts an Agent_Job returns. */
const JobStartedShape = {
  jobId: z.string(),
  kind: JobKindSchema,
  status: JobStatusSchema,
  step: z.string().nullable(),
  nextAction: z.string(),
  address: z.string(),
}

const ComponentErrorSchema = z.object({
  component: z.string(),
  type: z.string(),
  fileName: z.string(),
  line: z.number().nullable(),
  column: z.number().nullable(),
  problem: z.string(),
  truncated: TruncatedSchema,
})

const TestFailureSchema = z.object({
  className: z.string(),
  methodName: z.string(),
  message: z.string(),
  stackTrace: z.string().nullable(),
  truncated: TruncatedSchema,
})

/** At most this many component errors or test failures per list; the counts give the totals. */
export const MAX_LISTED_PROBLEMS = 200

// --- Shared helpers ----------------------------------------------------------------

const currentMode = () => getConfig().orgSource

function deploymentAddress(id: string): string {
  return addresses().deployment(id)
}

function approvalSummary(request: Pick<ApprovalRequest, 'id' | 'status' | 'expiresAt' | 'binding'>): ApprovalSummary {
  return {
    id: request.id,
    status: request.status,
    expiresAt: request.expiresAt,
    targetLabel: request.binding.targetLabel,
    address: addresses().approval(request.id),
  }
}

function serviceFailure(failure: ServiceFailure, deployment?: Pick<Deployment, 'id' | 'sourceLabel' | 'targetLabel'>): ErrorSource {
  return {
    from: 'service',
    failure,
    ...(deployment ? { labels: { source: deployment.sourceLabel, target: deployment.targetLabel }, deploymentId: deployment.id } : {}),
  }
}

function deploymentNotFound(id: string): ErrorSource {
  return { from: 'service', failure: { ok: false, reason: 'not_found', message: 'Deployment not found.' }, deploymentId: id }
}

/** The deployment of the current mode; the pipeline has already checked it exists, so a miss is a removal in between. */
async function loadDeployment(ctx: ToolContext, id: string): Promise<Deployment | null> {
  const deployment = await ctx.services.storage.deployments.get(id)
  return deployment && deployment.mode === currentMode() ? deployment : null
}

/** True when the deployment's target is a Production_Environment, by its snapshot or the saved Environment. */
async function isProductionTarget(storage: Storage, deployment: Deployment): Promise<boolean> {
  if (deployment.targetOrgType === 'production') return true
  return (await storage.environments.get(deployment.targetEnvId))?.orgType === 'production'
}

/** The hash the run gate compares a validation against now (file content for project sources). */
async function currentHash(ctx: ToolContext, deployment: Deployment): Promise<string> {
  const result = await ctx.services.deployments.currentSelectionHash(deployment.id)
  return result.ok ? result.hash : deployment.selectionHash
}

function validationIsCurrent(deployment: Deployment, hash: string): boolean {
  const v = deployment.validation
  return v.status === 'succeeded' && v.jobId !== null && v.selectionHash === hash
}

function jobStarted(job: AgentJobView, fallbackNext: string) {
  return {
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    step: job.step,
    nextAction: job.nextAction ?? fallbackNext,
    address: job.address,
  }
}

const waitNext = (jobId: string) => `call wait_for_job with jobId "${jobId}"`

/** Lists capped at MAX_LISTED_PROBLEMS; the full lists are on the deployment screen. */
function capList<T>(items: readonly T[]): T[] {
  return items.slice(0, MAX_LISTED_PROBLEMS)
}

/** Ids of active Environments and of Local_Projects whose level is `off` or missing (R6.7). */
async function hiddenScopes(storage: Storage): Promise<{ envs: Set<string>; projects: Set<string>; active: Map<string, Environment> }> {
  const mode = currentMode()
  const [envs, projects, envLevels, projectLevels] = await Promise.all([
    storage.environments.list(),
    storage.projects.list({ mode }),
    storage.accessLevels.list('environment'),
    storage.accessLevels.list('project'),
  ])
  const envLevel = new Map(envLevels.map((row) => [row.scopeId, row.level] as const))
  const projectLevel = new Map(projectLevels.map((row) => [row.scopeId, row.level] as const))
  const active = new Map(envs.filter((env) => env.mode === mode && env.removedAt === null).map((env) => [env.id, env] as const))
  return {
    envs: new Set([...active.keys()].filter((id) => (envLevel.get(id) ?? 'off') === 'off')),
    projects: new Set(projects.map((p) => p.id).filter((id) => (projectLevel.get(id) ?? 'off') === 'off')),
    active,
  }
}

/** A deployment is hidden when an Environment or Local_Project it reads or changes is at `off`. Removed Environments are skipped, as authorize does. */
function isHidden(deployment: Deployment, hidden: { envs: Set<string>; projects: Set<string> }): boolean {
  if (hidden.envs.has(deployment.targetEnvId)) return true
  if (deployment.source.kind === 'org') return hidden.envs.has(deployment.sourceEnvId)
  return hidden.projects.has(deployment.source.projectId)
}

function activeStep(deployment: Deployment): string | null {
  const steps = toDeploymentResource(deployment).steps
  if (deployment.status === 'draft' || deployment.status === 'queued') return null
  const active = steps.find((s) => s.state === 'active' || s.state === 'failed' || s.state === 'canceled')
  return (active ?? steps[steps.length - 1])?.label ?? null
}

// --- list_deployments ------------------------------------------------------------

const DeploymentItem = z.object({
  deploymentId: z.string(),
  name: z.string(),
  status: DeploymentStatusSchema,
  /** `awaiting_approval` while queued with a pending Approval_Request. */
  displayStatus: DisplayStatusSchema,
  source: z.string(),
  sourceKind: SourceKindSchema,
  target: z.string(),
  targetOrgType: z.enum(['production', 'sandbox', 'scratch']),
  changeCount: z.number().int(),
  startedBy: StartedBySchema,
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  address: z.string(),
})

const TOOL_LIST_DEPLOYMENTS = 'list_deployments'

export const listDeployments = defineTool({
  name: TOOL_LIST_DEPLOYMENTS,
  title: 'List deployments',
  description:
    'Lists the deployments the agent can access, newest first, with status (awaiting_approval while a production ' +
    'deployment waits for the Local_User), source, target, change count, who started it, and its screen address. ' +
    'Optional filters: status and target Environment label. Paginated: pass nextCursor back as cursor with the same ' +
    'filters. Changes nothing. Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'read',
  needs: [],
  input: PageInput.extend({
    status: DisplayStatusSchema.optional().describe('Only deployments shown with this status'),
    target: z.string().min(1).max(200).optional().describe('Only deployments to this target Environment label'),
  }),
  output: z.object({
    items: z.array(DeploymentItem),
    nextCursor: z.string().nullable(),
    total: z.number().int().optional(),
    pageShortened: z.boolean().optional(),
  }),
  annotations: READ_LOCAL,
  targets: (input) => (input.target ? [{ scope: 'environment', label: input.target, role: 'read' }] : []),
  summarize: (out) => {
    const total = out.total ?? out.items.length
    if (total === 0) return buildSummary({ status: 'No deployments match', nextAction: 'call create_deployment to start one' })
    return buildSummary({
      status: `${total} deployment${total === 1 ? '' : 's'}; showing ${out.items.length}`,
      nextAction: out.nextCursor ? 'call list_deployments with the same filters and cursor set to nextCursor for more' : 'call get_deployment for details',
      detail: out.items
        .slice(0, 5)
        .map((d) => `${d.name} (${d.deploymentId}): ${d.displayStatus}, ${d.source} → ${d.target}`)
        .join('; '),
    })
  },
  handler: async (input, ctx) => {
    const { storage, approvals } = ctx.services
    const hidden = await hiddenScopes(storage)
    let targetId: string | null = null
    if (input.target) {
      const env = [...hidden.active.values()].find((e) => e.label === input.target) ?? hidden.active.get(input.target)
      targetId = env?.id ?? null
    }
    const [deployments, allApprovals] = await Promise.all([storage.deployments.list({ mode: currentMode() }), approvals.list()])
    const visible = deployments
      .filter((d) => !isHidden(d, hidden))
      .filter((d) => (input.target ? d.targetEnvId === targetId : true))
      .map((d) => ({ deployment: d, displayStatus: deploymentDisplayStatus(d.status, deploymentApproval(d.id, allApprovals)) }))
      .filter((entry) => (input.status ? entry.displayStatus === input.status : true))
    const key = (entry: (typeof visible)[number]) => `${entry.deployment.createdAt}|${entry.deployment.id}`
    visible.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0))

    const filterHash = hashFilters({ status: input.status ?? null, target: targetId })
    const paged = paginate(visible, key, { cursor: input.cursor, limit: input.limit }, { tool: TOOL_LIST_DEPLOYMENTS, filterHash })
    if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_LIST_DEPLOYMENTS) } }

    const origins = await startedByMap(storage, 'deployment', paged.page.items.map((e) => e.deployment.id))
    return {
      ok: true,
      value: {
        items: paged.page.items.map(({ deployment: d, displayStatus }) => ({
          deploymentId: d.id,
          name: d.name,
          status: d.status,
          displayStatus,
          source: d.sourceLabel,
          sourceKind: d.source.kind,
          target: d.targetLabel,
          targetOrgType: d.targetOrgType,
          changeCount: d.changes.length,
          startedBy: origins.get(d.id) ?? { kind: 'user' as const },
          createdAt: d.createdAt,
          finishedAt: d.finishedAt,
          address: deploymentAddress(d.id),
        })),
        nextCursor: paged.page.nextCursor,
        total: paged.page.total,
      },
    }
  },
})

// --- get_deployment --------------------------------------------------------------

const GetDeploymentOutput = z.object({
  deploymentId: z.string(),
  name: z.string(),
  status: DeploymentStatusSchema,
  displayStatus: DisplayStatusSchema,
  /** The active (or last) step of a started run; null before it starts. */
  step: z.string().nullable(),
  steps: z.array(z.object({ label: z.string(), state: z.enum(['pending', 'active', 'done', 'failed', 'canceled']) })),
  progress: z.object({
    components: z.tuple([z.number(), z.number()]).nullable(),
    tests: z.tuple([z.number(), z.number()]).nullable(),
  }),
  source: z.string(),
  sourceKind: SourceKindSchema,
  target: z.string(),
  targetOrgType: z.enum(['production', 'sandbox', 'scratch']),
  startedBy: StartedBySchema,
  validation: z.object({
    status: z.enum(['none', 'running', 'succeeded', 'failed']),
    testLevel: TestLevelSchema.nullable(),
    quickDeployEligible: z.boolean(),
    finishedAt: z.string().nullable(),
    /** True when the validation covers the current selection, the test the run gate uses. */
    current: z.boolean(),
    errorCount: z.number().int(),
    testFailureCount: z.number().int(),
    errors: z.array(ComponentErrorSchema),
    testFailures: z.array(TestFailureSchema),
  }),
  /** The run's component errors and test failures, at most 200 each. */
  errorCount: z.number().int(),
  testFailureCount: z.number().int(),
  errors: z.array(ComponentErrorSchema),
  testFailures: z.array(TestFailureSchema),
  failureMessage: z.string().nullable(),
  approval: ApprovalSummarySchema.nullable(),
  changeCount: z.number().int(),
  changes: z.array(z.string()),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  address: z.string(),
  truncated: TruncatedSchema,
})

export const getDeployment = defineTool({
  name: 'get_deployment',
  title: 'Get deployment',
  description:
    'Returns one deployment: status (awaiting_approval while a production deploy waits for the Local_User), current ' +
    'step, progress, the latest Check_Only_Validation with whether it covers the current selection, component errors, ' +
    'test failures, source, target, who started it, the Approval_Request, the selected Change ids, and its screen ' +
    'address. Changes nothing. Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'read',
  needs: [],
  input: z.object({ deploymentId: DeploymentId }),
  output: GetDeploymentOutput,
  annotations: READ_LOCAL,
  truncatable: [
    'errors[].problem',
    'testFailures[].message',
    'testFailures[].stackTrace',
    'validation.errors[].problem',
    'validation.testFailures[].message',
    'validation.testFailures[].stackTrace',
    'failureMessage',
  ],
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  summarize: (out) => {
    const v = out.validation
    const validation = v.status === 'none' ? 'not validated' : `validation ${v.status}${v.current ? '' : ' (not current)'}`
    return buildSummary({
      status: `Deployment "${out.name}" (${out.deploymentId}) is ${out.displayStatus}: ${out.source} → ${out.target}, ${out.changeCount} change${out.changeCount === 1 ? '' : 's'}, ${validation}`,
      nextAction: nextActionFor(out),
      detail: `Screen: ${out.address}`,
    })
  },
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const { storage, approvals } = ctx.services
    const [bound, origin, hash] = await Promise.all([
      approvals.list({ deploymentId: deployment.id }),
      startedBy(storage, 'deployment', deployment.id),
      currentHash(ctx, deployment),
    ])
    const view = toDeploymentResource(deployment, bound)
    const request = view.approval ? bound.find((a) => a.id === view.approval!.id) ?? null : null
    const v = deployment.validation
    return {
      ok: true,
      related: { deploymentId: deployment.id, ...(request ? { approvalId: request.id } : {}) },
      value: {
        deploymentId: deployment.id,
        name: deployment.name,
        status: deployment.status,
        displayStatus: view.displayStatus,
        step: activeStep(deployment),
        steps: view.steps,
        progress: { components: null, tests: null },
        source: deployment.sourceLabel,
        sourceKind: deployment.source.kind,
        target: deployment.targetLabel,
        targetOrgType: deployment.targetOrgType,
        startedBy: origin,
        validation: {
          status: v.status,
          testLevel: v.testLevel,
          quickDeployEligible: v.quickDeployEligible,
          finishedAt: v.finishedAt,
          current: v.selectionHash !== null && v.selectionHash === hash,
          errorCount: v.errors.length,
          testFailureCount: v.testFailures.length,
          errors: capList(v.errors),
          testFailures: capList(v.testFailures),
        },
        errorCount: deployment.errors.length,
        testFailureCount: deployment.testFailures.length,
        errors: capList(deployment.errors),
        testFailures: capList(deployment.testFailures),
        failureMessage: deployment.failureMessage,
        approval: request ? approvalSummary(request) : null,
        changeCount: deployment.changes.length,
        changes: deployment.changes.map((c) => c.id),
        createdAt: deployment.createdAt,
        startedAt: deployment.startedAt,
        finishedAt: deployment.finishedAt,
        address: deploymentAddress(deployment.id),
      },
    }
  },
})

function nextActionFor(out: z.infer<typeof GetDeploymentOutput>): string {
  switch (out.displayStatus) {
    case 'awaiting_approval':
      return `ask the user to approve in OpenDeployer at ${out.approval?.address ?? out.address}`
    case 'running':
      return 'call wait_for_job on the deployment job, or get_deployment again'
    case 'succeeded':
    case 'canceled':
      return 'nothing more to do for this deployment'
    case 'failed':
      return 'read errors and testFailures, fix them, then create a new deployment'
    default:
      if (out.changeCount === 0) return 'call list_changes, then select_changes'
      if (out.validation.status === 'running') return 'call wait_for_job on the validation job'
      if (!out.validation.current && out.targetOrgType === 'production') return 'call validate_deployment'
      return 'call deploy'
  }
}

// --- create_deployment -----------------------------------------------------------

export const createDeployment = defineTool({
  name: 'create_deployment',
  title: 'Create deployment',
  description:
    'Creates a draft deployment with a name, a target Environment label, and a source given as exactly one of an ' +
    'Environment label (source.environment) or a Local_Project label (source.project). Changes the Local_Database ' +
    'only; nothing reaches an org. Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'write-local',
  needs: [],
  input: z.object({
    name: z.string().min(1).max(80).describe('Deployment name, 1 to 80 characters'),
    target: z.string().min(1).max(200).describe('The target Environment label'),
    source: z
      .object({
        environment: z.string().min(1).max(200).optional().describe('The source Environment label'),
        project: z.string().min(1).max(200).optional().describe('The source Local_Project label'),
      })
      .describe('Exactly one of environment or project'),
  }),
  output: z.object({
    deploymentId: z.string(),
    name: z.string(),
    status: z.literal('draft'),
    source: z.string(),
    sourceKind: SourceKindSchema,
    target: z.string(),
    address: z.string(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  crossCheck: (input) =>
    (input.source.environment === undefined) === (input.source.project === undefined)
      ? [{ path: ['source'], message: 'give exactly one of environment or project' }]
      : [],
  targets: (input) => {
    const refs: TargetRef[] = [{ scope: 'environment', label: input.target }]
    if (input.source.environment) refs.push({ scope: 'environment', label: input.source.environment, role: 'read' })
    if (input.source.project) refs.push({ scope: 'project', label: input.source.project })
    return refs
  },
  summarize: (out) =>
    buildSummary({
      status: `Created draft deployment "${out.name}" (${out.deploymentId}): ${out.source} → ${out.target}`,
      nextAction: out.sourceKind === 'org' ? 'call list_changes on the source, then select_changes' : 'call list_local_changes, then select_changes',
      detail: `Screen: ${out.address}`,
    }),
  handler: async (input, ctx) => {
    // crossCheck guarantees exactly one of the two.
    const { environment, project } = input.source
    const { storage, deployments } = ctx.services
    const mode = currentMode()
    const envs = (await storage.environments.list()).filter((e) => e.mode === mode && e.removedAt === null)
    const byLabel = (label: string) => envs.find((e) => e.label === label) ?? envs.find((e) => e.id === label)
    const target = byLabel(input.target)
    if (!target) return { ok: false, failure: envNotFound(input.target) }

    let created: Awaited<ReturnType<typeof deployments.create>>
    if (project !== undefined) {
      // The catalog's `projects` need applies only to a project source (R17.5).
      if (!ctx.services.projects) return { ok: false, failure: { from: 'unavailable', area: 'projects' } }
      const found = await findProject(ctx.services, project)
      if (!found.ok) return { ok: false, failure: found.failure }
      created = await deployments.create({ name: input.name, targetEnvId: target.id, source: { kind: 'project', projectId: found.project.id } })
      if (!created.ok) return { ok: false, failure: serviceFailure(created, { id: '', sourceLabel: project, targetLabel: target.label }) }
    } else {
      const source = byLabel(environment!)
      if (!source) return { ok: false, failure: envNotFound(environment!) }
      created = await deployments.create({ name: input.name, targetEnvId: target.id, sourceEnvId: source.id })
      if (!created.ok) return { ok: false, failure: serviceFailure(created, { id: '', sourceLabel: source.label, targetLabel: target.label }) }
    }

    const deployment = created.deployment
    await recordDeploymentOrigin(ctx, deployment.id)
    return {
      ok: true,
      related: { deploymentId: deployment.id },
      value: {
        deploymentId: deployment.id,
        name: deployment.name,
        status: 'draft' as const,
        source: deployment.sourceLabel,
        sourceKind: deployment.source.kind,
        target: deployment.targetLabel,
        address: deploymentAddress(deployment.id),
      },
    }
  },
})

function envNotFound(label: string): ErrorSource {
  return { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label } }
}

// --- select_changes --------------------------------------------------------------

export const selectChanges = defineTool({
  name: 'select_changes',
  title: 'Select changes',
  description:
    "Replaces a draft deployment's selection with the given Change ids (Type:FullName, from list_changes or " +
    'list_local_changes). Deleted Changes and ids that do not exist in the source are refused and the selection ' +
    'is left as it was. A new selection clears the stored validation. Changes the Local_Database only (reads the ' +
    'source org listing). Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'write-local',
  needs: [],
  input: z.object({
    deploymentId: DeploymentId,
    changeIds: z.array(z.string().min(1).max(300)).max(1000).describe('The full new selection; it replaces the current one'),
  }),
  output: z.object({
    deploymentId: z.string(),
    status: DeploymentStatusSchema,
    changeCount: z.number().int(),
    changes: z.array(z.string()),
    address: z.string(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  summarize: (out) =>
    buildSummary({
      status: `Deployment ${out.deploymentId} now has ${out.changeCount} selected change${out.changeCount === 1 ? '' : 's'}`,
      nextAction: out.changeCount === 0 ? 'call select_changes with at least one change' : 'call validate_deployment',
    }),
  handler: async (input, ctx) => {
    const before = await loadDeployment(ctx, input.deploymentId)
    if (!before) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const saved = await ctx.services.deployments.saveSelection(input.deploymentId, input.changeIds)
    if (!saved.ok) return { ok: false, failure: serviceFailure(saved, before), related: { deploymentId: before.id } }
    const d = saved.deployment
    return {
      ok: true,
      related: { deploymentId: d.id },
      value: { deploymentId: d.id, status: d.status, changeCount: d.changes.length, changes: d.changes.map((c) => c.id), address: deploymentAddress(d.id) },
    }
  },
})

// --- validate_deployment ---------------------------------------------------------

export const validateDeployment = defineTool({
  name: 'validate_deployment',
  title: 'Validate deployment',
  description:
    "Starts a Check_Only_Validation of the deployment's selection in the target org and returns an Agent_Job id " +
    'to pass to wait_for_job. A Production_Environment target always uses RunLocalTests; otherwise the requested ' +
    'testLevel is used, default NoTestRun. Changes nothing in the org (check-only) and records the result in the ' +
    'Local_Database. Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'org-nonprod-write',
  needs: [],
  input: z.object({
    deploymentId: DeploymentId,
    testLevel: TestLevelSchema.optional().describe('Ignored for a production target, which always uses RunLocalTests'),
  }),
  output: z.object({ ...JobStartedShape, deploymentId: z.string(), testLevel: TestLevelSchema }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  // A check-only run against production needs full-with-approval but no Approval_Request (R6.10).
  categoryFor: (_input, facts) => (touchesProduction(facts) ? 'org-prod-validate' : 'org-nonprod-write'),
  summarize: (out) =>
    buildSummary({
      status: `Validation of deployment ${out.deploymentId} is ${out.status} with ${out.testLevel} (job ${out.jobId})`,
      nextAction: out.nextAction,
    }),
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const production = await isProductionTarget(ctx.services.storage, deployment)
    // The rule the run gate applies: RunLocalTests for production, else the request, default NoTestRun (R11.7, R9.4).
    const testLevel: TestLevel = selectTestLevel(production ? 'production' : deployment.targetOrgType, input.testLevel)

    const started = await ctx.services.jobs.start(
      { kind: 'validation', links: { deploymentId: deployment.id }, ctx },
      async (job) => {
        const result = await ctx.services.deployments.validate(deployment.id, { testLevel })
        if (!result.ok) return { ok: false, failure: serviceFailure(result, deployment) }
        await job.setLinks({ validationJobId: result.deployment.validation.jobId })
        return { ok: true }
      },
    )
    const related = { deploymentId: deployment.id, jobId: started.job.id }
    if (started.settledEarly && !started.outcome.ok) return { ok: false, failure: started.outcome.failure, related }
    return {
      ok: true,
      related,
      value: { ...jobStarted(started.job, waitNext(started.job.id)), deploymentId: deployment.id, testLevel },
    }
  },
})

// --- deploy ------------------------------------------------------------------------

const DeployOutput = z.object({
  ...JobStartedShape,
  deploymentId: z.string(),
  /** `quick` reuses the validation; null while waiting for approval or still starting. */
  plan: z.enum(['deploy', 'quick']).nullable(),
  /** Set for a production target: the Approval_Request the deployment waits for. */
  approval: ApprovalSummarySchema.nullable(),
})
type DeployOut = z.infer<typeof DeployOutput>

export const deploy = defineTool({
  name: 'deploy',
  title: 'Deploy',
  description:
    'Deploys a deployment. For a target that is not a Production_Environment: queues a draft, starts it through the ' +
    'run gate, and returns an Agent_Job id. For a Production_Environment target: needs a successful ' +
    'validate_deployment of the current selection, then creates an Approval_Request and returns awaiting_approval ' +
    'with the request id, the job id, and the approval address; nothing is deployed until the Local_User approves ' +
    'in OpenDeployer. Changes metadata in the target org. Can start an Approval_Request.',
  group: 'deployment',
  category: 'org-nonprod-write',
  needs: [],
  input: z.object({
    deploymentId: DeploymentId,
    testLevel: TestLevelSchema.optional().describe('Non-production only; production always uses RunLocalTests'),
  }),
  output: DeployOutput,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  // A production deploy is an Approval_Gated_Action (R6.10, R7.1).
  categoryFor: (_input, facts) => (touchesProduction(facts) ? 'org-prod-write' : 'org-nonprod-write'),
  summarize: (out) =>
    out.status === 'awaiting_approval' && out.approval
      ? buildSummary({
          status: `Deployment ${out.deploymentId} to ${out.approval.targetLabel} is awaiting_approval (approval ${out.approval.id}, job ${out.jobId})`,
          nextAction: `ask the user to approve in OpenDeployer at ${out.approval.address}, then call wait_for_job with jobId "${out.jobId}"`,
        })
      : buildSummary({
          status: `Deployment ${out.deploymentId} is ${out.status}${out.plan ? ` (${out.plan === 'quick' ? 'quick deploy' : 'full deploy'})` : ''}, job ${out.jobId}`,
          nextAction: out.nextAction,
        }),
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    if (await isProductionTarget(ctx.services.storage, deployment)) return deployProduction(deployment, ctx)
    return deployNonProduction(deployment, input.testLevel, ctx)
  },
})

/** R11.8: queue a draft, start through the run gate, return the job. */
async function deployNonProduction(deployment: Deployment, testLevel: TestLevel | undefined, ctx: ToolContext): Promise<HandlerResult<DeployOut>> {
  const { deployments, jobs } = ctx.services
  if (deployment.status === 'draft') {
    const queued = await deployments.queue(deployment.id)
    if (!queued.ok) return { ok: false, failure: serviceFailure(queued, deployment), related: { deploymentId: deployment.id } }
  }
  // Set by the run when the start settles inside the job's start window.
  const outcome: { plan: 'deploy' | 'quick' | null } = { plan: null }
  const started = await jobs.start({ kind: 'deployment', links: { deploymentId: deployment.id }, ctx }, async () => {
    const result = await deployments.start(deployment.id, testLevel ? { testLevel } : {})
    if (!result.ok) return { ok: false, failure: serviceFailure(result, deployment) }
    outcome.plan = result.plan
    return { ok: true }
  })
  const related = { deploymentId: deployment.id, jobId: started.job.id }
  if (started.settledEarly && !started.outcome.ok) return { ok: false, failure: started.outcome.failure, related }
  return {
    ok: true,
    related,
    value: { ...jobStarted(started.job, waitNext(started.job.id)), deploymentId: deployment.id, plan: outcome.plan, approval: null },
  }
}

/** R7.1 to R7.4, R7.6, R7.14, R8: an Approval_Request instead of a start. */
async function deployProduction(deployment: Deployment, ctx: ToolContext): Promise<HandlerResult<DeployOut>> {
  const { deployments, jobs, approvals, storage } = ctx.services
  const base = { deploymentId: deployment.id }
  if (deployment.status !== 'draft' && deployment.status !== 'queued') {
    return {
      ok: false,
      related: base,
      failure: serviceFailure(
        { ok: false, reason: 'wrong_status', status: deployment.status, message: `This deployment is ${deployment.status}, so it cannot be deployed.` },
        deployment,
      ),
    }
  }

  // R7.14: an action whose Approval_Request is still pending waits; the existing request is named (R7.6).
  const pending = (await approvals.list({ deploymentId: deployment.id, status: ['pending'] })).filter((a) => a.kind === 'deployment')
  if (pending.length > 0) {
    const request = pending[0]
    return {
      ok: false,
      related: { ...base, approvalId: request.id, ...(request.agentJobId ? { jobId: request.agentJobId } : {}) },
      failure: {
        from: 'approval',
        result: {
          reason: 'pending',
          approvalId: request.id,
          action: `the deployment "${deployment.name}"`,
          target: request.binding.targetLabel,
          approvalAddress: addresses().approval(request.id),
        },
      },
    }
  }

  // R7.1, R7.2: checked before queueing, so a refused call leaves a draft that can still change its selection.
  if (!validationIsCurrent(deployment, await currentHash(ctx, deployment))) {
    return { ok: false, related: base, failure: { from: 'approval', result: { reason: 'validation_required' } } }
  }
  if (deployment.status === 'draft') {
    // The approval service binds a queued deployment (R7.10, R7.11).
    const queued = await deployments.queue(deployment.id)
    if (!queued.ok) return { ok: false, failure: serviceFailure(queued, deployment), related: base }
  }

  // Set by the run once the request exists.
  const created: { request: ApprovalRequest | null } = { request: null }
  const started = await jobs.start({ kind: 'deployment', links: { deploymentId: deployment.id }, ctx }, async (job) => {
    const result = await approvals.request({ kind: 'deployment', deploymentId: deployment.id, client: ctx.session.client, agentJobId: job.id })
    if (!result.ok) return { ok: false, failure: requestFailure(result, deployment) }
    created.request = result.request
    await job.setLinks({ approvalId: result.request.id })
    return { ok: true }
  })
  const jobId = started.job.id
  if (started.settledEarly && !started.outcome.ok) return { ok: false, failure: started.outcome.failure, related: { ...base, jobId } }

  let current = created.request
  if (current) {
    // R8.2 to R8.5: offered only when switched on and the client declared form-mode elicitation.
    const settings = await storage.agentSettings.get()
    const latest = (await storage.deployments.get(deployment.id)) ?? deployment
    await tryElicitApproval({
      elicit: ctx.elicit,
      capabilities: ctx.session.capabilities,
      client: ctx.session.client,
      request: current,
      deployment: latest,
      settings: { elicitationApproval: settings.elicitationApproval },
      approvals,
      signal: ctx.signal,
    })
    current = (await approvals.get(current.id)) ?? current
  }

  const job = (await jobs.view(jobId)) ?? started.job
  const approval = current ? approvalSummary(current) : null
  const awaiting = job.status === 'awaiting_approval' && approval !== null
  return {
    ok: true,
    related: { ...base, jobId, ...(current ? { approvalId: current.id } : {}) },
    value: {
      ...jobStarted(job, waitNext(jobId)),
      ...(awaiting ? { address: approval.address, nextAction: `ask the user to approve in OpenDeployer at ${approval.address}` } : {}),
      deploymentId: deployment.id,
      plan: null,
      approval,
    },
  }
}

function requestFailure(result: Exclude<RequestApprovalResult, { ok: true }>, deployment: Deployment): ErrorSource {
  switch (result.reason) {
    case 'validation_required':
      return { from: 'approval', result: { reason: 'validation_required' } }
    case 'not_found':
      return deploymentNotFound(deployment.id)
    case 'wrong_status':
      return { from: 'approval', result: { reason: 'wrong_status' } }
    case 'target_not_production':
      return { from: 'approval', result: { reason: 'target_not_production' } }
    case 'project_unavailable':
      return serviceFailure(
        { ok: false, reason: 'project_unavailable', cause: 'missing_root', message: `The source project ${deployment.sourceLabel} is not available.` },
        deployment,
      )
    case 'branch_unavailable':
      return { from: 'thrown', error: new Error('The promotion branch head could not be read.') }
  }
}

// --- cancel_deployment -------------------------------------------------------------

export const cancelDeployment = defineTool({
  name: 'cancel_deployment',
  title: 'Cancel deployment',
  description:
    'Requests cancellation of a running deployment through the Deploy_Runner. The status stays running until the ' +
    'org reports the cancel; call wait_for_job or get_deployment to see it. Allowed at the non-production level ' +
    'for any target, including a Production_Environment, because canceling only reduces risk. Changes the org job ' +
    'and the Local_Database. Cannot start an Approval_Request.',
  group: 'deployment',
  // R6.13: never raised by categoryFor; a production cancel keeps the non-production row.
  category: 'org-nonprod-write',
  needs: [],
  input: z.object({ deploymentId: DeploymentId }),
  output: z.object({
    deploymentId: z.string(),
    status: DeploymentStatusSchema,
    /** False when the deployment had already finished canceling, so nothing was sent. */
    requested: z.boolean(),
    nextAction: z.string(),
    address: z.string(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  summarize: (out) =>
    buildSummary({
      status: out.requested ? `Cancellation requested for deployment ${out.deploymentId}` : `Deployment ${out.deploymentId} is already ${out.status}`,
      nextAction: out.nextAction,
    }),
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const related = { deploymentId: deployment.id }
    if (deployment.status === 'canceled') {
      return {
        ok: true,
        related,
        value: { deploymentId: deployment.id, status: deployment.status, requested: false, nextAction: 'nothing more to do', address: deploymentAddress(deployment.id) },
      }
    }
    const result = await ctx.services.deployments.cancel(deployment.id)
    if (!result.ok) return { ok: false, failure: serviceFailure(result, deployment), related }
    return {
      ok: true,
      related,
      value: {
        deploymentId: deployment.id,
        status: result.deployment.status,
        requested: true,
        nextAction: 'call get_deployment or wait_for_job to see the deployment canceled',
        address: deploymentAddress(deployment.id),
      },
    }
  },
})

// --- compare_deployment ------------------------------------------------------------

const ClassificationSchema = z.enum(['new', 'modified', 'unchanged', 'could-not-compare'])
const FileStatusSchema = z.enum(['added', 'modified', 'unchanged', 'removed'])

const ComparedChangeSchema = z.object({
  changeId: z.string(),
  type: z.string(),
  fullName: z.string(),
  status: ClassificationSchema,
  /** Why the Change could not be compared; null otherwise. */
  message: z.string().nullable(),
  files: z.array(z.object({ path: z.string(), status: FileStatusSchema })),
  truncated: TruncatedSchema,
})
type ComparedChange = z.infer<typeof ComparedChangeSchema>

function toComparedChange(c: ChangeComparison): ComparedChange {
  return {
    changeId: c.changeId,
    type: c.type,
    fullName: c.fullName,
    status: c.status,
    message: c.status === 'could-not-compare' ? c.message : null,
    files: c.files.map((f) => ({ path: f.path, status: f.status })),
  }
}

export const compareDeployment = defineTool({
  name: 'compare_deployment',
  title: 'Compare deployment',
  description:
    "Starts a comparison of the deployment's selected Changes between the source (org or project files) and the " +
    'target org and returns an Agent_Job id. When the job finishes, each Change is classified new, modified, ' +
    'unchanged, or could-not-compare; call get_change_diff for the classification and the line differences. ' +
    'Changes nothing in either org (retrieves into a temporary folder). Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'write-local',
  needs: [],
  input: z.object({
    deploymentId: DeploymentId,
    live: z
      .boolean()
      .optional()
      .describe('Retrieve every Change from both orgs and ignore tracked org history ("Compare live"). Default false.'),
  }),
  output: z.object({
    ...JobStartedShape,
    deploymentId: z.string(),
    changeCount: z.number().int(),
    /** Set when the comparison finished before this call returned. */
    changes: z.array(ComparedChangeSchema).nullable(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  truncatable: ['changes[].message'],
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  summarize: (out) => {
    if (!out.changes) return buildSummary({ status: `Comparison of deployment ${out.deploymentId} is ${out.status} (job ${out.jobId})`, nextAction: out.nextAction })
    const counts = new Map<string, number>()
    for (const c of out.changes) counts.set(c.status, (counts.get(c.status) ?? 0) + 1)
    return buildSummary({
      status: `Compared ${out.changes.length} change${out.changes.length === 1 ? '' : 's'} of deployment ${out.deploymentId}: ${[...counts].map(([s, n]) => `${n} ${s}`).join(', ')}`,
      nextAction: `call get_change_diff with deploymentId "${out.deploymentId}" and a changeId for the line differences`,
    })
  },
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const base = { deploymentId: deployment.id }
    if (deployment.changes.length === 0) {
      return { ok: false, related: base, failure: serviceFailure({ ok: false, reason: 'no_changes', message: 'Select at least one change before comparing.' }, deployment) }
    }
    const source = await ctx.services.deployments.compareSource(deployment.id)
    if (!source.ok) return { ok: false, related: base, failure: serviceFailure(source, deployment) }

    // Set by the run when the comparison finishes inside the job's start window.
    const done: { compared: ComparedChange[] | null } = { compared: null }
    const started = await ctx.services.jobs.start({ kind: 'compare', links: { deploymentId: deployment.id }, ctx }, async (job) => {
      await job.progress({ step: 'Retrieving and comparing', done: 0, total: deployment.changes.length })
      // Tracked history under the same rules as the review screen (R14.1). Fakes without a tracker compare live.
      const historySides = await historySidesFor({
        sourceEnvId: source.provider ? null : deployment.sourceEnvId,
        targetEnvId: deployment.targetEnvId,
        live: input.live === true || !ctx.services.orgTracker,
        tracker: ctx.services.orgTracker,
      })
      const comparisons = await compareChanges(
        { sourceOrg: deployment.sourceUsername, targetOrg: deployment.targetUsername, changeIds: deployment.changes.map((c) => c.id) },
        { ...(source.provider ? { source: source.provider } : {}), historySides },
      )
      if (job.signal.aborted) return { ok: true }
      const comparedAt = ctx.now().toISOString()
      saveComparison({ deploymentId: deployment.id, jobId: job.id, comparedAt, selectionHash: deployment.selectionHash, comparisons })
      done.compared = comparisons.map(toComparedChange)
      return {
        ok: true,
        result: { deploymentId: deployment.id, comparedAt, changes: comparisons.map((c) => ({ changeId: c.changeId, status: c.status })) },
      }
    })
    const related = { ...base, jobId: started.job.id }
    if (started.settledEarly && !started.outcome.ok) return { ok: false, failure: started.outcome.failure, related }
    const finished = started.settledEarly && started.job.status === 'succeeded'
    return {
      ok: true,
      related,
      value: {
        ...jobStarted(
          started.job,
          finished ? `call get_change_diff with deploymentId "${deployment.id}"` : waitNext(started.job.id),
        ),
        deploymentId: deployment.id,
        changeCount: deployment.changes.length,
        changes: finished ? done.compared : null,
      },
    }
  },
})

// --- get_change_diff ---------------------------------------------------------------

const TOOL_GET_CHANGE_DIFF = 'get_change_diff'
/** Line keys are zero-padded indexes, so they sort in line order. */
const lineKey = (index: number) => String(index).padStart(9, '0')

export const getChangeDiff = defineTool({
  name: TOOL_GET_CHANGE_DIFF,
  title: 'Get change diff',
  description:
    "Reads the latest finished comparison of a deployment (from compare_deployment): each Change's classification " +
    '(new, modified, unchanged, could-not-compare) and files, and with changeId and file the line differences of ' +
    'that file, in pages (pass nextCursor back as cursor). A file is optional when the Change has one file. Changes ' +
    'nothing. Cannot start an Approval_Request.',
  group: 'deployment',
  category: 'read',
  needs: [],
  input: z.object({
    deploymentId: DeploymentId,
    changeId: z.string().min(1).max(300).optional().describe('A compared Change id; omit to list every Change'),
    file: z.string().min(1).max(1000).optional().describe("A file path from the Change's files"),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(200).default(200).describe('Diff lines per page'),
  }),
  output: z.object({
    deploymentId: z.string(),
    jobId: z.string(),
    comparedAt: z.string(),
    /** False when the selection changed after the comparison; call compare_deployment again. */
    current: z.boolean(),
    changes: z.array(ComparedChangeSchema),
    diff: z
      .object({
        changeId: z.string(),
        file: z.string(),
        status: FileStatusSchema,
        lines: z.array(z.object({ kind: z.enum(['same', 'added', 'removed']), text: z.string(), truncated: TruncatedSchema })),
        nextCursor: z.string().nullable(),
        total: z.number().int().optional(),
      })
      .nullable(),
    address: z.string(),
  }),
  annotations: READ_LOCAL,
  truncatable: ['changes[].message', 'diff.lines[].text'],
  // "file is required with cursor" depends on the Change's file count, so the handler checks it.
  crossCheck: (input) =>
    input.changeId === undefined && (input.file !== undefined || input.cursor !== undefined)
      ? [{ path: ['changeId'], message: 'is required with file or cursor' }]
      : [],
  targets: (input) => [{ scope: 'deployment', id: input.deploymentId }],
  summarize: (out) => {
    if (out.diff) {
      const added = out.diff.lines.filter((l) => l.kind === 'added').length
      const removed = out.diff.lines.filter((l) => l.kind === 'removed').length
      return buildSummary({
        status: `${out.diff.file} (${out.diff.status}): ${out.diff.lines.length} of ${out.diff.total ?? out.diff.lines.length} lines, +${added} -${removed} on this page`,
        nextAction: out.diff.nextCursor ? 'call get_change_diff with the same changeId and file and cursor set to nextCursor' : undefined,
        detail: out.current ? undefined : 'The selection changed after this comparison.',
      })
    }
    return buildSummary({
      status: `Comparison of deployment ${out.deploymentId} from ${out.comparedAt}: ${out.changes.map((c) => `${c.changeId} ${c.status}`).join(', ')}`,
      nextAction: out.current ? 'call get_change_diff with a changeId and file for the line differences' : 'call compare_deployment again; the selection changed',
    })
  },
  handler: async (input, ctx) => {
    const deployment = await loadDeployment(ctx, input.deploymentId)
    if (!deployment) return { ok: false, failure: deploymentNotFound(input.deploymentId) }
    const related = { deploymentId: deployment.id }
    const stored = latestComparison(deployment.id)
    if (!stored) {
      return {
        ok: false,
        related,
        failure: { from: 'input', issues: [{ path: ['deploymentId'], message: 'has no finished comparison in this session; call compare_deployment and wait_for_job first' }] },
      }
    }
    const header = {
      deploymentId: deployment.id,
      jobId: stored.jobId,
      comparedAt: stored.comparedAt,
      current: stored.selectionHash === deployment.selectionHash,
      address: deploymentAddress(deployment.id),
    }
    if (input.changeId === undefined) {
      // crossCheck has refused file or cursor without changeId.
      return { ok: true, related: { ...related, jobId: stored.jobId }, value: { ...header, changes: stored.comparisons.map(toComparedChange), diff: null } }
    }

    const change = stored.comparisons.find((c) => c.changeId === input.changeId)
    if (!change) {
      return {
        ok: false,
        related,
        failure: { from: 'input', issues: [{ path: ['changeId'], message: `was not compared; compared changes: ${stored.comparisons.map((c) => c.changeId).join(', ')}` }] },
      }
    }
    const files = change.files
    const filePath = input.file ?? (files.length === 1 ? files[0].path : undefined)
    if (filePath === undefined) {
      if (input.cursor !== undefined) {
        return { ok: false, related, failure: { from: 'input', issues: [{ path: ['file'], message: 'is required with cursor' }] } }
      }
      return { ok: true, related: { ...related, jobId: stored.jobId }, value: { ...header, changes: [toComparedChange(change)], diff: null } }
    }
    const file = files.find((f) => f.path === filePath)
    if (!file) {
      return {
        ok: false,
        related,
        failure: {
          from: 'input',
          issues: [{ path: ['file'], message: files.length > 0 ? `is not a file of ${change.changeId}; files: ${files.map((f) => f.path).join(', ')}` : `${change.changeId} has no compared files` }],
        },
      }
    }

    const indexed = file.lines.map((line, index) => ({ key: lineKey(index), line }))
    const paged = paginate(indexed, (l) => l.key, { cursor: input.cursor, limit: input.limit }, {
      tool: TOOL_GET_CHANGE_DIFF,
      filterHash: hashFilters({ deploymentId: deployment.id, changeId: change.changeId, file: file.path }),
      listingAt: `${stored.jobId}@${stored.comparedAt}`,
    })
    if (!paged.ok) return { ok: false, related, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_GET_CHANGE_DIFF) } }
    return {
      ok: true,
      related: { ...related, jobId: stored.jobId },
      value: {
        ...header,
        changes: [toComparedChange(change)],
        diff: {
          changeId: change.changeId,
          file: file.path,
          status: file.status,
          lines: paged.page.items.map(({ line }) => ({ kind: line.kind, text: line.text })),
          nextCursor: paged.page.nextCursor,
          total: paged.page.total,
        },
      },
    }
  },
})

export const deploymentTools: AnyToolDefinition[] = [
  listDeployments,
  getDeployment,
  createDeployment,
  selectChanges,
  validateDeployment,
  deploy,
  cancelDeployment,
  compareDeployment,
  getChangeDiff,
]
