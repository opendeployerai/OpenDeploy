// Pipeline tools: list_pipelines, get_pipeline, list_missing_stories,
// promote_user_stories, back_promote_user_stories, retry_promotion, and
// get_promotion (R14.4 to R14.9, R7.1, R7.5, R17.5, R25.5).
//
// The read tools describe a project's pipeline: its stages in order with their
// Environment labels, Environment_Branches, and runnability, and each
// User_Story's Story_Stage_Status (R14.5, R14.6). An Environment at the
// Agent_Access_Level `off` is never named (R6.7): its label reads as null.
//
// The three promotion tools start an Agent_Job of kind `promotion` (R14.7).
// The job's run calls the same PromotionRunner the screens use, then drives
// the promotion the way the pipeline screen does: `validate` after the
// Feature_Branch merges, then `sync` until the promotion is final. A
// promotion into the Production_Stage stops at `awaiting_confirmation` after
// a successful Check_Only_Validation, and the run creates the Approval_Request
// there (R7.1, R7.3, R14.8); the Pipeline_Run then reads as
// `awaiting_approval` (R7.5). The Local_User's approval confirms the promotion
// through `PromotionRunner.confirm`, and the run follows it to the end. A
// Feature_Branch conflict is reported as `merge_conflict` with the files, the
// stories, and the `retry_promotion` next action (R14.9).
//
// `categoryFor` raises the promotion tools to `org-prod-write` when the
// destination is the Production_Stage, so they need `full-with-approval`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { higherStages } from '@/lib/pipeline/graph'
import { gitAncestry, missingStories } from '@/lib/pipeline/missing'
import type { PromotionConflict, StartPromotionInput } from '@/lib/pipeline/promotion-runner'
import { deriveRunStatus, pendingPromotionApprovals, PIPELINE_RUN_STATUSES, promotionsAwaitingApproval } from '@/lib/pipeline/runs'
import { buildBoard, currentStage, isPresent, orderedStages } from '@/lib/pipeline/status'
import { PROMOTION_STATES, type Pipeline, type PipelineStage, type Promotion, type PromotionState } from '@/lib/pipeline/types'
import type { LocalProject } from '@/lib/projects/types'
import type { Environment } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { addresses } from '../addresses'
import { tryElicitApproval } from '../approvals/elicitation'
import type { ApprovalRequest } from '../approvals/service'
import type { ErrorSource } from '../errors'
import type { JobHandle, JobRunOutcome, StartedJob } from '../jobs/service'
import { recordPromotionOrigin, startedBy } from '../origins'
import { buildSummary, cursorFailure, hashFilters, paginate } from '../results'
import { PageInput } from '../schema'
import { type AnyToolDefinition, defineTool, type HandlerResult, type TargetRef, type ToolContext } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
/** R10.8, R10.9: a promotion merges branches and deploys to an org. */
const PROMOTE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const

/** How often a promotion job reads its promotion again while it waits on a job or an approval. */
export const PROMOTION_POLL_MS = 2_000

