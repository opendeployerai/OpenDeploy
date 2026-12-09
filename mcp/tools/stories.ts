// User_Story tools: list_user_stories ... commit_to_user_story (R14.1 to R14.3).
//
// All four call the LPVC story service (`lib/pipeline/stories.ts`), the same
// service the Stories screen and the Deployment_Assistant use, so the title,
// pipeline, Main_Branch, identity, and deleted-component rules are identical
// (R14.2, R14.3, R9.7). They declare `needs: ['pipeline']`: while that area is
// missing the pipeline answers `not_available` before a handler runs (R17.5).
//
// Stories are named by `{ project, storyId }` because story ids are sequenced
// per project. A project at the Agent_Access_Level `off` is answered as
// unknown by the pipeline (R6.7). `create_user_story` records the calling
// Client_Identity in `agent_origins` (R25.5), and every story output carries
// `startedBy`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import type { LocalProject } from '@/lib/projects/types'
import { currentStage, isPresent, orderedStages, stageDisplayValue, statusFor } from '@/lib/pipeline/status'
import { promotionsAwaitingApproval } from '@/lib/pipeline/runs'
import type { Pipeline, PipelineStage, StoryStageStatus, UserStory } from '@/lib/pipeline/types'
import { featureBranchName } from '@/lib/git/refs'
import type { Storage } from '@/lib/storage/types'
import { addresses } from '../addresses'
import type { ErrorSource } from '../errors'
import { recordStoryOrigin, startedBy, startedByMap, type StartedBy } from '../origins'
import { buildSummary, cursorFailure, hashFilters, paginate } from '../results'
import { PageInput } from '../schema'
import type { McpServices } from '../services'
import { type AnyToolDefinition, defineTool, type HandlerResult } from '../tool'
import { findProject, StartedBySchema } from './project-lookup'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

const ProjectLabel = z.string().min(1).max(200).describe('The Local_Project label, from list_projects')
const StoryId = z.string().min(1).max(64).describe('The User_Story id, such as US-0001, from list_user_stories')

/** A Pipeline_Stage as story outputs name it. */
const StageRef = z.object({
  stageId: z.string(),
  /** The stage's Environment label; null when the Environment was removed. */
  environment: z.string().nullable(),
  branch: z.string(),
})

const StoryItem = z.object({
  storyId: z.string(),
  title: z.string(),
  featureBranch: z.string(),
  startStage: StageRef.nullable(),
  /** The last stage, in pipeline order, where the story is present; null without a pipeline. */
  currentStage: StageRef.nullable(),
  changeCount: z.number().int().min(0),
  createdAt: z.string(),
  startedBy: StartedBySchema,
})

type StoryItemOut = z.infer<typeof StoryItem>
type StageRefOut = z.infer<typeof StageRef>

/** The pipeline, its stages' Environment labels, and the stage statuses of a project. */
type StoryContext = {
  pipeline: Pipeline | null
  statuses: StoryStageStatus[]
  envLabels: Map<string, string>
}

async function loadStoryContext(storage: Storage, project: Pick<LocalProject, 'id' | 'mode'>): Promise<StoryContext> {
  const projectId = project.id
  const [pipeline, statuses, environments] = await Promise.all([
    storage.pipelines.get(projectId),
    storage.storyStageStatuses.forProject(projectId),
    storage.environments.list(),
  ])
  const envLabels = new Map(environments.filter((env) => env.mode === project.mode && env.removedAt === null).map((env) => [env.id, env.label] as const))
  return { pipeline, statuses, envLabels }
}

function stageRef(stage: PipelineStage, envLabels: Map<string, string>): StageRefOut {
  return { stageId: stage.id, environment: envLabels.get(stage.environmentId) ?? null, branch: stage.envBranch }
}

