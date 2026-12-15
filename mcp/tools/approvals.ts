// Approval, settings, and guide tools (R15.1 to R15.7, R6.2).
//
// - `get_approval_request` and `list_approval_requests` read Approval_Requests
//   through `approvals.get` / `approvals.list`, which expire or invalidate a
//   pending request lazily before returning it. Each result carries the
//   status, an Approval_Binding summary, the expiry, and the approval screen.
//   A request whose target Environment, source, or Local_Project is at `off`
//   is left out of the list and answered `not_found` by the pipeline (R6.7).
// - `cancel_approval_request` moves `pending -> canceled` for a request made by
//   the same Client_Identity, with the audit entry (channel `agent`) in the
//   same transaction (R15.2). Any other status or client changes nothing.
// - `get_settings` returns the Org_Data_Source, the Recent_Changes_Window, and
//   whether Elicitation_Approval is on (R15.3).
// - `get_agent_access` and `get_workflow_guide` are `meta`: they answer while
//   Agent_Access is off (R6.2, R15.4, R15.5).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { getConfig, type OrgSource } from '@/lib/config'
import type { Deployment, Storage } from '@/lib/storage/types'
import type { TargetLookupFailure } from '../access/authorize'
import type { AgentAccessLevel } from '../access/levels'
import { addresses } from '../addresses'
import type { ApprovalRequest, ApprovalStatus } from '../approvals/service'
import type { NewAuditEntry } from '../audit'
import { serviceAvailable } from '../availability'
import type { ErrorSource } from '../errors'
import { sameClientIdentity } from '../jobs/service'
import { levelMaps, readAccess, workflowGuideFor } from '../guide-input'
import { buildSummary, cursorFailure, hashFilters, paginate } from '../results'
import { PageInput, TestLevelSchema } from '../schema'
import { type AnyToolDefinition, defineTool, type RelatedIds, type ServiceArea, type ToolContext } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

// --- Dependencies -----------------------------------------------------------------

export type ApprovalToolDeps = {
  /** The Org_Data_Source; defaults to the process configuration. */
  mode?: () => OrgSource
  /** Which LPVC areas are wired; defaults to `serviceAvailable` (R15.7). */
  available?: (area: ServiceArea) => boolean
}

// --- Shared schemas ----------------------------------------------------------------

const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
] as const satisfies readonly ApprovalStatus[]
const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES)

const ApprovalId = z.string().min(1).max(200).describe('The Approval_Request id (AP...), from the tool that requested approval')

const VisibleLevel = z.enum(['read-only', 'non-production', 'full-with-approval'] as const satisfies readonly Exclude<AgentAccessLevel, 'off'>[])

const ApprovalViewSchema = z.object({
  id: z.string(),
  kind: z.enum(['deployment', 'promotion']),
  status: ApprovalStatusSchema,
  /** What the approval is bound to; any change to these invalidates a pending request. */
  binding: z.object({
    deploymentId: z.string(),
    /** The label the Local_User types to approve. */
    targetLabel: z.string(),
    testLevel: TestLevelSchema,
    /** The Check_Only_Validation the approval is bound to. */
    validationId: z.string(),
    selectionHash: z.string(),
    promotion: z.object({ project: z.string(), promotionId: z.string(), branchCommit: z.string() }).nullable(),
  }),
  /** The Client_Identity that requested it, as the client reported it. */
  requestedBy: z.object({ name: z.string(), version: z.string() }).nullable(),
  requestedAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  approverChannel: z.enum(['ui', 'mcp-elicitation']).nullable(),
  invalidatedBy: z.enum(['selection', 'validation', 'target', 'test_level', 'branch_commit', 'deployment_gone']).nullable(),
  failureReasons: z.array(z.string()),
  jobId: z.string().nullable(),
  /** The approval screen in OpenDeployer. */
  address: z.string(),
  nextAction: z.string().nullable(),
})
type ApprovalView = z.infer<typeof ApprovalViewSchema>

function approvalNotFound(id: string): ErrorSource {
  const failure: TargetLookupFailure = { code: 'not_found', errorCode: 'not_found', scope: 'approval', label: id }
  return { from: 'lookup', failure }
}