export type PipelineToolDeps = {
  /** Defaults to PROMOTION_POLL_MS. */
  pollMs?: number
  /** Resolves after `ms`, or early when `signal` aborts. Never rejects. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

function timerSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    ;(timer as { unref?: () => void }).unref?.()
    signal.addEventListener('abort', done, { once: true })
  })
}

/** `opendeploy://promotions/<projectId>%3A<promotionId>`: the promotion resource reference. */
export function promotionRef(projectId: string, promotionId: string): string {
  return `opendeploy://promotions/${encodeURIComponent(`${projectId}:${promotionId}`)}`
}

// --- Shared schemas -------------------------------------------------------------

const ProjectLabel = z.string().min(1).max(200).describe('The Local_Project label, from list_projects')
const StageName = z
  .string()
  .min(1)
  .max(200)
  .describe('A pipeline stage, named by its Environment label or its Environment_Branch (from get_pipeline)')
const StoryIds = z
  .array(z.string().min(1).max(40))
  .min(1)
  .max(500)
  .describe('User_Story ids such as US-0001, from get_pipeline or list_user_stories')
const PromotionId = z.string().min(1).max(40).describe('The promotion id such as P0001')

const StageRefOut = z.object({
  id: z.string(),
  /** 1-based position in the pipeline's stage order; `production` marks the Production_Stage. */
  position: z.number().int().min(1),
  /** Null when the Environment is removed or at the Agent_Access_Level `off`. */
  environment: z.string().nullable(),
  envBranch: z.string(),
  production: z.boolean(),
})

const RunStatus = z.enum(['awaiting_approval', ...PIPELINE_RUN_STATUSES] as [string, ...string[]])
const PromotionStateSchema = z.enum(PROMOTION_STATES as unknown as [PromotionState, ...PromotionState[]])

const ApprovalSummary = z.object({
  id: z.string(),
  status: z.enum(['pending', 'approved', 'consumed', 'rejected', 'expired', 'invalidated', 'canceled', 'failed_to_start']),
  expiresAt: z.string(),
  targetLabel: z.string(),
  address: z.string(),
})

function approvalSummary(request: ApprovalRequest): z.infer<typeof ApprovalSummary> {
  return {
    id: request.id,
    status: request.status,
    expiresAt: request.expiresAt,
    targetLabel: request.binding.targetLabel,
    address: addresses().approval(request.id),
  }
}

// --- Lookups ---------------------------------------------------------------------

type Ok<T> = { ok: true; value: T }
type Lookup<T> = Ok<T> | { ok: false; failure: ErrorSource }

const notFoundProject = (label: string): ErrorSource => ({
  from: 'lookup',
  failure: { code: 'not_found', errorCode: 'not_found', scope: 'project', label },
})

/** The project the pipeline already resolved and authorized; only a removal in between makes it miss. */
async function findProject(ctx: ToolContext, label: string): Promise<Lookup<LocalProject>> {
  const registry = ctx.services.projects
  if (!registry) return { ok: false, failure: { from: 'unavailable', area: 'projects' } }
  const projects = await registry.list()
  const project = projects.find((p) => p.label === label) ?? projects.find((p) => p.id === label)
  return project ? { ok: true, value: project } : { ok: false, failure: notFoundProject(label) }
}

async function findPipeline(ctx: ToolContext, project: LocalProject): Promise<Lookup<Pipeline>> {
  const pipelines = ctx.services.pipelines
  if (!pipelines) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
  const pipeline = await pipelines.get(project.id)
  if (!pipeline || pipeline.stages.length === 0) {
    return {
      ok: false,
      failure: { from: 'promotion', failure: { ok: false, reason: 'no_pipeline', message: `Project ${project.label} has no pipeline.` }, projectLabel: project.label },
    }
  }
  return { ok: true, value: pipeline }
}

/** Environments of the project's mode, and the labels the agent may see (R6.7). */
type EnvIndex = { byId: Map<string, Environment>; visibleLabel(id: string): string | null }

async function envIndex(ctx: ToolContext, mode: LocalProject['mode']): Promise<EnvIndex> {
  const { storage } = ctx.services
  const [envs, levelRows] = await Promise.all([storage.environments.list(), storage.accessLevels.list('environment')])
  const levels = new Map<string, AgentAccessLevel>(levelRows.map((row) => [row.scopeId, row.level] as const))
  const byId = new Map(envs.filter((env) => env.mode === mode && env.removedAt === null).map((env) => [env.id, env] as const))
  return {
    byId,
    visibleLabel(id) {
      const env = byId.get(id)
      return env && (levels.get(env.id) ?? 'off') !== 'off' ? env.label : null
    },
  }
}

/** The same lookup `loadTargetFacts` uses for a stage: id, Environment_Branch, or Environment label. */
function findStage(pipeline: Pipeline, envs: EnvIndex, name: string): PipelineStage | null {
  return (
    pipeline.stages.find((s) => s.id === name) ??
    pipeline.stages.find((s) => s.envBranch === name) ??
    pipeline.stages.find((s) => envs.byId.get(s.environmentId)?.label === name) ??
    null
  )
}

function stageRef(pipeline: Pipeline, envs: EnvIndex, stage: PipelineStage): z.infer<typeof StageRefOut> {
  const ordered = orderedStages(pipeline)
  return {
    id: stage.id,
    position: ordered.findIndex((s) => s.id === stage.id) + 1,
    environment: envs.visibleLabel(stage.environmentId),
    envBranch: stage.envBranch,
    // The Production_Stage is the stage without a destination (R2.1).
    production: stage.destinationStageId === null,
  }
}

function stageName(ref: z.infer<typeof StageRefOut>): string {
  return ref.environment ?? ref.envBranch
}

function invalidStage(projectLabel: string, message: string): ErrorSource {
  return { from: 'promotion', failure: { ok: false, reason: 'invalid_stage', message }, projectLabel }
}

// --- list_pipelines -------------------------------------------------------------------

const PipelineItem = z.object({
  project: z.string(),
  mainBranch: z.string(),
  stages: z.array(StageRefOut),
  address: z.string(),
})

export function createListPipelines() {
  return defineTool({
    name: 'list_pipelines',
    title: 'List pipelines',
    description:
      'Lists the pipeline of every Local_Project the agent can access: the stages in order with their Environment ' +
      'labels and Environment_Branches, and the Production_Stage (the last stage). Projects without a pipeline are ' +
      'named in projectsWithoutPipeline. Changes nothing. Cannot start an Approval_Request.',
    group: 'pipeline',
    category: 'read',
    needs: ['pipeline'],
    input: z.object({}),
    output: z.object({ pipelines: z.array(PipelineItem), projectsWithoutPipeline: z.array(z.string()) }),
    annotations: READ_LOCAL,
    targets: () => [],
    summarize: (out) => {
      if (out.pipelines.length === 0) {
        return buildSummary({
          status: 'No accessible project has a pipeline',
          nextAction: 'ask the Local_User to set up a pipeline for the project in OpenDeployer',
        })
      }
      return buildSummary({
        status: `${out.pipelines.length} pipeline${out.pipelines.length === 1 ? '' : 's'}`,
        nextAction: 'call get_pipeline with a project for stage runnability and story statuses',
        detail: out.pipelines.map((p) => `${p.project}: ${p.stages.map(stageName).join(' -> ')}`).join('; '),
      })
    },
    handler: async (_input, ctx) => {
      const registry = ctx.services.projects
      const pipelines = ctx.services.pipelines
      if (!registry) return { ok: false, failure: { from: 'unavailable', area: 'projects' } }
      if (!pipelines) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
      const [projects, levelRows] = await Promise.all([registry.list(), ctx.services.storage.accessLevels.list('project')])
      const levels = new Map(levelRows.map((row) => [row.scopeId, row.level] as const))
      // A project without a stored level counts as `off`, as in authorize (R6.7).
      const visible = projects.filter((project) => (levels.get(project.id) ?? 'off') !== 'off')
      const items: z.infer<typeof PipelineItem>[] = []
      const without: string[] = []
      const envsByMode = new Map<string, EnvIndex>()
      for (const project of visible) {
        const pipeline = await pipelines.get(project.id)
        if (!pipeline || pipeline.stages.length === 0) {
          without.push(project.label)
          continue
        }
        let envs = envsByMode.get(project.mode)
        if (!envs) envsByMode.set(project.mode, (envs = await envIndex(ctx, project.mode)))
        items.push({
          project: project.label,
          mainBranch: pipeline.mainBranch,
          stages: orderedStages(pipeline).map((stage) => stageRef(pipeline, envs, stage)),
          address: addresses().pipeline(project.id),
        })
      }
      return { ok: true, value: { pipelines: items, projectsWithoutPipeline: without } }
    },
  })
}

// --- get_pipeline -------------------------------------------------------------------------

const StageDetail = StageRefOut.extend({
  orgType: z.enum(['production', 'sandbox', 'scratch']).nullable(),
  runnable: z.boolean(),
  notRunnableReason: z.enum(['branch_missing', 'env_removed', 'env_unavailable']).nullable(),
  notRunnableMessage: z.string().nullable(),
  autoValidate: z.boolean(),
})

const StoryStatusCell = z.object({
  stageId: z.string(),
  /** The Story_Stage_Status; `awaiting_approval` while the stage's promotion waits for approval (R7.5). */
  status: z.enum(['not_present', 'in_promotion', 'deployed', 'awaiting_approval']),
  present: z.boolean(),
})

const StoryRow = z.object({
  id: z.string(),
  title: z.string(),
  changeCount: z.number().int().min(0),
  currentStageId: z.string(),
  statuses: z.array(StoryStatusCell),
})

const TOOL_GET_PIPELINE = 'get_pipeline'

export function createGetPipeline() {
  return defineTool({
    name: TOOL_GET_PIPELINE,
    title: 'Get pipeline',
    description:
      "Returns a project's Pipeline_Stages in order with their Environment labels, Environment_Branches, and whether " +
      'each can run now, and every User_Story with its Story_Stage_Status in each stage (not_present, in_promotion, ' +
      'deployed, or awaiting_approval) and its current stage. Stories are paginated: pass nextCursor back as cursor. ' +
      'Changes nothing. Cannot start an Approval_Request.',
    group: 'pipeline',
    category: 'read',
    needs: ['pipeline'],
    input: PageInput.extend({ project: ProjectLabel }),
    output: z.object({
      project: z.string(),
      mainBranch: z.string(),
      stages: z.array(StageDetail),
      items: z.array(StoryRow),
      nextCursor: z.string().nullable(),
      total: z.number().int().optional(),
      pageShortened: z.boolean().optional(),
      address: z.string(),
    }),
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) => {
      const blocked = out.stages.filter((s) => !s.runnable)
      const total = out.total ?? out.items.length
      return buildSummary({
        status: `Pipeline of ${out.project}: ${out.stages.map(stageName).join(' -> ')}; ${total} stor${total === 1 ? 'y' : 'ies'}`,
        nextAction: out.nextCursor
          ? 'call get_pipeline with cursor set to nextCursor for more stories'
          : 'call promote_user_stories with the story ids and the next stage as destination',
        detail:
          blocked.length > 0
            ? `Not runnable: ${blocked.map((s) => `${stageName(s)} (${s.notRunnableMessage ?? s.notRunnableReason})`).join('; ')}.`
            : undefined,
      })
    },
    handler: async (input, ctx) => {
      const project = await findProject(ctx, input.project)
      if (!project.ok) return project
      const pipeline = await findPipeline(ctx, project.value)
      if (!pipeline.ok) return pipeline
      const p = pipeline.value
      const { storage } = ctx.services
      const [views, envs, stories, statuses, awaiting] = await Promise.all([
        ctx.services.pipelines!.describe(project.value.id),
        envIndex(ctx, project.value.mode),
        storage.userStories.list(project.value.id),
        storage.storyStageStatuses.forProject(project.value.id),
        promotionsAwaitingApproval(storage, project.value.id),
      ])
      const viewById = new Map((views ?? []).map((v) => [v.id, v] as const))
      const stages = orderedStages(p).map((stage) => {
        const runnability = viewById.get(stage.id)?.runnability
        const env = envs.byId.get(stage.environmentId)
        const visible = envs.visibleLabel(stage.environmentId) !== null
        return {
          ...stageRef(p, envs, stage),
          orgType: visible && env ? env.orgType : null,
          runnable: runnability?.runnable === true,
          notRunnableReason: runnability && !runnability.runnable ? runnability.reason : null,
          notRunnableMessage: runnability && !runnability.runnable ? runnability.message : null,
          autoValidate: stage.autoValidate,
        }
      })

      const board = buildBoard(p, stories, statuses, awaiting)
      const rows = board
        .flatMap((column) =>
          column.cards.map((card) => ({
            id: card.story.id,
            title: card.story.title,
            changeCount: card.story.changeList.length,
            currentStageId: column.stage.id,
            statuses: card.byStage.map((cell) => ({ stageId: cell.stageId, status: cell.display, present: cell.present })),
          })),
        )
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const paged = paginate(rows, (row) => row.id, { cursor: input.cursor, limit: input.limit }, {
        tool: TOOL_GET_PIPELINE,
        filterHash: hashFilters({ project: project.value.id }),
      })
      if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_GET_PIPELINE) } }

      return {
        ok: true,
        value: {
          project: project.value.label,
          mainBranch: p.mainBranch,
          stages,
          items: paged.page.items,
          nextCursor: paged.page.nextCursor,
          total: paged.page.total,
          address: addresses().pipeline(project.value.id),
        },
      }
    },
  })
}