function toStoryItem(story: UserStory, context: StoryContext, origin: StartedBy): StoryItemOut {
  const { pipeline, statuses, envLabels } = context
  const stages = pipeline && pipeline.stages.length > 0 ? orderedStages(pipeline) : []
  const start = stages.find((stage) => stage.id === story.startStageId)
  return {
    storyId: story.id,
    title: story.title,
    featureBranch: featureBranchName(story.id),
    startStage: start ? stageRef(start, envLabels) : null,
    currentStage: pipeline && stages.length > 0 ? stageRef(currentStage(pipeline, statuses, story), envLabels) : null,
    changeCount: story.changeList.length,
    createdAt: story.createdAt,
    startedBy: origin,
  }
}

/** The story service; the pipeline's `needs` check means it is wired whenever a handler runs. */
function storiesOf(services: McpServices): NonNullable<McpServices['stories']> | ErrorSource {
  return services.stories ?? { from: 'unavailable', area: 'pipeline' }
}

function isFailure(value: unknown): value is ErrorSource {
  return typeof value === 'object' && value !== null && 'from' in value
}

const storyNotFound = (storyId: string): ErrorSource => ({
  from: 'lookup',
  failure: { code: 'not_found', errorCode: 'not_found', scope: 'story', label: storyId },
})

// --- list_user_stories -------------------------------------------------------

const TOOL_LIST_STORIES = 'list_user_stories'

export const listUserStories = defineTool({
  name: TOOL_LIST_STORIES,
  title: 'List user stories',
  description:
    "Lists a Local_Project's User_Stories in id order: id, title, Feature_Branch, start and current pipeline " +
    'stage, number of committed components, and who created it (the Local_User or an Agent). Paginated: pass ' +
    'nextCursor back as cursor. Changes nothing. Cannot start an Approval_Request.',
  group: 'story',
  category: 'read',
  needs: ['pipeline'],
  input: PageInput.extend({ project: ProjectLabel }),
  output: z.object({
    project: z.string(),
    items: z.array(StoryItem),
    nextCursor: z.string().nullable(),
    total: z.number().int().optional(),
    pageShortened: z.boolean().optional(),
    address: z.string(),
  }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'project', label: input.project }],
  summarize: (out) => {
    const total = out.total ?? out.items.length
    if (total === 0) {
      return buildSummary({ status: `No user stories in ${out.project}`, nextAction: 'call create_user_story to start one' })
    }
    return buildSummary({
      status: `${total} user stor${total === 1 ? 'y' : 'ies'} in ${out.project}; showing ${out.items.length}`,
      nextAction: out.nextCursor
        ? 'call list_user_stories with cursor set to nextCursor for more'
        : 'call get_user_story for the stage status of one story',
      detail: out.items.map((item) => `${item.storyId} ${item.title} (${item.currentStage?.environment ?? item.currentStage?.branch ?? 'no stage'})`).join('; '),
    })
  },
  handler: async (input, ctx) => {
    const { storage } = ctx.services
    const stories = storiesOf(ctx.services)
    if (isFailure(stories)) return { ok: false, failure: stories }
    const found = await findProject(ctx.services, input.project)
    if (!found.ok) return { ok: false, failure: found.failure }
    const project = found.project

    const all = [...(await stories.list(project.id))].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const paged = paginate(all, (story) => story.id, { cursor: input.cursor, limit: input.limit }, {
      tool: TOOL_LIST_STORIES,
      filterHash: hashFilters({ project: project.id }),
    })
    if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_LIST_STORIES) } }

    const pageItems = paged.page.items
    const [context, origins] = await Promise.all([
      loadStoryContext(storage, project),
      startedByMap(storage, 'story', pageItems.map((story) => story.id), project.id),
    ])
    return {
      ok: true,
      value: {
        project: project.label,
        items: pageItems.map((story) => toStoryItem(story, context, origins.get(story.id) ?? { kind: 'user' })),
        nextCursor: paged.page.nextCursor,
        total: paged.page.total,
        address: addresses().stories(project.id),
      },
    }
  },
})

// --- get_user_story ----------------------------------------------------------