function nextActionFor(request: ApprovalRequest, address: string): string | null {
  const retry = request.kind === 'promotion' ? 'call promote_user_stories again' : 'call validate_deployment, then deploy again'
  switch (request.status) {
    case 'pending':
      return `ask the Local_User to approve in OpenDeployer at ${address}`
    case 'approved':
    case 'consumed':
      return request.agentJobId ? `call wait_for_job with jobId "${request.agentJobId}"` : 'call get_deployment for the result'
    case 'failed_to_start':
      return `fix the run gate reasons, then ${retry}`
    case 'invalidated':
    case 'expired':
    case 'rejected':
    case 'canceled':
      return `nothing is waiting; ${retry} to request a new approval`
  }
}

function toView(request: ApprovalRequest, projectLabels: ReadonlyMap<string, string>): ApprovalView {
  const { binding } = request
  const address = addresses().approval(request.id)
  return {
    id: request.id,
    kind: request.kind,
    status: request.status,
    binding: {
      deploymentId: binding.deploymentId,
      targetLabel: binding.targetLabel,
      testLevel: binding.testLevel,
      validationId: binding.validationId,
      selectionHash: binding.selectionHash,
      promotion: binding.promotion
        ? {
            project: projectLabels.get(binding.promotion.projectId) ?? binding.promotion.projectId,
            promotionId: binding.promotion.promotionId,
            branchCommit: binding.promotion.branchCommit,
          }
        : null,
    },
    requestedBy: request.clientIdentity ? { name: request.clientIdentity.name, version: request.clientIdentity.version } : null,
    requestedAt: request.requestedAt,
    expiresAt: request.expiresAt,
    decidedAt: request.decidedAt,
    approverChannel: request.approverChannel,
    invalidatedBy: request.invalidatedBy,
    failureReasons: request.failureReasons,
    jobId: request.agentJobId,
    address,
    nextAction: nextActionFor(request, address),
  }
}

function relatedOf(request: ApprovalRequest): RelatedIds {
  const related: RelatedIds = { approvalId: request.id, deploymentId: request.binding.deploymentId }
  if (request.binding.promotion) related.promotionId = request.binding.promotion.promotionId
  if (request.agentJobId) related.jobId = request.agentJobId
  return related
}

function describeApproval(view: ApprovalView): string {
  const what = view.kind === 'promotion' ? 'promotion' : 'deployment'
  return `Approval ${view.id} for the ${what} to ${view.binding.targetLabel} is ${view.status}`
}

/** Labels of this mode's Local_Projects, by id. */
async function projectLabels(storage: Storage, mode: OrgSource): Promise<Map<string, string>> {
  const projects = await storage.projects.list({ mode })
  return new Map(projects.map((p) => [p.id, p.label] as const))
}

/**
 * A predicate for the requests the agent may see in this mode: the same
 * reading `authorize` applies to an `approval` target. A request is hidden
 * when its target Environment, its deployment's source, or its Local_Project
 * is at `off`, or when it belongs to the other mode.
 */
async function approvalVisibility(storage: Storage, mode: OrgSource): Promise<(request: ApprovalRequest) => boolean> {
  const [envs, projects, deployments, levels] = await Promise.all([
    storage.environments.list(),
    storage.projects.list({ mode }),
    storage.deployments.list({ mode }),
    levelMaps(storage),
  ])
  const envById = new Map(envs.map((e) => [e.id, e] as const))
  const projectIds = new Set(projects.map((p) => p.id))
  const deploymentById = new Map<string, Deployment>(deployments.map((d) => [d.id, d] as const))
  const envHidden = (id: string) => {
    const env = envById.get(id)
    if (!env || env.mode !== mode) return true
    // Removed Environments are skipped, as authorize does.
    return env.removedAt === null && levels.env(id) === 'off'
  }
  const projectHidden = (id: string) => !projectIds.has(id) || levels.project(id) === 'off'
  return (request) => {
    const { binding } = request
    if (envHidden(binding.targetEnvironmentId)) return false
    const deployment = deploymentById.get(binding.deploymentId)
    if (deployment) {
      const source = deployment.source
      if (source.kind === 'org' ? envHidden(deployment.sourceEnvId) : projectHidden(source.projectId)) return false
    }
    if (binding.promotion && projectHidden(binding.promotion.projectId)) return false
    return true
  }
}

// --- Tools -------------------------------------------------------------------------