// --- list_missing_stories ------------------------------------------------------------------

export function createListMissingStories() {
  return defineTool({
    name: 'list_missing_stories',
    title: 'List missing stories',
    description:
      'Lists the User_Stories present in a Higher_Stage of the named stage and not present in it, as confirmed by ' +
      'Git: the stories back_promote_user_stories can bring down to that stage. Changes nothing (reads the local ' +
      'Git_Repository). Cannot start an Approval_Request.',
    group: 'pipeline',
    category: 'read',
    needs: ['pipeline'],
    input: z.object({ project: ProjectLabel, stage: StageName }),
    output: z.object({
      project: z.string(),
      stage: StageRefOut,
      stories: z.array(z.object({ id: z.string(), title: z.string(), presentIn: z.array(z.string()) })),
    }),
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'stage', project: input.project, stage: input.stage }],
    summarize: (out) =>
      out.stories.length === 0
        ? buildSummary({ status: `No stories are missing in ${stageName(out.stage)}` })
        : buildSummary({
            status: `${out.stories.length} stor${out.stories.length === 1 ? 'y is' : 'ies are'} missing in ${stageName(out.stage)}`,
            nextAction: `call back_promote_user_stories with these ids and destination ${stageName(out.stage)}`,
            detail: out.stories.map((s) => s.id).join(', '),
          }),
    handler: async (input, ctx) => {
      const project = await findProject(ctx, input.project)
      if (!project.ok) return project
      const pipeline = await findPipeline(ctx, project.value)
      if (!pipeline.ok) return pipeline
      const p = pipeline.value
      const envs = await envIndex(ctx, project.value.mode)
      const stage = findStage(p, envs, input.stage)
      if (!stage) return { ok: false, failure: invalidStage(project.value.label, `${input.stage} is not a stage of the pipeline.`) }
      const { storage } = ctx.services
      const [stories, statuses] = await Promise.all([
        storage.userStories.list(project.value.id),
        storage.storyStageStatuses.forProject(project.value.id),
      ])
      let missing
      try {
        missing = await missingStories(p, stage.id, statuses, stories, gitAncestry(project.value.root))
      } catch (error) {
        return {
          ok: false,
          failure: {
            from: 'git',
            error: { kind: 'command_failed', message: error instanceof Error ? error.message : String(error) },
            operation: 'merge-base',
          },
        }
      }
      // Higher_Stages follow destination links (R2.8).
      const reach = higherStages(p.stages, stage.id)
      const higher = orderedStages(p).filter((s) => reach.has(s.id))
      return {
        ok: true,
        value: {
          project: project.value.label,
          stage: stageRef(p, envs, stage),
          stories: missing.map((story) => ({
            id: story.id,
            title: story.title,
            presentIn: higher.filter((s) => isPresent(story, s.id, statuses)).map((s) => s.id),
          })),
        },
      }
    },
  })
}