const StageStatusItem = StageRef.extend({
  /** 0-based pipeline position. */
  position: z.number().int().min(0),
  /** Story_Stage_Status; `awaiting_approval` while the stage's Promotion waits for approval. */
  status: z.enum(['not_present', 'in_promotion', 'deployed', 'awaiting_approval']),
  /** True for the start stage and for stages where the story is deployed. */
  present: z.boolean(),
  promotionId: z.string().nullable(),
})

export const getUserStory = defineTool({
  name: 'get_user_story',
  title: 'Get user story',
  description:
    'Returns one User_Story: title, Feature_Branch, committed components, who created it, and its ' +
    'Story_Stage_Status in every pipeline stage in order. Changes nothing. Cannot start an Approval_Request.',
  group: 'story',
  category: 'read',
  needs: ['pipeline'],
  input: z.object({ project: ProjectLabel, storyId: StoryId }),
  output: StoryItem.extend({
    project: z.string(),
    changeList: z.array(z.string()),
    stages: z.array(StageStatusItem),
    address: z.string(),
  }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'story', project: input.project, id: input.storyId }],
  truncatable: ['changeList'],
  summarize: (out) => {
    const where = out.currentStage ? (out.currentStage.environment ?? out.currentStage.branch) : 'no pipeline stage'
    const inFlight = out.stages.filter((stage) => stage.status === 'in_promotion' || stage.status === 'awaiting_approval')
    return buildSummary({
      status: `${out.storyId} "${out.title}" is at ${where} with ${out.changeCount} component${out.changeCount === 1 ? '' : 's'}`,
      nextAction:
        out.changeCount === 0
          ? 'call commit_to_user_story to add components'
          : inFlight.length > 0
            ? 'call get_promotion or wait_for_job for the Promotion in progress'
            : 'call list_missing_stories or promote_user_stories to move it to the next stage',
      detail: out.stages.map((stage) => `${stage.environment ?? stage.branch}: ${stage.status}`).join('; '),
    })
  },
  handler: async (input, ctx) => {
    const { storage } = ctx.services
    if (!ctx.services.stories) return { ok: false, failure: { from: 'unavailable', area: 'pipeline' } }
    const found = await findProject(ctx.services, input.project)
    if (!found.ok) return { ok: false, failure: found.failure }
    const project = found.project

    const story = await storage.userStories.get(project.id, input.storyId)
    if (!story) return { ok: false, failure: storyNotFound(input.storyId) }

    const [context, origin, awaiting] = await Promise.all([
      loadStoryContext(storage, project),
      startedBy(storage, 'story', story.id, project.id),
      promotionsAwaitingApproval(storage, project.id),
    ])
    const stages = context.pipeline ? orderedStages(context.pipeline) : []
    return {
      ok: true,
      related: { storyId: story.id },
      value: {
        ...toStoryItem(story, context, origin),
        project: project.label,
        changeList: [...story.changeList].sort(),
        stages: stages.map((stage) => {
          const status = statusFor(context.statuses, story.id, stage.id)
          return {
            ...stageRef(stage, context.envLabels),
            position: stage.position,
            status: stageDisplayValue(status, awaiting),
            present: isPresent(story, stage.id, context.statuses),
            promotionId: status.promotionId,
          }
        }),
        address: addresses().stories(project.id),
      },
    }
  },
})

// --- create_user_story -------------------------------------------------------