export function createApprovalTools(deps: ApprovalToolDeps = {}): AnyToolDefinition[] {
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const available = deps.available ?? serviceAvailable

  // --- get_approval_request ---

  const getApprovalRequest = defineTool({
    name: 'get_approval_request',
    title: 'Get approval request',
    description:
      "Returns an Approval_Request's status, what it is bound to (deployment, target label, test level, validation, " +
      'and for a promotion the Promotion_Branch commit), who requested it, its expiry, and the approval screen ' +
      'address. A pending request past its expiry, or whose bound values changed, is shown expired or invalidated. ' +
      'Only the Local_User can approve. Changes nothing. Cannot start an Approval_Request.',
    group: 'approval',
    category: 'read',
    needs: [],
    input: z.object({ approvalId: ApprovalId }),
    output: z.object({ approval: ApprovalViewSchema }),
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'approval', id: input.approvalId }],
    summarize: (out) =>
      buildSummary({
        status: describeApproval(out.approval),
        nextAction: out.approval.nextAction ?? undefined,
        detail: `Expires ${out.approval.expiresAt}. Screen: ${out.approval.address}.`,
      }),
    handler: async (input, ctx) => {
      const request = await ctx.services.approvals.get(input.approvalId)
      if (!request) return { ok: false, failure: approvalNotFound(input.approvalId) }
      const labels = await projectLabels(ctx.services.storage, mode())
      return { ok: true, value: { approval: toView(request, labels) }, related: relatedOf(request) }
    },
  })

  // --- list_approval_requests ---

  const TOOL_LIST = 'list_approval_requests'

  const listApprovalRequests = defineTool({
    name: TOOL_LIST,
    title: 'List approval requests',
    description:
      'Lists the Approval_Requests the agent can see, newest first, with status, binding summary, expiry, and the ' +
      'approval screen address. Optional filters: status and deploymentId. Paginated: pass nextCursor back as cursor ' +
      'with the same filters. Changes nothing. Cannot start an Approval_Request.',
    group: 'approval',
    category: 'read',
    needs: [],
    input: PageInput.extend({
      status: ApprovalStatusSchema.optional().describe('Only requests with this status'),
      deploymentId: z.string().min(1).max(200).optional().describe('Only requests for this deployment'),
    }),
    output: z.object({
      items: z.array(ApprovalViewSchema),
      nextCursor: z.string().nullable(),
      total: z.number().int().optional(),
      pageShortened: z.boolean().optional(),
    }),
    annotations: READ_LOCAL,
    targets: (input) => (input.deploymentId ? [{ scope: 'deployment', id: input.deploymentId }] : []),
    summarize: (out) => {
      const total = out.total ?? out.items.length
      if (total === 0) return buildSummary({ status: 'No Approval_Requests match' })
      const pending = out.items.filter((item) => item.status === 'pending').length
      return buildSummary({
        status: `${total} Approval_Request${total === 1 ? '' : 's'}; showing ${out.items.length}${pending > 0 ? `, ${pending} pending` : ''}`,
        nextAction: out.nextCursor ? `call ${TOOL_LIST} with the same filters and cursor set to nextCursor for more` : undefined,
        detail: out.items
          .slice(0, 5)
          .map((item) => `${item.id}: ${item.status}, ${item.kind} to ${item.binding.targetLabel}`)
          .join('; '),
      })
    },
    handler: async (input, ctx) => {
      const { storage, approvals } = ctx.services
      const m = mode()
      const [requests, visible, labels] = await Promise.all([
        // No status filter in storage: the lazy evaluation can move a stored `pending`
        // request to `expired` or `invalidated`, so the status is matched afterwards.
        approvals.list(input.deploymentId ? { deploymentId: input.deploymentId } : {}),
        approvalVisibility(storage, m),
        projectLabels(storage, m),
      ])
      const shown = requests.filter(visible).filter((r) => (input.status ? r.status === input.status : true))
      const key = (r: ApprovalRequest) => `${r.requestedAt}|${r.id}`
      shown.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0))

      const filterHash = hashFilters({ status: input.status ?? null, deploymentId: input.deploymentId ?? null })
      const paged = paginate(shown, key, { cursor: input.cursor, limit: input.limit }, { tool: TOOL_LIST, filterHash })
      if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_LIST) } }
      return {
        ok: true,
        value: {
          items: paged.page.items.map((r) => toView(r, labels)),
          nextCursor: paged.page.nextCursor,
          total: paged.page.total,
        },
      }
    },
  })

  // --- cancel_approval_request ---

  const cancelApprovalRequest = defineTool({
    name: 'cancel_approval_request',
    title: 'Cancel approval request',
    description:
      'Withdraws a pending Approval_Request that this same client requested, so the action it gates will not start. ' +
      'A request in any other status, or one requested by another client, is left unchanged and canceled is false. ' +
      'Changes the Local_Database only (the request status and the audit log). Cannot start an Approval_Request.',
    group: 'approval',
    category: 'write-local',
    needs: [],
    input: z.object({ approvalId: ApprovalId }),
    output: z.object({
      approval: ApprovalViewSchema,
      /** True only when this call moved the request from pending to canceled. */
      canceled: z.boolean(),
      /** Why nothing changed; null when canceled. */
      refusal: z.enum(['not_pending', 'other_client']).nullable(),
      nextAction: z.string().nullable(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    targets: (input) => [{ scope: 'approval', id: input.approvalId }],
    summarize: (out) =>
      buildSummary({
        status: out.canceled
          ? `Approval ${out.approval.id} was canceled`
          : `${describeApproval(out.approval)}; nothing was canceled${out.refusal === 'other_client' ? ' because another client requested it' : ''}`,
        nextAction: out.nextAction ?? undefined,
        detail: `Screen: ${out.approval.address}.`,
      }),
    handler: async (input, ctx) => {
      const { storage, approvals } = ctx.services
      const labels = await projectLabels(storage, mode())
      // `get` expires or invalidates first, so a stale pending request is not canceled.
      const request = await approvals.get(input.approvalId)
      if (!request) return { ok: false, failure: approvalNotFound(input.approvalId) }

      const unchanged = (current: ApprovalRequest, refusal: 'not_pending' | 'other_client') => {
        const view = toView(current, labels)
        const nextAction =
          refusal === 'other_client'
            ? `another client requested approval ${current.id}; ask the Local_User to reject it in OpenDeployer at ${view.address}`
            : view.nextAction
        return { ok: true as const, value: { approval: view, canceled: false, refusal, nextAction }, related: relatedOf(current) }
      }

      if (request.status !== 'pending') return unchanged(request, 'not_pending')
      if (!sameClientIdentity(request.clientIdentity, ctx.session.client)) return unchanged(request, 'other_client')

      const at = ctx.now().toISOString()
      // Compare-and-set on `pending`: a decision made meanwhile in the UI stands.
      const next = await storage.approvals.transition(request.id, ['pending'], 'canceled', { decidedAt: at }, cancelAudit(request, ctx, at))
      if (!next) {
        const current = (await approvals.get(request.id)) ?? request
        return unchanged(current, 'not_pending')
      }
      return {
        ok: true,
        value: { approval: toView(next, labels), canceled: true, refusal: null, nextAction: null },
        related: relatedOf(next),
      }
    },
  })

  // --- get_settings ---

  const getSettings = defineTool({
    name: 'get_settings',
    title: 'Get settings',
    description:
      'Returns the Org_Data_Source (sample data or the Salesforce CLI), the Recent_Changes_Window in days that ' +
      'list_changes uses, and whether Elicitation_Approval is on. Only the Local_User can change them in OpenDeployer. ' +
      'Changes nothing. Cannot start an Approval_Request.',
    group: 'approval',
    category: 'read',
    needs: [],
    input: z.object({}),
    output: z.object({
      orgDataSource: z.enum(['cli', 'sample']),
      recentChangesWindowDays: z.number().int(),
      elicitationApproval: z.boolean(),
    }),
    annotations: READ_LOCAL,
    targets: () => [],
    summarize: (out) =>
      buildSummary({
        status:
          `Org_Data_Source ${out.orgDataSource === 'sample' ? 'sample data' : 'Salesforce CLI'}, ` +
          `Recent_Changes_Window ${out.recentChangesWindowDays} day${out.recentChangesWindowDays === 1 ? '' : 's'}, ` +
          `Elicitation_Approval ${out.elicitationApproval ? 'on' : 'off'}`,
      }),
    handler: async (_input, ctx) => {
      const { storage } = ctx.services
      const [windowDays, agent] = await Promise.all([storage.settings.get('recentChangesWindowDays'), storage.agentSettings.get()])
      return {
        ok: true,
        value: { orgDataSource: mode(), recentChangesWindowDays: windowDays, elicitationApproval: agent.elicitationApproval },
      }
    },
  })

  // --- get_agent_access ---

  const getAgentAccess = defineTool({
    name: 'get_agent_access',
    title: 'Get agent access',
    description:
      'Returns whether Agent_Access is on and the Agent_Access_Level of each Environment and Local_Project the agent ' +
      'can access, with the Agent access settings screen address. Works while Agent_Access is off; then the lists ' +
      'are empty. Only the Local_User can change access in OpenDeployer. Changes nothing. Cannot start an ' +
      'Approval_Request.',
    group: 'meta',
    category: 'meta',
    needs: [],
    input: z.object({}),
    output: z.object({
      enabled: z.boolean(),
      environments: z.array(z.object({ label: z.string(), orgType: z.enum(['production', 'sandbox', 'scratch']), level: VisibleLevel })),
      projects: z.array(z.object({ label: z.string(), level: VisibleLevel })),
      settingsAddress: z.string(),
    }),
    annotations: READ_LOCAL,
    targets: () => [],
    summarize: (out) =>
      out.enabled
        ? buildSummary({
            status: `Agent_Access is on: ${out.environments.length} Environment${out.environments.length === 1 ? '' : 's'}, ${out.projects.length} Local_Project${out.projects.length === 1 ? '' : 's'}`,
            detail: [...out.environments.map((e) => `${e.label} (${e.orgType}): ${e.level}`), ...out.projects.map((p) => `${p.label}: ${p.level}`)].join('; '),
          })
        : buildSummary({
            status: 'Agent_Access is off',
            nextAction: `ask the Local_User to turn it on in OpenDeployer at ${out.settingsAddress}`,
          }),
    handler: async (_input, ctx) => {
      const { storage } = ctx.services
      const settings = await storage.agentSettings.get()
      const settingsAddress = addresses().agentAccessSettings()
      if (!settings.enabled) return { ok: true, value: { enabled: false, environments: [], projects: [], settingsAddress } }
      const access = await readAccess(storage, mode())
      const visible = <T extends { level: AgentAccessLevel }>(rows: T[]) =>
        rows.filter((row): row is T & { level: Exclude<AgentAccessLevel, 'off'> } => row.level !== 'off')
      return {
        ok: true,
        value: {
          enabled: true,
          environments: visible(access.environments).map(({ label, orgType, level }) => ({ label, orgType, level })),
          projects: visible(access.projects).map(({ label, level }) => ({ label, level })),
          settingsAddress,
        },
      }
    },
  })

  // --- get_workflow_guide ---

  const getWorkflowGuide = defineTool({
    name: 'get_workflow_guide',
    title: 'Get workflow guide',
    description:
      'Returns the Workflow_Guide: the org-to-org flow, the version control flow when local projects, Git, and ' +
      'pipelines are set up, and which Production_Environments and Production_Stages pause for approval or are not ' +
      'reachable at the current Agent_Access_Levels. Works while Agent_Access is off. Changes nothing. Cannot start ' +
      'an Approval_Request.',
    group: 'meta',
    category: 'meta',
    needs: [],
    input: z.object({}),
    output: z.object({
      guide: z.string(),
      agentAccess: z.boolean(),
      versionControlFlow: z.boolean(),
    }),
    annotations: READ_LOCAL,
    targets: () => [],
    summarize: (out) =>
      buildSummary({
        status: `Workflow guide (${out.versionControlFlow ? 'org-to-org and version control flows' : 'org-to-org flow'})`,
        nextAction: out.agentAccess ? 'call list_environments to start' : 'ask the Local_User to turn on Agent_Access in OpenDeployer',
      }),
    handler: async (_input, ctx) => {
      const value = await workflowGuideFor(ctx.services.storage, {
        mode: mode(),
        available,
        settingsAddress: addresses().agentAccessSettings(),
      })
      return { ok: true, value }
    },
  })

  return [getApprovalRequest, listApprovalRequests, cancelApprovalRequest, getSettings, getAgentAccess, getWorkflowGuide]
}

/** The `canceled` audit entry, written in the same transaction as the change (R23.3). */
function cancelAudit(request: ApprovalRequest, ctx: ToolContext, at: string): NewAuditEntry {
  const client = ctx.session.client
  return {
    kind: 'approval',
    at,
    transport: ctx.session.transport,
    sessionId: ctx.session.id,
    clientName: client?.name ?? null,
    clientVersion: client?.version ?? null,
    toolName: null,
    category: null,
    approvalEvent: 'canceled',
    channel: 'agent',
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: null,
    environmentIds: [request.binding.targetEnvironmentId],
    projectId: request.binding.promotion?.projectId ?? null,
    deploymentId: request.binding.deploymentId,
    promotionId: request.binding.promotion?.promotionId ?? null,
    pipelineRunId: null,
    storyId: null,
    approvalId: request.id,
    jobId: request.agentJobId,
    summary: `Approval ${request.id} was canceled by the agent through cancel_approval_request.`,
  }
}

export const approvalTools: AnyToolDefinition[] = createApprovalTools()