// --- Promotion jobs ---------------------------------------------------------------------------

const JobStarted = z.object({
  jobId: z.string(),
  kind: z.literal('promotion'),
  status: z.enum(['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled']),
  step: z.string().nullable(),
  nextAction: z.string(),
  address: z.string(),
})

const PromotionJobOutput = JobStarted.extend({
  project: z.string(),
  /** Null while the runner has not created the promotion yet; read it from get_job. */
  promotionId: z.string().nullable(),
  promotionRef: z.string().nullable(),
  source: StageRefOut.nullable(),
  destination: StageRefOut,
  stories: z.array(z.string()),
  /** True when the destination is the Production_Stage: the promotion waits for the Local_User's approval (R7). */
  productionStage: z.boolean(),
  approval: ApprovalSummary.nullable(),
})

type PromotionJobOut = z.infer<typeof PromotionJobOutput>

const STEP_TEXT: Partial<Record<PromotionState, string>> = {
  merged: 'Feature_Branches merged',
  validating: 'Check-only validation running',
  validated: 'Validation succeeded',
  awaiting_confirmation: 'Waiting for the Local_User to approve',
  deploying: 'Deploying',
  deployed: 'Deployed',
  merging_env: 'Merging into the Environment_Branch',
  pushing: 'Pushing the Environment_Branch',
  completed: 'Completed',
  conflict: 'Blocked by a merge conflict',
  blocked_merge: 'Blocked by an Environment_Branch merge conflict',
  failed: 'Failed',
  canceled: 'Canceled',
}

type DriveTarget = { ctx: ToolContext; job: JobHandle; project: LocalProject; promotionId: string }

function promotionFailure(project: LocalProject, promotionId: string | undefined, failure: Extract<ErrorSource, { from: 'promotion' }>['failure']): JobRunOutcome {
  return { ok: false, failure: { from: 'promotion', failure, projectLabel: project.label, ...(promotionId ? { promotionId } : {}) } }
}

function conflictOutcome(project: LocalProject, promotionId: string, conflicts: PromotionConflict[], reason: 'conflict' | 'blocked_merge'): JobRunOutcome {
  const message = reason === 'conflict' ? 'A Feature_Branch merge conflicted.' : 'The Environment_Branch merge conflicted.'
  return promotionFailure(project, promotionId, { ok: false, reason, message, conflicts, promotionId })
}

/**
 * Drives a started promotion as the pipeline screen does, until it is final,
 * blocked, or the job is aborted. A Production_Stage promotion gets its
 * Approval_Request at `awaiting_confirmation` (R7.1, R7.3, R14.8).
 */
async function drivePromotion(target: DriveTarget, deps: Required<PipelineToolDeps>, conflicts: PromotionConflict[] = []): Promise<JobRunOutcome> {
  const { ctx, job, project, promotionId } = target
  const { storage, approvals } = ctx.services
  const runner = ctx.services.promotions
  if (!runner) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
  let approval: ApprovalRequest | null = null
  let lastState: PromotionState | null = null

  for (;;) {
    if (job.signal.aborted) return { ok: true }
    const promotion = await storage.promotions.get(project.id, promotionId)
    if (!promotion) {
      return promotionFailure(project, promotionId, { ok: false, reason: 'promotion_unknown', message: `Promotion ${promotionId} no longer exists.` })
    }
    if (promotion.state !== lastState) {
      lastState = promotion.state
      await job.progress({ step: STEP_TEXT[promotion.state] ?? promotion.state })
    }

    switch (promotion.state) {
      case 'completed':
      case 'failed':
      case 'canceled':
        // The Pipeline_Run is the source of truth for the job's status from here on.
        return { ok: true }
      case 'conflict':
        return conflictOutcome(project, promotionId, conflicts.length > 0 ? conflicts : promotion.storyIds.map((storyId) => ({ storyId, files: [] })), 'conflict')
      case 'blocked_merge':
        return conflictOutcome(project, promotionId, promotion.storyIds.map((storyId) => ({ storyId, files: [] })), 'blocked_merge')
      case 'merged': {
        const validated = await runner.validate(project.id, promotionId)
        if (validated.ok) continue
        if (validated.reason !== 'project_busy') return promotionFailure(project, promotionId, validated)
        break
      }
      case 'awaiting_confirmation': {
        if (approval === null) {
          const asked = await requestApproval(target, promotion)
          if (asked.kind === 'failed') return asked.outcome
          if (asked.kind === 'retry') continue
          approval = asked.request
          continue
        }
        const current = await approvals.get(approval.id)
        if (current && !['pending', 'approved', 'consumed'].includes(current.status)) {
          // Rejection and expiry fail the run themselves; anything else leaves the promotion waiting for the UI.
          const fresh = await storage.promotions.get(project.id, promotionId)
          if (fresh?.state !== 'awaiting_confirmation') continue
          return approvalEnded(current)
        }
        break
      }
      default: {
        const synced = await runner.sync(project.id, promotionId)
        if (synced.ok) {
          if (synced.promotion.state !== promotion.state) continue
        } else if (synced.reason !== 'project_busy') {
          return promotionFailure(project, promotionId, synced)
        }
        break
      }
    }
    await deps.sleep(deps.pollMs, job.signal)
  }
}