export const createUserStory = defineTool({
  name: 'create_user_story',
  title: 'Create user story',
  description:
    'Creates a User_Story in a Local_Project with a Pipeline: allocates the next US-NNNN id and creates its ' +
    'Feature_Branch feature/<id> from the Main_Branch tip, without switching the checkout. The start stage ' +
    'defaults to the first pipeline stage. Changes the local repository only (no push, no org). Cannot start ' +
    'an Approval_Request.',
  group: 'story',
  category: 'write-local',
  needs: ['pipeline'],
  input: z.object({
    project: ProjectLabel,
    title: z.string().max(200).describe('1 to 80 characters after trimming'),
    stage: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('The starting stage, by stage id, Environment_Branch, or Environment label; defaults to the first stage'),
  }),
  output: z.object({
    project: z.string(),
    storyId: z.string(),
    title: z.string(),
    featureBranch: z.string(),
    startStage: StageRef.nullable(),
    startedBy: StartedBySchema,
    address: z.string(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  targets: (input) => [{ scope: 'project', label: input.project }],
  summarize: (out) =>
    buildSummary({
      status: `Created ${out.storyId} "${out.title}" on ${out.featureBranch}`,
      nextAction: 'change files, then call commit_to_user_story with the component ids',
    }),
  handler: async (input, ctx) => {
    const { storage } = ctx.services
    const stories = storiesOf(ctx.services)
    if (isFailure(stories)) return { ok: false, failure: stories }
    const found = await findProject(ctx.services, input.project)
    if (!found.ok) return { ok: false, failure: found.failure }
    const project = found.project

    const before = await loadStoryContext(storage, project)
    const startStageId = input.stage === undefined ? undefined : resolveStage(before, input.stage)
    const created = await stories.create({ projectId: project.id, title: input.title, ...(startStageId ? { startStageId } : {}) })
    if (!created.ok) return { ok: false, failure: { from: 'story', failure: created, projectLabel: project.label } }

    const story = created.story
    await recordStoryOrigin(ctx, project.id, story.id)
    const origin = await startedBy(storage, 'story', story.id, project.id)
    const item = toStoryItem(story, before, origin)
    return {
      ok: true,
      related: { storyId: story.id },
      value: {
        project: project.label,
        storyId: story.id,
        title: story.title,
        featureBranch: item.featureBranch,
        startStage: item.startStage,
        startedBy: origin,
        address: addresses().stories(project.id),
      },
    }
  },
})

/** A stage id for `stage`; an unmatched name is passed through so the service answers `invalid_stage`. */
function resolveStage(context: StoryContext, stage: string): string {
  const stages = context.pipeline ? orderedStages(context.pipeline) : []
  const match =
    stages.find((s) => s.id === stage) ??
    stages.find((s) => s.envBranch === stage) ??
    stages.find((s) => context.envLabels.get(s.environmentId) === stage)
  return match?.id ?? stage
}

// --- commit_to_user_story ----------------------------------------------------

const CommitInput = z.object({
  project: ProjectLabel,
  storyId: StoryId,
  changes: z
    .array(z.string().min(1).max(400))
    .min(1)
    .max(500)
    .describe('Component ids as Type:FullName: Local_Change ids from list_local_changes, or Change ids from list_changes when environment is set'),
  environment: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('The Environment label the Change ids come from; their files are retrieved into the Feature_Branch first. Omit for Local_Change ids.'),
  message: z.string().min(1).max(2000).describe('Commit message; the story id is added at the start when missing'),
})

const CommitOutput = z.object({
  project: z.string(),
  storyId: z.string(),
  branch: z.string(),
  commit: z.string(),
  /** The component ids this commit added to the story. */
  committed: z.array(z.string()),
  /** The story's whole change list after the commit. */
  changeList: z.array(z.string()),
  push: z.object({
    status: z.enum(['pushed', 'no_remote', 'failed']),
    remote: z.string().nullable(),
    message: z.string().nullable(),
  }),
  address: z.string(),
})

export const commitToUserStory = defineTool({
  name: 'commit_to_user_story',
  title: 'Commit to user story',
  description:
    "Commits components to a User_Story's Feature_Branch: switches the checkout to feature/<id> (never " +
    'forcing), commits only the selected components with a message starting with the story id, adds them to ' +
    "the story's change list, and pushes the branch when a Remote is set. Pass Local_Change ids, or Change ids " +
    'with environment to retrieve them from that org first. Deleted components are refused. Changes the local ' +
    'repository and may push to the Remote; reads the org only. Cannot start an Approval_Request.',
  group: 'story',
  category: 'write-local',
  needs: ['pipeline'],
  input: CommitInput,
  output: CommitOutput,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  targets: (input) => [
    { scope: 'story', project: input.project, id: input.storyId },
    ...(input.environment ? [{ scope: 'environment' as const, label: input.environment, role: 'read' as const }] : []),
  ],
  truncatable: ['changeList'],
  summarize: (out) => {
    const pushNote =
      out.push.status === 'pushed'
        ? ` and pushed to ${out.push.remote}`
        : out.push.status === 'failed'
          ? `; the push failed: ${out.push.message ?? 'unknown error'}`
          : ''
    return buildSummary({
      status: `Committed ${out.committed.length} component${out.committed.length === 1 ? '' : 's'} to ${out.branch} (${out.commit.slice(0, 12)})${pushNote}`,
      nextAction: out.push.status === 'failed' ? 'call push_branch after fixing the Remote' : 'call promote_user_stories when the story is ready',
      detail: out.committed.join(', '),
    })
  },
  handler: async (input, ctx): Promise<HandlerResult<z.infer<typeof CommitOutput>>> => {
    const stories = storiesOf(ctx.services)
    if (isFailure(stories)) return { ok: false, failure: stories }
    const found = await findProject(ctx.services, input.project)
    if (!found.ok) return { ok: false, failure: found.failure }
    const project = found.project
    const related = { storyId: input.storyId }

    let result
    if (input.environment === undefined) {
      result = await stories.commitLocal({ projectId: project.id, storyId: input.storyId, componentIds: input.changes, message: input.message })
    } else {
      const env = await findEnvironment(ctx.services, input.environment)
      if (!env) {
        return {
          ok: false,
          related,
          failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: input.environment } },
        }
      }
      // R9.7: refuse deleted Changes before any Git or org work.
      const deleted = await deletedOrgChanges(ctx.services, env.id, input.changes)
      if (deleted.length > 0) {
        return {
          ok: false,
          related,
          failure: {
            from: 'story',
            projectLabel: project.label,
            storyId: input.storyId,
            failure: {
              ok: false,
              reason: 'deleted_selected',
              ids: deleted,
              message: `Deleting components is out of scope for user stories, so these deleted Changes cannot be committed: ${deleted.join(', ')}.`,
            },
          },
        }
      }
      result = await stories.commitFromOrg({
        projectId: project.id,
        storyId: input.storyId,
        sourceEnvId: env.id,
        changeIds: input.changes,
        message: input.message,
      })
    }
    if (!result.ok) {
      return { ok: false, related, failure: { from: 'story', failure: result, projectLabel: project.label, storyId: input.storyId } }
    }
    return { ok: true, related, value: commitValue(project, input.storyId, result) }
  },
})

type CommitSuccess = Extract<Awaited<ReturnType<NonNullable<McpServices['stories']>['commitLocal']>>, { ok: true }>

function commitValue(project: LocalProject, storyId: string, result: CommitSuccess): z.infer<typeof CommitOutput> {
  const push = result.push
  return {
    project: project.label,
    storyId,
    branch: result.branch,
    commit: result.sha,
    committed: result.committed,
    changeList: [...result.story.changeList].sort(),
    push: {
      status: push.status,
      remote: push.status === 'pushed' ? push.remote : null,
      message: push.status === 'failed' ? push.message : null,
    },
    address: addresses().stories(project.id),
  }
}

async function findEnvironment(services: McpServices, label: string): Promise<{ id: string; label: string } | null> {
  const environments = await services.registry.listEnvironments()
  return environments.find((env) => env.label === label) ?? environments.find((env) => env.id === label) ?? null
}

/** The selected ids the Change_Finder lists as deleted in the source org, sorted. */
async function deletedOrgChanges(services: McpServices, envId: string, ids: readonly string[]): Promise<string[]> {
  const listing = await services.finder.listChanges(envId, {})
  const wanted = new Set(ids)
  return [...new Set(listing.changes.filter((change) => wanted.has(change.id) && change.kind === 'deleted').map((change) => change.id))].sort()
}

export const storyTools: AnyToolDefinition[] = [listUserStories, getUserStory, createUserStory, commitToUserStory]