function approvalEnded(request: ApprovalRequest): JobRunOutcome {
  const approvalId = request.id
  switch (request.status) {
    case 'rejected':
    case 'expired':
    case 'canceled':
      return { ok: false, failure: { from: 'approval', result: { reason: request.status, approvalId } } }
    case 'invalidated':
      return {
        ok: false,
        failure: { from: 'approval', result: { reason: 'invalidated', approvalId, invalidatedBy: request.invalidatedBy ?? 'deployment_gone' } },
      }
    default:
      return { ok: false, failure: { from: 'approval', result: { reason: 'not_pending', approvalId, status: request.status } } }
  }
}

type ApprovalAsk = { kind: 'created'; request: ApprovalRequest } | { kind: 'retry' } | { kind: 'failed'; outcome: JobRunOutcome }

/** Creates (or finds) the Approval_Request of a promotion waiting at `awaiting_confirmation`, then offers elicitation (R8). */
async function requestApproval(target: DriveTarget, promotion: Promotion): Promise<ApprovalAsk> {
  const { ctx, job, project } = target
  const { storage, approvals } = ctx.services
  if (!promotion.deploymentId) {
    return { kind: 'failed', outcome: { ok: false, failure: { from: 'approval', result: { reason: 'not_found' } } } }
  }
  const result = await approvals.request({
    kind: 'promotion',
    deploymentId: promotion.deploymentId,
    promotion: { projectId: project.id, promotionId: promotion.id },
    client: ctx.session.client,
    agentJobId: job.id,
  })
  if (!result.ok) {
    switch (result.reason) {
      // The promotion moved on between the read and the request.
      case 'wrong_status':
        return { kind: 'retry' }
      case 'validation_required':
      case 'not_found':
      case 'target_not_production':
        return { kind: 'failed', outcome: { ok: false, failure: { from: 'approval', result: { reason: result.reason } } } }
      case 'project_unavailable':
      case 'branch_unavailable':
        return {
          kind: 'failed',
          outcome: {
            ok: false,
            failure: {
              from: 'git',
              error: { kind: 'command_failed', message: `The head of ${promotion.branch} could not be read for the approval.` },
              operation: 'rev-parse',
            },
          },
        }
    }
  }
  await job.setLinks({ approvalId: result.request.id })
  if (result.request.status === 'pending') {
    const [settings, deployment] = await Promise.all([storage.agentSettings.get(), storage.deployments.get(promotion.deploymentId)])
    if (deployment) {
      // Never throws; anything but an exact typed label keeps the request pending for the UI (R8.4).
      await tryElicitApproval({
        elicit: ctx.elicit,
        capabilities: ctx.session.capabilities,
        client: ctx.session.client,
        request: result.request,
        deployment,
        settings,
        approvals,
      })
    }
  }
  return { kind: 'created', request: result.request }
}

function defaultNextAction(status: PromotionJobOut['status']): string {
  switch (status) {
    case 'running':
      return 'call wait_for_job with jobId'
    case 'succeeded':
      return 'call get_promotion to read the run'
    case 'canceled':
      return 'call get_promotion to read the run'
    default:
      return 'call get_job with jobId'
  }
}

type PromotionMeta = {
  project: LocalProject
  source: z.infer<typeof StageRefOut> | null
  destination: z.infer<typeof StageRefOut>
  stories: string[]
}

/** The tool result of a started promotion job: its failure when the run failed inside the window, else the job. */
async function promotionJobResult(ctx: ToolContext, started: StartedJob, meta: PromotionMeta): Promise<HandlerResult<PromotionJobOut>> {
  const job = started.job
  const related = {
    jobId: job.id,
    ...(job.promotionId ? { promotionId: job.promotionId } : {}),
    ...(job.pipelineRunId ? { pipelineRunId: job.pipelineRunId } : {}),
    ...(job.approvalId ? { approvalId: job.approvalId } : {}),
  }
  if (started.settledEarly && !started.outcome.ok) return { ok: false, failure: started.outcome.failure, related }
  const approval = job.approvalId ? await ctx.services.approvals.get(job.approvalId) : null
  const status = job.status
  return {
    ok: true,
    related,
    value: {
      jobId: job.id,
      kind: 'promotion',
      status,
      step: job.step,
      nextAction: job.nextAction ?? job.error?.nextAction ?? defaultNextAction(status),
      address: job.address,
      project: meta.project.label,
      promotionId: job.promotionId,
      promotionRef: job.promotionId ? promotionRef(meta.project.id, job.promotionId) : null,
      source: meta.source,
      destination: meta.destination,
      stories: meta.stories,
      productionStage: meta.destination.production,
      approval: approval ? approvalSummary(approval) : null,
    },
  }
}

function summarizePromotionJob(verb: string) {
  return (out: PromotionJobOut): string => {
    const what = `${verb} ${out.stories.join(', ')} to ${stageName(out.destination)}`
    const id = out.promotionId ? ` (promotion ${out.promotionId}, job ${out.jobId})` : ` (job ${out.jobId})`
    if (out.status === 'awaiting_approval') {
      return buildSummary({ status: `${what}${id} is awaiting approval`, nextAction: out.nextAction, detail: out.approval?.address })
    }
    return buildSummary({
      status: `${what}${id}: ${out.status}${out.step ? `, ${out.step}` : ''}`,
      nextAction: out.nextAction,
      detail: out.productionStage ? 'The destination is the Production_Stage; the Local_User must approve before the deploy.' : undefined,
    })
  }
}

/** Raises a promotion into the Production_Stage to an Approval_Gated_Action (R6.10, R14.8). */
const promotionCategory = (_input: unknown, facts: { destinationIsProductionStage?: boolean }) =>
  facts.destinationIsProductionStage === true ? ('org-prod-write' as const) : ('org-nonprod-write' as const)

type StartArgs = { project: string; stories: string[]; destination: string; source?: string }

function startTargets(input: StartArgs): TargetRef[] {
  return [
    { scope: 'stage', project: input.project, stage: input.destination },
    ...[...new Set(input.stories)].map((id): TargetRef => ({ scope: 'story', project: input.project, id })),
  ]
}

/** Resolves the stages and starts the promotion job (forward or back). */
async function startPromotion(input: StartArgs, ctx: ToolContext, back: boolean, deps: Required<PipelineToolDeps>): Promise<HandlerResult<PromotionJobOut>> {
  const project = await findProject(ctx, input.project)
  if (!project.ok) return project
  const pipeline = await findPipeline(ctx, project.value)
  if (!pipeline.ok) return pipeline
  const runner = ctx.services.promotions
  if (!runner) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
  const p = pipeline.value
  const proj = project.value
  const envs = await envIndex(ctx, proj.mode)

  const destination = findStage(p, envs, input.destination)
  if (!destination) return { ok: false, failure: invalidStage(proj.label, `${input.destination} is not a stage of the pipeline.`) }

  const storyIds = [...new Set(input.stories)].sort()
  let source: PipelineStage | null
  if (input.source !== undefined) {
    source = findStage(p, envs, input.source)
    if (!source) return { ok: false, failure: invalidStage(proj.label, `${input.source} is not a stage of the pipeline.`) }
  } else if (back) {
    // A back-promotion brings stories down from the Production_Stage by default, as the screen does.
    source = p.stages.find((s) => s.destinationStageId === null) ?? null
  } else {
    // A forward promotion starts from the stories' current stage, which must be the same for all of them.
    const [stories, statuses] = await Promise.all([
      ctx.services.storage.userStories.list(proj.id),
      ctx.services.storage.storyStageStatuses.forProject(proj.id),
    ])
    const current = new Map<string, PipelineStage>()
    for (const id of storyIds) {
      const story = stories.find((s) => s.id === id)
      if (story) current.set(id, currentStage(p, statuses, story))
    }
    const distinct = [...new Set([...current.values()].map((s) => s.id))]
    if (distinct.length > 1) {
      return {
        ok: false,
        failure: {
          from: 'promotion',
          failure: {
            ok: false,
            reason: 'story_not_in_source',
            message: `The stories are in different stages (${[...current.entries()].map(([id, s]) => `${id}: ${s.envBranch}`).join(', ')}); promote them separately or name the source stage.`,
          },
          projectLabel: proj.label,
        },
      }
    }
    source = distinct.length === 1 ? (current.values().next().value ?? null) : null
  }
  if (!source) return { ok: false, failure: invalidStage(proj.label, 'The source stage could not be determined; name it with source.') }

  const meta: PromotionMeta = {
    project: proj,
    source: stageRef(p, envs, source),
    destination: stageRef(p, envs, destination),
    stories: storyIds,
  }
  const startInput: StartPromotionInput = {
    projectId: proj.id,
    sourceStageId: source.id,
    destStageId: destination.id,
    storyIds,
    ...(back ? { backPromotion: true } : {}),
  }

  const started = await ctx.services.jobs.start({ kind: 'promotion', links: { projectId: proj.id }, ctx }, async (job) => {
    const result = await runner.start(startInput)
    if (!result.ok) return promotionFailure(proj, 'promotionId' in result ? result.promotionId : undefined, result)
    const promotionId = result.promotion.id
    await job.setLinks({ promotionId, pipelineRunId: result.run.id })
    // R25.5: the promotion is labeled with the Client_Identity that started it.
    await recordPromotionOrigin(ctx, proj.id, promotionId)
    if (result.outcome === 'blocked') return conflictOutcome(proj, promotionId, result.conflicts, 'conflict')
    return drivePromotion({ ctx, job, project: proj, promotionId }, deps)
  })
  return promotionJobResult(ctx, started, meta)
}

const StartInput = z.object({
  project: ProjectLabel,
  stories: StoryIds,
  destination: StageName,
})

export function createPromoteUserStories(deps: Required<PipelineToolDeps>) {
  return defineTool({
    name: 'promote_user_stories',
    title: 'Promote user stories',
    description:
      "Starts a Promotion of User_Stories to a later pipeline stage, from the stories' current stage unless source is " +
      'given: merges their Feature_Branches into a Promotion_Branch, validates and deploys to the stage\'s org, then ' +
      'merges into the Environment_Branch. Returns an Agent_Job id; call wait_for_job. Into the Production_Stage it ' +
      'needs full-with-approval and creates an Approval_Request after a successful Check_Only_Validation; nothing ' +
      'deploys until the Local_User approves in OpenDeployer. A merge conflict returns merge_conflict. Changes the ' +
      'Git_Repository, the Remote when one is set, metadata in the stage\'s org, and the Local_Database. Can start an ' +
      'Approval_Request.',
    group: 'pipeline',
    category: 'org-nonprod-write',
    needs: ['pipeline'],
    input: StartInput.extend({ source: StageName.optional().describe("The stage the stories come from; defaults to the stories' current stage") }),
    output: PromotionJobOutput,
    annotations: PROMOTE,
    targets: startTargets,
    categoryFor: promotionCategory,
    summarize: summarizePromotionJob('Promoting'),
    handler: (input, ctx) => startPromotion(input, ctx, false, deps),
  })
}

export function createBackPromoteUserStories(deps: Required<PipelineToolDeps>) {
  return defineTool({
    name: 'back_promote_user_stories',
    title: 'Back-promote user stories',
    description:
      'Starts a Back_Promotion of User_Stories into a lower pipeline stage where they are missing (see ' +
      'list_missing_stories), from the Production_Stage unless source is given. Merges, validates, deploys to the ' +
      "stage's org, and merges into its Environment_Branch. Returns an Agent_Job id; call wait_for_job. Cannot " +
      'target the Production_Stage. A merge conflict returns merge_conflict. Changes the Git_Repository, the Remote ' +
      "when one is set, metadata in the stage's org, and the Local_Database. Cannot start an Approval_Request.",
    group: 'pipeline',
    category: 'org-nonprod-write',
    needs: ['pipeline'],
    input: StartInput.extend({ source: StageName.optional().describe('The higher stage the stories come from; defaults to the Production_Stage') }),
    output: PromotionJobOutput,
    annotations: PROMOTE,
    targets: startTargets,
    categoryFor: promotionCategory,
    summarize: summarizePromotionJob('Back-promoting'),
    handler: (input, ctx) => startPromotion(input, ctx, true, deps),
  })
}

export function createRetryPromotion(deps: Required<PipelineToolDeps>) {
  return defineTool({
    name: 'retry_promotion',
    title: 'Retry promotion',
    description:
      'Resumes a Promotion blocked by a merge conflict after the conflict was resolved and committed on its ' +
      'Promotion_Branch: opens a new Pipeline_Run, merges the remaining Feature_Branches, and continues to ' +
      'validation and deploy. Returns an Agent_Job id; call wait_for_job. Into the Production_Stage it needs ' +
      'full-with-approval and creates an Approval_Request after a successful Check_Only_Validation. Changes the ' +
      "Git_Repository, the Remote when one is set, metadata in the stage's org, and the Local_Database. Can start an " +
      'Approval_Request.',
    group: 'pipeline',
    category: 'org-nonprod-write',
    needs: ['pipeline'],
    input: z.object({ project: ProjectLabel, promotionId: PromotionId }),
    output: PromotionJobOutput,
    annotations: PROMOTE,
    targets: (input) => [{ scope: 'promotion', project: input.project, id: input.promotionId }],
    categoryFor: promotionCategory,
    summarize: summarizePromotionJob('Retrying'),
    handler: async (input, ctx) => {
      const project = await findProject(ctx, input.project)
      if (!project.ok) return project
      const pipeline = await findPipeline(ctx, project.value)
      if (!pipeline.ok) return pipeline
      const runner = ctx.services.promotions
      if (!runner) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
      const proj = project.value
      const p = pipeline.value
      const promotion = await ctx.services.storage.promotions.get(proj.id, input.promotionId)
      if (!promotion) {
        return promotionFailureResult(proj, input.promotionId, { ok: false, reason: 'promotion_unknown', message: `Promotion ${input.promotionId} does not exist.` })
      }
      const envs = await envIndex(ctx, proj.mode)
      const dest = p.stages.find((s) => s.id === promotion.destStageId)
      const src = p.stages.find((s) => s.id === promotion.sourceStageId)
      if (!dest) return { ok: false, failure: invalidStage(proj.label, 'The promotion destination is no longer part of the pipeline.') }
      const meta: PromotionMeta = {
        project: proj,
        source: src ? stageRef(p, envs, src) : null,
        destination: stageRef(p, envs, dest),
        stories: promotion.storyIds,
      }
      const started = await ctx.services.jobs.start(
        { kind: 'promotion', links: { projectId: proj.id, promotionId: promotion.id }, ctx },
        async (job) => {
          const result = await runner.retry(proj.id, promotion.id)
          if (!result.ok) return promotionFailure(proj, promotion.id, result)
          await job.setLinks({ pipelineRunId: result.run.id })
          if (result.outcome === 'blocked') return conflictOutcome(proj, promotion.id, result.conflicts, 'conflict')
          if (result.outcome === 'diverged') {
            return promotionFailure(proj, promotion.id, {
              ok: false,
              reason: 'branches_diverged',
              message: `The local and Remote ${promotion.branch} diverged`,
              promotionId: promotion.id,
            })
          }
          return drivePromotion({ ctx, job, project: proj, promotionId: promotion.id }, deps)
        },
      )
      return promotionJobResult(ctx, started, meta)
    },
  })
}

function promotionFailureResult(
  project: LocalProject,
  promotionId: string,
  failure: Extract<ErrorSource, { from: 'promotion' }>['failure'],
): HandlerResult<never> {
  return { ok: false, failure: { from: 'promotion', failure, projectLabel: project.label, promotionId } }
}

// --- get_promotion -----------------------------------------------------------------------------

/** The newest run log lines returned; older ones are on the pipeline screen. */
export const PROMOTION_LOG_LINES = 100

const RunSummary = z.object({
  id: z.string(),
  status: RunStatus,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
})

export function createGetPromotion() {
  return defineTool({
    name: 'get_promotion',
    title: 'Get promotion',
    description:
      "Returns a Promotion: its state, source and destination stages, User_Stories, Promotion_Branch, deployment, who " +
      "started it, its latest Pipeline_Run's status (awaiting_approval while an Approval_Request is pending) with merge " +
      'results and the newest log lines, earlier runs, and the pending Approval_Request. Changes nothing. Cannot start ' +
      'an Approval_Request.',
    group: 'pipeline',
    category: 'read',
    needs: ['pipeline'],
    input: z.object({ project: ProjectLabel, promotionId: PromotionId }),
    output: z.object({
      project: z.string(),
      promotionId: z.string(),
      promotionRef: z.string(),
      state: PromotionStateSchema,
      isBackPromotion: z.boolean(),
      source: StageRefOut.nullable(),
      destination: StageRefOut.nullable(),
      stories: z.array(z.string()),
      branch: z.string(),
      deploymentId: z.string().nullable(),
      startedBy: z.union([
        z.object({ kind: z.literal('user') }),
        z.object({ kind: z.literal('agent'), client: z.string(), version: z.string() }),
      ]),
      run: RunSummary.extend({
        mergeResults: z.array(z.object({ storyId: z.string(), result: z.enum(['merged', 'conflict', 'already_contained']) })),
        validationResult: z.enum(['passed', 'failed']).nullable(),
        envMergeResult: z.enum(['merged', 'conflict']).nullable(),
        logs: z.array(z.object({ seq: z.number().int(), step: z.string(), level: z.enum(['info', 'warn', 'error']), message: z.string(), at: z.string() })),
      }).nullable(),
      earlierRuns: z.array(RunSummary),
      approval: ApprovalSummary.nullable(),
      nextAction: z.string().nullable(),
      address: z.string(),
    }),
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'promotion', project: input.project, id: input.promotionId }],
    truncatable: ['run.logs[].message'],
    summarize: (out) =>
      buildSummary({
        status: `Promotion ${out.promotionId} of ${out.stories.join(', ')} to ${out.destination ? stageName(out.destination) : 'a removed stage'}: ${out.state}${out.run ? `, run ${out.run.status}` : ''}`,
        nextAction: out.nextAction ?? undefined,
      }),
    handler: async (input, ctx) => {
      const project = await findProject(ctx, input.project)
      if (!project.ok) return project
      const proj = project.value
      const { storage, runs } = ctx.services
      const promotion = await storage.promotions.get(proj.id, input.promotionId)
      if (!promotion) {
        return promotionFailureResult(proj, input.promotionId, { ok: false, reason: 'promotion_unknown', message: `Promotion ${input.promotionId} does not exist.` })
      }
      const [pipeline, envs, history, pending, origin] = await Promise.all([
        storage.pipelines.get(proj.id),
        envIndex(ctx, proj.mode),
        runs.history(proj.id, promotion.id),
        pendingPromotionApprovals(storage, proj.id),
        startedBy(storage, 'promotion', promotion.id, proj.id),
      ])
      const stage = (id: string) => {
        const found = pipeline?.stages.find((s) => s.id === id)
        return pipeline && found ? stageRef(pipeline, envs, found) : null
      }
      const [latest, ...earlier] = history
      const detail = latest ? await runs.detail(proj.id, latest.id) : null
      const approval = await promotionApproval(ctx, promotion)
      const runStatus = latest ? deriveRunStatus(latest, promotion, pending) : null

      return {
        ok: true,
        related: { promotionId: promotion.id, ...(latest ? { pipelineRunId: latest.id } : {}), ...(approval ? { approvalId: approval.id } : {}) },
        value: {
          project: proj.label,
          promotionId: promotion.id,
          promotionRef: promotionRef(proj.id, promotion.id),
          state: promotion.state,
          isBackPromotion: promotion.isBackPromotion,
          source: stage(promotion.sourceStageId),
          destination: stage(promotion.destStageId),
          stories: promotion.storyIds,
          branch: promotion.branch,
          deploymentId: promotion.deploymentId,
          startedBy: origin,
          run: latest
            ? {
                id: latest.id,
                status: runStatus ?? latest.status,
                startedAt: latest.startedAt,
                finishedAt: latest.finishedAt,
                mergeResults: latest.mergeResults,
                validationResult: latest.validationResult,
                envMergeResult: latest.envMergeResult,
                logs: (detail?.logs ?? []).slice(-PROMOTION_LOG_LINES).map((line) => ({
                  seq: line.seq,
                  step: line.step,
                  level: line.level,
                  message: line.message,
                  at: line.at,
                })),
              }
            : null,
          earlierRuns: earlier.map((run) => ({ id: run.id, status: deriveRunStatus(run, promotion, pending), startedAt: run.startedAt, finishedAt: run.finishedAt })),
          approval: approval ? approvalSummary(approval) : null,
          nextAction: promotionNextAction(promotion, runStatus, approval),
          address: addresses().promotion(proj.id, promotion.id),
        },
      }
    },
  })
}

/** The newest Approval_Request bound to this promotion, re-checked by the approval service. */
async function promotionApproval(ctx: ToolContext, promotion: Promotion): Promise<ApprovalRequest | null> {
  if (!promotion.deploymentId) return null
  const bound = (await ctx.services.approvals.list({ deploymentId: promotion.deploymentId })).filter(
    (a) => a.kind === 'promotion' && a.binding.promotion?.projectId === promotion.projectId && a.binding.promotion.promotionId === promotion.id,
  )
  return bound.sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : a.requestedAt > b.requestedAt ? -1 : 0))[0] ?? null
}

function promotionNextAction(promotion: Promotion, runStatus: string | null, approval: ApprovalRequest | null): string | null {
  if (runStatus === 'awaiting_approval' && approval) return `ask the user to approve in OpenDeployer at ${addresses().approval(approval.id)}`
  switch (promotion.state) {
    case 'conflict':
    case 'blocked_merge':
      return 'resolve the conflict on the Promotion_Branch, commit, then call retry_promotion'
    case 'completed':
    case 'failed':
    case 'canceled':
      return null
    default:
      return 'call wait_for_job on the promotion job, or get_promotion again later'
  }
}

// --- Catalog ---------------------------------------------------------------------------------

/** The seven pipeline tools. Tests pass a short poll interval. */
export function createPipelineTools(deps: PipelineToolDeps = {}): AnyToolDefinition[] {
  const resolved: Required<PipelineToolDeps> = { pollMs: deps.pollMs ?? PROMOTION_POLL_MS, sleep: deps.sleep ?? timerSleep }
  return [
    createListPipelines(),
    createGetPipeline(),
    createListMissingStories(),
    createPromoteUserStories(resolved),
    createBackPromoteUserStories(resolved),
    createRetryPromotion(resolved),
    createGetPromotion(),
  ]
}

export const pipelineTools: AnyToolDefinition[] = createPipelineTools()
