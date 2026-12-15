/**
 * Promotion_Runner (design "The promotion state machine", R14, R15, R20, R21, R23).
 *
 * A Promotion is a persisted state machine; the runner advances it one legal
 * transition at a time and stores the state after every step. This file holds
 * promotion start and the Feature_Branch merges, validation, deploy and the
 * Environment_Branch merge, and retry and resume after a conflict or a
 * restart (R21.3-R21.7). Back-promotion (12.10) extends the same factory. All
 * of it reuses `PROMOTION_TRANSITIONS`/`advance` for state changes,
 * `mergeFeatureBranches` for the merge loop (it skips a Feature_Branch that is
 * already an ancestor of the Promotion_Branch, which is what a retry needs),
 * and the Promotion_Worktree manager for the checkout.
 *
 * Retry and resume. `retry` opens a new Pipeline_Run for a promotion paused in
 * `conflict`, fast-forwards the Promotion_Branch from its Remote copy when one
 * exists (blocked when the two diverged), recreates the worktree at the branch
 * tip, merges only the Feature_Branches that are not yet ancestors, and goes on
 * to validation. `resumeAll` runs at server start and re-drives every promotion
 * that was in the middle of a step.
 *
 * Where work runs. Every Git step runs in the Promotion_Worktree under
 * `<dataDir>/worktrees/<projectId>/<promotionId>`, never in the Local_User's
 * checkout, so the user's current branch is not touched (R14.12). The user's
 * checkout is only read: it must be clean before a promotion starts (R14.10).
 *
 * Locking. `start` holds the Project_Lock for its whole duration (R14.11), so a
 * concurrent Git action or promotion gets `project_busy`. The active-promotion
 * rule (one promotion outside a final state per project) is checked before the
 * promotion is created, and the storage constraint backs it up.
 *
 * Expected failures are typed results, never throws.
 */

import { notifyDeploymentChanged } from '@/lib/approvals/hooks'
import { getDeploymentService, type DeploymentService } from '@/lib/deployments/service'
import { featureBranchName } from '@/lib/git/refs'
import { fetch as gitFetch, listRemotes, push as gitPush, readStatus } from '@/lib/git/repo'
import { runGit, type GitRunResult } from '@/lib/git/runner'
import { DEFAULT_REMOTE_NAME } from '@/lib/git/vc-mode'
import { getProjectLock, type ProjectBusy, type ProjectLock } from '@/lib/projects/lock'
import type { LocalProject } from '@/lib/projects/types'
import { getOrgGateway, type OrgGateway } from '@/lib/salesforce'
import { getStorage, StorageConstraintError, type Deployment, type Storage, type TestLevel } from '@/lib/storage'
import { higherStages, lowerStages } from './graph'
import { gitAncestry, missingStories, type AncestryPredicate } from './missing'
import { getPipelineService, type PipelineService } from './pipelines'
import { createRunRecorder, type RunRecorder } from './runs'
import { createStageStatusService, currentStage, isPresent, orderedStages, type StageStatusService } from './status'
import {
  INACTIVE_PROMOTION_STATES,
  type MergeResult,
  type Pipeline,
  type PipelineRun,
  type Promotion,
  type PromotionState,
  type UserStory,
} from './types'
import { createWorktreeManager, parseWorktreeList, type Worktree, type WorktreeManager } from './worktree'

export type { Promotion, PromotionState } from './types'

/* ------------------------------------------------------------ state machine */

/**
 * Legal transitions (design diagram), plus these edges the diagram leaves implicit:
 *
 * - `created`, `branch_created`, `merging` -> `failed`: the runner itself cannot
 *   do its work (Git or storage error while setting up or merging).
 * - `merged`, `validated`, `awaiting_confirmation` -> `failed`: the deployment
 *   could not be created or started (validation or deploy never began), or the
 *   run gate refused a start that cannot be fixed.
 * - `conflict`, `merged`, `validated`, `awaiting_confirmation` -> `canceled`: the
 *   user abandons a promotion that is paused, so it stops holding the project's
 *   one active-promotion slot (R14.11). `validating` and `deploying` already
 *   have it in the diagram.
 *
 * Merge safety (Property 23): the only edge into `merging_env` is from
 * `deployed`, and the only edge into `deployed` is from `deploying`, so the
 * Environment_Branch merge never happens unless the deploy succeeded (R14.6),
 * and `failed`, `canceled` and `blocked_merge` have no way back to it (R14.7).
 */
export const PROMOTION_TRANSITIONS: Readonly<Record<PromotionState, readonly PromotionState[]>> = {
  created: ['branch_created', 'canceled', 'failed'],
  branch_created: ['merging', 'failed'],
  merging: ['conflict', 'merged', 'canceled', 'failed'],
  conflict: ['merging', 'canceled'],
  merged: ['validating', 'canceled', 'failed'],
  validating: ['validated', 'failed', 'canceled'],
  validated: ['awaiting_confirmation', 'deploying', 'canceled', 'failed'],
  awaiting_confirmation: ['deploying', 'canceled', 'failed'],
  deploying: ['deployed', 'failed', 'canceled'],
  deployed: ['merging_env'],
  merging_env: ['pushing', 'blocked_merge'],
  pushing: ['completed'],
  completed: [],
  failed: [],
  blocked_merge: [],
  canceled: [],
}

/**
 * States after which a pending Approval_Request of the promotion's deployment
 * is re-checked (design "Detecting invalidation on every state change"):
 * `merging`, `conflict`, `canceled`, and `failed`, and `merged`, which follows
 * the Feature_Branch merges that move the Promotion_Branch head.
 */
const APPROVAL_RECHECK_STATES: ReadonlySet<PromotionState> = new Set<PromotionState>([
  'merging',
  'conflict',
  'merged',
  'canceled',
  'failed',
])

export function isLegalTransition(from: PromotionState, to: PromotionState): boolean {
  return PROMOTION_TRANSITIONS[from].includes(to)
}

/* -------------------------------------------------------------------- types */

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type StartPromotionInput = {
  projectId: string
  sourceStageId: string
  /**
   * A forward promotion goes to the source stage's Destination_Stage
   * (pipeline-project-ux-and-org-tracking R2.7); omit it to use that stage,
   * or pass it and any other stage is refused. Required for a back-promotion.
   */
  destStageId?: string
  storyIds: string[]
  /** Destination is a Lower_Stage (R22, implemented in 12.10). */
  backPromotion?: boolean
}

export type StartFailureReason =
  | 'no_stories'
  | 'project_unknown'
  | 'vc_off'
  | 'no_pipeline'
  | 'invalid_stage'
  | 'story_unknown'
  | 'story_empty' // R19.11
  | 'story_not_in_source' // R14.1
  | 'story_already_present' // R22.3: back-promotion into a stage that has the story
  | 'story_not_missing' // R22.1/R22.2: not Git-confirmed in a Higher_Stage
  | 'stage_not_runnable' // R13.8, R13.11
  | 'promotion_active' // R14.11
  | 'dirty_tree' // R14.10
  | 'feature_branch_missing'

export type StartFailure =
  | (Fail<StartFailureReason> & { storyId?: string; stageId?: string })
  /** A Git or storage step failed after the promotion was created; the promotion is `failed`. */
  | (Fail<'run_failed'> & { promotionId: string })
  | ProjectBusy

/** What happened to the Promotion_Branch push after the Feature_Branch merges (R14.9). */
export type PromotionPushOutcome =
  | { status: 'pushed'; remote: string }
  | { status: 'no_remote' }
  | { status: 'failed'; message: string }

export type PromotionConflict = { storyId: string; files: string[] }

export type StartPromotionResult =
  | {
      ok: true
      promotion: Promotion
      run: PipelineRun
      /** `merged`: every Feature_Branch is in the Promotion_Branch. `blocked`: a merge conflicted (R21.2). */
      outcome: 'merged' | 'blocked'
      /** The conflicting story and files when `outcome` is `blocked`. */
      conflicts: PromotionConflict[]
      /** Absent when blocked: the branch is pushed only after every merge succeeded. */
      push: PromotionPushOutcome | null
    }
  | StartFailure

export type StepFailureReason = 'project_unknown' | 'promotion_unknown' | 'wrong_state'

/**
 * Result of `validate`, `sync`, `confirm` and `cancel`. `ok: true` carries the
 * promotion and run as they are after the step; a promotion that ended `failed`
 * or `canceled` is still `ok: true`, so read `promotion.state`.
 */
export type PromotionStepResult =
  | { ok: true; promotion: Promotion; run: PipelineRun }
  | (Fail<StepFailureReason> & { state?: PromotionState })
  | ProjectBusy

export type ConfirmResult =
  | PromotionStepResult
  /** The typed label did not match the destination's label (R14.5); the promotion stays `awaiting_confirmation`. */
  | Fail<'confirmation_mismatch'>
  /** The run gate refused the deploy for another fixable reason (for example, the target is busy); the state is unchanged. */
  | Fail<'start_blocked'>

export type ValidatePromotionOptions = { testLevel?: TestLevel }

export type RetryResult =
  | {
      ok: true
      promotion: Promotion
      /** The new Pipeline_Run this retry opened (R21.3). */
      run: PipelineRun
      /**
       * `continued`: every Feature_Branch is contained and the promotion went on to validation (read `promotion.state`).
       * `blocked`: a merge conflicted again. `diverged`: the local and Remote Promotion_Branch diverged (R21.7).
       * Both leave the promotion in `conflict` and the run `blocked`.
       */
      outcome: 'continued' | 'blocked' | 'diverged'
      conflicts: PromotionConflict[]
    }
  | (Fail<StepFailureReason> & { state?: PromotionState })
  /** A Git or storage step failed; the promotion is `failed`. */
  | (Fail<'run_failed'> & { promotionId: string })
  | ProjectBusy

export interface PromotionRunner {
  /**
   * Creates the Promotion and its first Pipeline_Run, creates the worktree and
   * Promotion_Branch, merges each Feature_Branch, and pauses at `merged` or
   * `conflict` (R14.1–R14.3, R14.9–R14.11, R21.1, R21.2).
   */
  start(input: StartPromotionInput): Promise<StartPromotionResult>
  /**
   * `merged` -> `validating`: creates the `promotion` deployment (the union of
   * the stories' change lists, copied from the worktree, targeting the
   * destination stage's Environment), saves and queues it, and starts its
   * Check_Only_Validation (R14.4, R14.5). The Job_Monitor records the result;
   * call `sync` to advance.
   */
  validate(projectId: string, promotionId: string, options?: ValidatePromotionOptions): Promise<PromotionStepResult>
  /**
   * Advances a promotion from the stored result of its validation or deploy
   * job, as far as it can go without waiting: `validating` -> `validated` ->
   * `awaiting_confirmation` (production) or `deploying`; `deploying` ->
   * `deployed` -> Environment_Branch merge -> `pushing` -> `completed`, or to
   * `failed`, `canceled` or `blocked_merge`. Safe to call repeatedly.
   */
  sync(projectId: string, promotionId: string): Promise<PromotionStepResult>
  /** `awaiting_confirmation` -> `deploying` with the typed destination label; quick deploy when eligible (R14.5). */
  confirm(projectId: string, promotionId: string, typedLabel: string): Promise<ConfirmResult>
  /**
   * Cancels a paused promotion at once. For `validating` it cancels the
   * validation job; for `deploying` it requests cancellation of the Deploy_Job
   * and the promotion becomes `canceled` at the next `sync` that sees the job
   * canceled. The Environment_Branch is never changed (R14.7).
   */
  cancel(projectId: string, promotionId: string): Promise<PromotionStepResult>
  /**
   * Ends a promotion waiting at `awaiting_confirmation` as `failed`, with
   * `message` as its Pipeline_Run's reason (for example "rejected by the
   * Local_User", mcp-server R7.11). Like `cancel`, the stories return to their
   * prior status and the worktree goes; the deployment is not touched, so it
   * stays `queued`.
   */
  failRun(projectId: string, promotionId: string, message: string): Promise<PromotionStepResult>
  /**
   * Resumes a promotion paused in `conflict` after the user resolved it on the
   * Promotion_Branch (R21.3-R21.7). Opens a new run, then runs the steps in the
   * module header and continues to validation.
   */
  retry(projectId: string, promotionId: string, options?: ValidatePromotionOptions): Promise<RetryResult>
  /**
   * Re-attaches to every promotion outside a final state at server start and
   * advances it from its stored state. A promotion interrupted in `merging`
   * repeats its merges (contained branches are skipped); one interrupted
   * before its branch existed is failed; one waiting on a job or on the user
   * (`conflict`, `merged`, `awaiting_confirmation`, `blocked_merge`) is left
   * alone. Never throws: a problem with one promotion is reported through `warn`.
   */
  resumeAll(): Promise<void>
}

export type PromotionRunnerDeps = {
  /** Deployment service used for the `promotion` deployment. Defaults to the process-wide one. */
  deployments?: () => DeploymentService
  /** Used only to cancel a running validation job. Defaults to the process-wide gateway. */
  gateway?: () => Promise<OrgGateway>
  storage?: () => Storage
  lock?: () => ProjectLock
  worktrees?: () => WorktreeManager
  runs?: () => RunRecorder
  statuses?: () => StageStatusService
  pipelines?: () => PipelineService
  /** Builds the ancestry check used to skip contained Feature_Branches. Defaults to `gitAncestry`. */
  ancestry?: (cwd: string) => AncestryPredicate
  /** Receives non-fatal problems during `resumeAll`. */
  warn?: (message: string, error?: unknown) => void
}

/** The services and records one promotion step works with. Shared by start, retry and resume. */
export type PromotionContext = {
  project: LocalProject
  promotion: Promotion
  run: PipelineRun
  worktree: Worktree
}

/* ------------------------------------------------------------------ helpers */

const fail = <R extends string>(reason: R, message: string): Fail<R> => ({ ok: false, reason, message })

function git(cwd: string, args: string[]): Promise<GitRunResult> {
  return runGit({ args, cwd, class: 'local' })
}

function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function describeGit(res: Extract<GitRunResult, { ok: false }>): string {
  return res.error.message.trim() || 'The Git command failed.'
}

const heads = (branch: string) => `refs/heads/${branch}`

/** Files git lists as unmerged, from `git diff --name-only --diff-filter=U`. */
async function conflictingFiles(dir: string): Promise<string[]> {
  const res = await git(dir, ['diff', '--name-only', '--diff-filter=U'])
  if (!res.ok) return []
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort()
}

export type MergeLoopResult =
  | { kind: 'merged' }
  | { kind: 'conflict'; storyId: string; files: string[] }
  | { kind: 'error'; storyId: string; message: string }

/**
 * Merges each story's Feature_Branch into the Promotion_Branch checked out in
 * `worktree`, one at a time in story id order, with `git merge --no-ff` and a
 * message naming the story and the promotion (R14.3, R20.1, R20.3). A branch
 * that is already an ancestor is recorded `already_contained` and skipped
 * (R21.5). A conflict is aborted with `git merge --abort`, keeping the merges
 * that succeeded, and stops the loop (R21.1). Each result is recorded on the run.
 */
export async function mergeFeatureBranches(args: {
  promotion: Promotion
  run: PipelineRun
  worktree: Worktree
  runs: RunRecorder
  ancestry: AncestryPredicate
}): Promise<MergeLoopResult> {
  const { promotion, run, worktree, runs, ancestry } = args
  const record = (storyId: string, result: MergeResult['result']) => runs.recordMerge(run.id, { storyId, result })

  for (const storyId of [...promotion.storyIds].sort(byId)) {
    const feature = featureBranchName(storyId)
    let contained: boolean
    try {
      contained = await ancestry(heads(feature), heads(promotion.branch))
    } catch (error) {
      return { kind: 'error', storyId, message: error instanceof Error ? error.message : String(error) }
    }
    if (contained) {
      await record(storyId, 'already_contained')
      continue
    }

    const res = await git(worktree.dir, [
      'merge',
      '--no-ff',
      '-m',
      `${storyId} into ${promotion.id}`,
      heads(feature),
    ])
    if (res.ok) {
      await record(storyId, 'merged')
      continue
    }

    const conflicted = res.error.kind === 'conflict'
    const files = conflicted ? await conflictingFiles(worktree.dir) : []
    // Abort whatever state the merge left; harmless when no merge is in progress.
    await git(worktree.dir, ['merge', '--abort'])
    if (conflicted) {
      await record(storyId, 'conflict')
      return { kind: 'conflict', storyId, files }
    }
    return { kind: 'error', storyId, message: describeGit(res) }
  }
  return { kind: 'merged' }
}

/**
 * Pushes the branch checked out in `dir` when the project has a Remote (R14.9).
 * The first push sets the upstream on `origin`, or on the first Remote. A failed
 * push never fails the promotion.
 */
export async function pushPromotionBranch(root: string, dir: string): Promise<PromotionPushOutcome> {
  const remotes = await listRemotes(root)
  if (!remotes.ok) return { status: 'failed', message: remotes.error.message }
  if (remotes.value.length === 0) return { status: 'no_remote' }
  const remote = remotes.value.find((r) => r.name === DEFAULT_REMOTE_NAME)?.name ?? remotes.value[0].name
  let res = await gitPush(dir)
  if (!res.ok && res.error.kind === 'no_upstream') res = await gitPush(dir, { setUpstream: { remote } })
  if (!res.ok) return { status: 'failed', message: res.error.message }
  return { status: 'pushed', remote: res.value.upstream?.split('/', 1)[0] ?? remote }
}

/* ------------------------------------------------------------------- runner */

export function createPromotionRunner(deps: PromotionRunnerDeps = {}): PromotionRunner {
  const storage = deps.storage ?? getStorage
  const lock = deps.lock ?? getProjectLock
  const worktrees = deps.worktrees ?? (() => createWorktreeManager({ storage }))
  const runs = deps.runs ?? (() => createRunRecorder({ storage }))
  const statuses = deps.statuses ?? (() => createStageStatusService({ storage }))
  const pipelines = deps.pipelines ?? getPipelineService
  const ancestryFor = deps.ancestry ?? gitAncestry
  const deployments = deps.deployments ?? getDeploymentService
  const gateway = deps.gateway ?? getOrgGateway
  const warn = deps.warn ?? (() => undefined)

  /** One legal transition, persisted at once. `patch` fields are stored with it. */
  async function advance(promotion: Promotion, to: PromotionState, patch?: Partial<Promotion>): Promise<Promotion> {
    if (!isLegalTransition(promotion.state, to)) {
      throw new Error(`Illegal promotion transition ${promotion.state} -> ${to}.`)
    }
    const next = await storage().promotions.setState(promotion.projectId, promotion.id, to, patch)
    // R7.12: these states end or rework the Promotion_Branch (`merged` and `conflict` follow new merges into it),
    // so a pending approval for the promotion's deployment is re-checked.
    if (APPROVAL_RECHECK_STATES.has(to)) await notifyDeploymentChanged(next?.deploymentId ?? promotion.deploymentId)
    return next
  }

  /**
   * Ends a promotion without completing it: the run finishes (`failed` or
   * `canceled`), each story returns to its prior destination status (R23.4),
   * and the worktree goes. The Environment_Branch is not touched (R14.7).
   * Each cleanup step is best effort so one failure cannot strand the rest.
   */
  async function terminate(
    promotion: Promotion,
    run: PipelineRun,
    to: 'failed' | 'canceled',
    message: string,
  ): Promise<{ promotion: Promotion; run: PipelineRun }> {
    const finished = await runs()
      .finish(run.id, to, message)
      .catch(() => run) // a run that already finished (a blocked run) keeps its status
    const next = await advance(promotion, to).catch(() => promotion)
    await statuses()
      .restorePrior(promotion)
      .catch(() => undefined)
    await worktrees()
      .remove(promotion.projectId, promotion.id)
      .catch(() => undefined)
    return { promotion: next, run: finished }
  }

  /** Ends a promotion whose setup or merge step broke (see `terminate`). */
  async function abandon(promotion: Promotion, run: PipelineRun, message: string): Promise<Fail<'run_failed'> & { promotionId: string }> {
    await terminate(promotion, run, 'failed', message)
    return { ok: false, reason: 'run_failed', message, promotionId: promotion.id }
  }

  /** Everything `start` checks before it creates anything. */
  async function preflight(
    input: StartPromotionInput,
    project: LocalProject,
  ): Promise<
    | { ok: true; pipeline: Pipeline; stories: UserStory[]; destStageId: string; destEnvBranch: string }
    | Extract<StartFailure, { reason: StartFailureReason }>
  > {
    const pipeline = await storage().pipelines.get(project.id)
    if (!pipeline) return fail('no_pipeline', 'This project has no pipeline.')
    const stages = orderedStages(pipeline)
    const source = stages.find((s) => s.id === input.sourceStageId)
    if (!source) return { ...fail('invalid_stage', 'The source stage is not part of the pipeline.'), stageId: input.sourceStageId }
    const back = input.backPromotion === true
    // R2.7: a forward promotion goes to the source stage's Destination_Stage.
    const destStageId = input.destStageId ?? (back ? undefined : (source.destinationStageId ?? undefined))
    if (destStageId === undefined) {
      return back
        ? fail('invalid_stage', 'Choose the stage to back-promote into.')
        : { ...fail('invalid_stage', 'The production stage has no destination stage to promote into.'), stageId: source.id }
    }
    const dest = stages.find((s) => s.id === destStageId)
    if (!dest) return { ...fail('invalid_stage', 'The destination stage is not part of the pipeline.'), stageId: destStageId }
    if (source.id === dest.id) return fail('invalid_stage', 'The source and destination stages must differ.')
    // R2.8: "later" and "earlier" follow destination links, not positions.
    if (!back && !higherStages(stages, source.id).has(dest.id)) {
      return fail('invalid_stage', 'A promotion moves stories to a later stage; use a back-promotion to go the other way.')
    }
    if (back && !lowerStages(stages, source.id).has(dest.id)) {
      return fail('invalid_stage', 'A back-promotion moves stories to an earlier stage than the source stage.')
    }

    const wanted = [...new Set(input.storyIds)].sort(byId)
    if (wanted.length === 0) return fail('no_stories', 'Choose at least one user story to promote.')

    const existing = await storage().promotions.list(project.id)
    if (existing.some((p) => !INACTIVE_PROMOTION_STATES.includes(p.state))) {
      return fail('promotion_active', 'Another promotion is already in progress for this project.')
    }

    const allStories = await storage().userStories.list(project.id)
    const statusRows = await storage().storyStageStatuses.forProject(project.id)
    const stories: UserStory[] = []
    for (const id of wanted) {
      const story = allStories.find((s) => s.id === id)
      if (!story) return { ...fail('story_unknown', `User story ${id} does not exist.`), storyId: id }
      if (story.changeList.length === 0) {
        return { ...fail('story_empty', `User story ${id} has no committed changes to promote.`), storyId: id }
      }
      if (!back && currentStage(pipeline, statusRows, story).id !== source.id) {
        return { ...fail('story_not_in_source', `User story ${id} is not in the source stage.`), storyId: id }
      }
      stories.push(story)
    }

    // R2.7: stories move one destination link at a time. Checked after the
    // stories so a story in another stage is reported as such.
    if (!back && dest.id !== source.destinationStageId) {
      return {
        ...fail('invalid_stage', `A promotion from ${source.envBranch} goes to its destination stage, not ${dest.envBranch}.`),
        stageId: dest.id,
      }
    }

    // R22.1-R22.3: a back-promotion offers only stories missing in the Lower_Stage, confirmed by Git.
    if (back) {
      let offered: Set<string>
      try {
        offered = new Set((await missingStories(pipeline, dest.id, statusRows, allStories, ancestryFor(project.root))).map((s) => s.id))
      } catch (error) {
        return fail('story_not_missing', `Git could not confirm the missing stories: ${error instanceof Error ? error.message : String(error)}`)
      }
      for (const story of stories) {
        if (isPresent(story, dest.id, statusRows)) {
          return { ...fail('story_already_present', `User story ${story.id} is already present in the destination stage.`), storyId: story.id }
        }
        if (!offered.has(story.id)) {
          return {
            ...fail('story_not_missing', `User story ${story.id} is not confirmed in any higher stage, so it cannot be back-promoted.`),
            storyId: story.id,
          }
        }
      }
    }

    // R13.8 / R13.11: no promotion into a stage that is not runnable, or out of one whose branch is missing.
    const destRun = await pipelines().runnability(project.id, dest)
    if (!destRun.runnable) return { ...fail('stage_not_runnable', destRun.message), stageId: dest.id }
    const sourceRun = await pipelines().runnability(project.id, source)
    if (!sourceRun.runnable && sourceRun.reason === 'branch_missing') {
      return { ...fail('stage_not_runnable', sourceRun.message), stageId: source.id }
    }

    // R14.10: the user's own checkout must be clean.
    const status = await readStatus(project.root)
    if (!status.ok) return fail('dirty_tree', `The working tree could not be checked: ${status.error.message}`)
    if (status.value.staged.length + status.value.changed.length + status.value.untracked.length > 0) {
      return fail('dirty_tree', 'The working tree must be clean before a promotion starts. Commit or stash your changes first.')
    }

    for (const story of stories) {
      const branch = featureBranchName(story.id)
      const found = await git(project.root, ['rev-parse', '--verify', '--quiet', `${heads(branch)}^{commit}`])
      if (!found.ok) {
        return { ...fail('feature_branch_missing', `The branch ${branch} does not exist.`), storyId: story.id }
      }
    }
    return { ok: true, pipeline, stories, destStageId: dest.id, destEnvBranch: dest.envBranch }
  }

  async function startLocked(input: StartPromotionInput, project: LocalProject): Promise<StartPromotionResult> {
    const checked = await preflight(input, project)
    if (!checked.ok) return checked

    let promotion: Promotion
    try {
      promotion = await storage().promotions.create({
        projectId: project.id,
        sourceStageId: input.sourceStageId,
        destStageId: checked.destStageId,
        storyIds: checked.stories.map((s) => s.id),
        isBackPromotion: input.backPromotion === true,
        destEnvBranch: checked.destEnvBranch,
      })
    } catch (error) {
      if (error instanceof StorageConstraintError) {
        return fail('promotion_active', 'Another promotion is already in progress for this project.')
      }
      throw error
    }

    const recorder = runs()
    const run = await recorder.start(promotion)
    await statuses().enterPromotion(promotion) // R23.2

    const userBranch = await readStatus(project.root)
    if (userBranch.ok) {
      await recorder.log(
        run.id,
        'start',
        'info',
        `Your checkout stays on ${userBranch.value.currentBranch ?? 'a detached HEAD'}; the promotion runs in its own worktree.`,
      )
    }

    // created -> branch_created: the Promotion_Branch from the destination Environment_Branch, in a worktree (R14.2).
    const branched = await git(project.root, ['branch', promotion.branch, heads(checked.destEnvBranch)])
    if (!branched.ok) {
      return abandon(promotion, run, `The promotion branch could not be created: ${describeGit(branched)}`)
    }
    let worktree: Worktree
    try {
      worktree = await worktrees().add(project.id, promotion.id, promotion.branch)
    } catch (error) {
      return abandon(promotion, run, error instanceof Error ? error.message : String(error))
    }
    await recorder.log(run.id, 'branch', 'info', `Created ${promotion.branch} from ${checked.destEnvBranch}.`)
    promotion = await advance(promotion, 'branch_created')

    return settleMerges(project, promotion, run, worktree)
  }

  /**
   * `branch_created` or `conflict` -> `merging` -> `merged` | `conflict`, shared
   * by start, retry and resume (R14.3, R21.1, R21.2). A promotion already in
   * `merging` (a resume) stays there while the loop runs.
   */
  async function settleMerges(
    project: LocalProject,
    start: Promotion,
    run: PipelineRun,
    worktree: Worktree,
  ): Promise<Extract<StartPromotionResult, { ok: true }> | (Fail<'run_failed'> & { promotionId: string })> {
    const recorder = runs()
    let promotion = start
    if (promotion.state !== 'merging') promotion = await advance(promotion, 'merging')
    const merged = await mergeFeatureBranches({
      promotion,
      run,
      worktree,
      runs: recorder,
      ancestry: ancestryFor(worktree.dir),
    })

    if (merged.kind === 'error') {
      return abandon(promotion, run, `Merging ${featureBranchName(merged.storyId)} failed: ${merged.message}`)
    }

    if (merged.kind === 'conflict') {
      promotion = await advance(promotion, 'conflict')
      const list = merged.files.length > 0 ? ` Conflicting files: ${merged.files.join(', ')}.` : ''
      const finished = await recorder.finish(
        run.id,
        'blocked',
        `Merging ${featureBranchName(merged.storyId)} into ${promotion.branch} conflicted (story ${merged.storyId}).${list} Resolve it on ${promotion.branch} with your own tools, then retry.`,
      )
      return {
        ok: true,
        promotion,
        run: finished,
        outcome: 'blocked',
        conflicts: [{ storyId: merged.storyId, files: merged.files }],
        push: null,
      }
    }

    promotion = await advance(promotion, 'merged')
    const push = await pushPromotionBranch(project.root, worktree.dir)
    if (push.status === 'pushed') await recorder.log(run.id, 'push', 'info', `Pushed ${promotion.branch} to ${push.remote}.`)
    else if (push.status === 'failed') await recorder.log(run.id, 'push', 'warn', `Pushing ${promotion.branch} failed: ${push.message}`)

    const latest = (await storage().pipelineRuns.get(run.id)) ?? run
    return { ok: true, promotion, run: latest, outcome: 'merged', conflicts: [], push }
  }

  /* ------------------------------------------- validation, deploy, env merge */

  type Ctx = { project: LocalProject; promotion: Promotion; run: PipelineRun }

  async function locked<T>(projectId: string, operation: string, fn: () => Promise<T>): Promise<T | ProjectBusy> {
    const held = await lock().withLock(projectId, operation, fn)
    return held.ok ? held.value : held
  }

  async function loadContext(projectId: string, promotionId: string): Promise<{ ok: true; ctx: Ctx } | Extract<PromotionStepResult, { ok: false }>> {
    const project = await storage().projects.get(projectId)
    if (!project) return fail('project_unknown', 'That project does not exist.')
    const promotion = await storage().promotions.get(projectId, promotionId)
    if (!promotion) return fail('promotion_unknown', `Promotion ${promotionId} does not exist.`)
    const run = (await storage().pipelineRuns.listForPromotion(projectId, promotionId))[0]
    if (!run) return fail('promotion_unknown', `Promotion ${promotionId} has no pipeline run.`)
    return { ok: true, ctx: { project, promotion, run } }
  }

  async function settled(ctx: Ctx): Promise<PromotionStepResult> {
    const run = (await storage().pipelineRuns.get(ctx.run.id)) ?? ctx.run
    const promotion = (await storage().promotions.get(ctx.promotion.projectId, ctx.promotion.id)) ?? ctx.promotion
    return { ok: true, promotion, run }
  }

  const wrongState = (promotion: Promotion, action: string) => ({
    ...fail('wrong_state', `Promotion ${promotion.id} is ${promotion.state}, so it cannot be ${action}.`),
    state: promotion.state,
  })

  async function deploymentOf(promotion: Promotion): Promise<Deployment | null> {
    return promotion.deploymentId ? storage().deployments.get(promotion.deploymentId) : null
  }

  function validationFailure(deployment: Deployment): string {
    const n = deployment.validation.errors.length
    const t = deployment.validation.testFailures.length
    const parts = [n > 0 ? `${n} component error${n === 1 ? '' : 's'}` : '', t > 0 ? `${t} test failure${t === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join(' and ')
    return parts ? `The check-only validation failed with ${parts}.` : 'The check-only validation failed.'
  }

  /** `merged` -> `validating`: build the promotion deployment and start its validation (R14.4, R14.5). */
  async function beginValidation(ctx: Ctx, options: ValidatePromotionOptions): Promise<Ctx> {
    const { project, run } = ctx
    let promotion = ctx.promotion
    const stop = async (message: string): Promise<Ctx> => ({ project, ...(await terminate(promotion, run, 'failed', message)) })

    const pipeline = await storage().pipelines.get(project.id)
    const dest = pipeline?.stages.find((s) => s.id === promotion.destStageId)
    if (!dest) return stop('The destination stage is no longer part of the pipeline.')
    const destEnv = await storage().environments.get(dest.environmentId)

    // The selection is the union of the stories' change lists (R14.4, R19.8).
    const stories = await storage().userStories.list(project.id)
    const changeIds = [
      ...new Set(stories.filter((s) => promotion.storyIds.includes(s.id)).flatMap((s) => s.changeList)),
    ].sort()

    const svc = deployments()
    let worktree: Worktree
    try {
      worktree = await worktrees().reuse(project.id, promotion.id, promotion.branch)
    } catch (error) {
      return stop(`The promotion worktree is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
    const created = await svc.create({
      name: `${promotion.id} to ${destEnv?.label ?? dest.envBranch}`.slice(0, 80),
      targetEnvId: dest.environmentId,
      source: { kind: 'promotion', projectId: project.id, promotionId: promotion.id, worktree: worktree.dir },
    })
    if (!created.ok) return stop(`The deployment could not be created: ${created.message}`)
    const id = created.deployment.id
    const saved = await svc.saveSelection(id, changeIds)
    if (!saved.ok) return stop(`The deployment selection was refused: ${saved.message}`)
    const queued = await svc.queue(id)
    if (!queued.ok) return stop(`The deployment could not be queued: ${queued.message}`)

    const recorder = runs()
    await recorder.recordDeployment(run.id, id)
    promotion = await advance(promotion, 'validating', { deploymentId: id })
    const started = await svc.validate(id, { testLevel: options.testLevel })
    if (!started.ok) return stop(`The validation could not start: ${started.message}`)
    await recorder.log(run.id, 'validate', 'info', `Started the check-only validation of ${changeIds.length} component(s) on ${queued.deployment.targetLabel}.`)
    return { project, promotion, run }
  }

  /** `validated` or `awaiting_confirmation` -> `deploying`. Returns the gate/job failure when the deploy did not start. */
  async function beginDeploy(
    ctx: Ctx,
    deployment: Deployment,
    typedLabel: string | null,
  ): Promise<{ ok: true; ctx: Ctx } | { ok: false; failure: Extract<Awaited<ReturnType<DeploymentService['start']>>, { ok: false }> }> {
    const started = await deployments().start(deployment.id, { typedLabel })
    if (!started.ok) return { ok: false, failure: started }
    const promotion = await advance(ctx.promotion, 'deploying')
    await runs().log(
      ctx.run.id,
      'deploy',
      'info',
      started.plan === 'quick' ? 'Started a quick deploy of the validated package.' : 'Started the deployment.',
    )
    return { ok: true, ctx: { ...ctx, promotion } }
  }

  /**
   * Where the Environment_Branch is checked out, if anywhere. Git allows one
   * checkout per branch, so a branch the user has checked out (often `main`) can
   * only be merged into where it already is.
   */
  async function branchHolder(cwd: string, branch: string): Promise<string | null> {
    const listed = await git(cwd, ['worktree', 'list', '--porcelain'])
    if (!listed.ok) return null
    return parseWorktreeList(listed.stdout).find((entry) => entry.branch === branch)?.dir ?? null
  }

  type EnvMerge =
    | { kind: 'merged'; dir: string }
    | { kind: 'conflict'; files: string[] }
    | { kind: 'error'; message: string }

  /**
   * Merges the Promotion_Branch into the Environment_Branch with `--no-ff`
   * (R14.6, R20.2). The merge runs where the Environment_Branch is checked out:
   * the Promotion_Worktree (after `git switch`) when no one has it, or the
   * checkout that holds it. A holder with uncommitted changes is left alone.
   * The user's checkout never changes branch (R14.12).
   */
  async function mergeIntoEnvBranch(ctx: Ctx, worktree: Worktree, envBranch: string): Promise<EnvMerge> {
    const { promotion } = ctx
    let dir = await branchHolder(worktree.dir, envBranch)
    if (dir === null) {
      const switched = await git(worktree.dir, ['switch', envBranch])
      if (!switched.ok) return { kind: 'error', message: `Could not switch to ${envBranch}: ${describeGit(switched)}` }
      dir = worktree.dir
    } else {
      const dirty = await git(dir, ['status', '--porcelain'])
      if (!dirty.ok) return { kind: 'error', message: `Could not read the checkout of ${envBranch}: ${describeGit(dirty)}` }
      if (dirty.stdout.trim() !== '') {
        return {
          kind: 'error',
          message: `The checkout of ${envBranch} has uncommitted changes, so it was not merged into. Merge ${promotion.branch} yourself.`,
        }
      }
    }
    const res = await git(dir, ['merge', '--no-ff', '-m', `${promotion.id} into ${envBranch}`, heads(promotion.branch)])
    if (res.ok) return { kind: 'merged', dir }
    const conflicted = res.error.kind === 'conflict'
    const files = conflicted ? await conflictingFiles(dir) : []
    await git(dir, ['merge', '--abort'])
    return conflicted ? { kind: 'conflict', files } : { kind: 'error', message: describeGit(res) }
  }

  /** `deployed` -> `merging_env` -> `pushing` -> `completed`, or `blocked_merge` (R14.6, R14.8, R14.9). */
  async function finishWithEnvMerge(ctx: Ctx): Promise<Ctx> {
    const { project, run } = ctx
    let promotion = ctx.promotion
    const recorder = runs()
    const pipeline = await storage().pipelines.get(project.id)
    const envBranch = pipeline?.stages.find((s) => s.id === promotion.destStageId)?.envBranch ?? null

    const block = async (message: string, conflict: boolean): Promise<Ctx> => {
      if (conflict) await recorder.recordEnvMerge(run.id, 'conflict')
      const finished = await recorder.finish(run.id, 'blocked', `Deployed, but the Environment_Branch was not updated. ${message}`)
      return { project, promotion: await advance(promotion, 'blocked_merge'), run: finished }
    }

    if (promotion.state === 'deployed') promotion = await advance(promotion, 'merging_env')
    if (promotion.state === 'merging_env') {
      if (envBranch === null) return block('The destination stage is no longer part of the pipeline.', false)
      let worktree: Worktree
      try {
        worktree = await worktrees().reuse(project.id, promotion.id, promotion.branch)
      } catch (error) {
        return block(`The promotion worktree is not available: ${error instanceof Error ? error.message : String(error)}`, false)
      }
      const merged = await mergeIntoEnvBranch({ ...ctx, promotion }, worktree, envBranch)
      if (merged.kind === 'conflict') {
        const list = merged.files.length > 0 ? ` Conflicting files: ${merged.files.join(', ')}.` : ''
        return block(`Merging ${promotion.branch} into ${envBranch} conflicted and was aborted.${list}`, true)
      }
      if (merged.kind === 'error') return block(merged.message, false)
      await recorder.recordEnvMerge(run.id, 'merged')
      promotion = await advance(promotion, 'pushing')
      const push = await pushPromotionBranch(project.root, merged.dir)
      if (push.status === 'pushed') await recorder.log(run.id, 'push', 'info', `Pushed ${envBranch} to ${push.remote}.`)
      else if (push.status === 'failed') await recorder.log(run.id, 'push', 'warn', `Pushing ${envBranch} failed: ${push.message}`)
    }

    // A promotion found in `pushing` after a restart has its merge and only needs to complete.
    promotion = await advance(promotion, 'completed')
    const finished = await recorder.finish(run.id, 'succeeded', `Promotion ${promotion.id} completed.`)
    await worktrees()
      .remove(project.id, promotion.id)
      .catch(() => undefined)
    return { project, promotion, run: finished }
  }

  /** One automatic step from the stored state, or null when the promotion is waiting on a job, the user, or is final. */
  async function stepOnce(ctx: Ctx): Promise<Ctx | null> {
    const { project, run } = ctx
    const { promotion } = ctx
    const recorder = runs()
    const gone = async (what: string): Promise<Ctx> => ({ project, ...(await terminate(promotion, run, 'failed', what)) })

    switch (promotion.state) {
      case 'validating': {
        const deployment = await deploymentOf(promotion)
        if (!deployment) return gone('The promotion deployment is missing.')
        const { status } = deployment.validation
        if (status === 'succeeded') {
          const updated = await recorder.recordValidation(run.id, 'passed')
          return { project, promotion: await advance(promotion, 'validated'), run: updated }
        }
        if (status === 'failed') {
          await recorder.recordValidation(run.id, 'failed')
          return gone(validationFailure(deployment))
        }
        return null
      }
      case 'validated': {
        const deployment = await deploymentOf(promotion)
        if (!deployment) return gone('The promotion deployment is missing.')
        if (deployment.targetOrgType === 'production') {
          await recorder.log(run.id, 'confirm', 'info', `Type ${deployment.targetLabel} to confirm the deployment.`)
          return { project, promotion: await advance(promotion, 'awaiting_confirmation'), run }
        }
        const started = await beginDeploy(ctx, deployment, null)
        if (started.ok) return started.ctx
        const { failure } = started
        // A busy target is retried at the next sync; anything else cannot be fixed by waiting.
        if (failure.reason === 'target_busy') return null
        if (failure.reason === 'gate_failed' && failure.reasons.every((r) => r === 'target_busy')) return null
        return gone(`The deployment could not start: ${failure.message}`)
      }
      case 'deploying': {
        const deployment = await deploymentOf(promotion)
        if (!deployment) return gone('The promotion deployment is missing.')
        if (deployment.status === 'succeeded') {
          // R23.3: the stories are deployed in the destination as soon as the deploy succeeds.
          await statuses().markDeployed(promotion, deployment.finishedAt ?? undefined)
          await recorder.log(run.id, 'deploy', 'info', 'The deployment succeeded.')
          return { project, promotion: await advance(promotion, 'deployed'), run }
        }
        if (deployment.status === 'failed') {
          return gone(deployment.failureMessage ?? 'The deployment failed.')
        }
        if (deployment.status === 'canceled') {
          return { project, ...(await terminate(promotion, run, 'canceled', 'The deployment was canceled.')) }
        }
        return null
      }
      case 'deployed':
      case 'merging_env':
      case 'pushing':
        return finishWithEnvMerge(ctx)
      default:
        return null
    }
  }

  async function drive(start: Ctx): Promise<Ctx> {
    let current = start
    for (;;) {
      const next = await stepOnce(current)
      if (next === null) return current
      current = next
    }
  }

  /* ------------------------------------------------------- retry and resume */

  type RemoteSync = { status: 'none' } | { status: 'fast_forward'; ref: string } | { status: 'diverged'; remote: string }

  /**
   * With a Remote set, fetches it and compares the local Promotion_Branch with
   * its remote-tracking copy (R21.4). The remote copy ahead of the local one is
   * a fast-forward; neither being an ancestor of the other is a divergence
   * (R21.7). A failed fetch is logged and the local branch is used as it is.
   */
  async function syncPromotionBranch(project: LocalProject, promotion: Promotion, run: PipelineRun): Promise<RemoteSync> {
    const remotes = await listRemotes(project.root)
    if (!remotes.ok || remotes.value.length === 0) return { status: 'none' }
    const remote = remotes.value.find((r) => r.name === DEFAULT_REMOTE_NAME)?.name ?? remotes.value[0].name
    const fetched = await gitFetch(project.root, remote)
    if (!fetched.ok) {
      await runs().log(run.id, 'fetch', 'warn', `Fetching ${remote} failed, so the local ${promotion.branch} is used: ${fetched.error.message}`)
      return { status: 'none' }
    }
    const ref = `refs/remotes/${remote}/${promotion.branch}`
    const found = await git(project.root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    if (!found.ok) return { status: 'none' }
    const isAncestor = ancestryFor(project.root)
    try {
      if (await isAncestor(ref, heads(promotion.branch))) return { status: 'none' }
      if (await isAncestor(heads(promotion.branch), ref)) return { status: 'fast_forward', ref }
      return { status: 'diverged', remote }
    } catch (error) {
      await runs().log(run.id, 'fetch', 'warn', `Comparing with ${remote} failed: ${error instanceof Error ? error.message : String(error)}`)
      return { status: 'none' }
    }
  }

  async function retryLocked(projectId: string, promotionId: string, options: ValidatePromotionOptions): Promise<RetryResult> {
    const loaded = await loadContext(projectId, promotionId)
    if (!loaded.ok) return loaded
    const { project, promotion } = loaded.ctx
    if (promotion.state !== 'conflict') return wrongState(promotion, 'retried')

    const recorder = runs()
    const run = await recorder.start(promotion) // a new run for every retry (R21.3)
    await recorder.log(run.id, 'retry', 'info', `Retrying promotion ${promotion.id} on ${promotion.branch}.`)

    const remote = await syncPromotionBranch(project, promotion, run)
    if (remote.status === 'diverged') {
      const finished = await recorder.finish(
        run.id,
        'blocked',
        `${promotion.branch} has diverged from ${remote.remote}/${promotion.branch}. OpenDeployer does not force or merge it. Reconcile the two with your own tools, then retry.`,
      )
      return { ok: true, promotion, run: finished, outcome: 'diverged', conflicts: [] }
    }

    let worktree: Worktree
    try {
      // The branch tip is read afresh from the shared store, so a resolution committed elsewhere is picked up.
      worktree = await worktrees().reuse(project.id, promotion.id, promotion.branch)
    } catch (error) {
      return abandon(promotion, run, error instanceof Error ? error.message : String(error))
    }
    if (remote.status === 'fast_forward') {
      const ff = await git(worktree.dir, ['merge', '--ff-only', remote.ref])
      if (!ff.ok) return abandon(promotion, run, `Updating ${promotion.branch} from its Remote failed: ${describeGit(ff)}`)
      await recorder.log(run.id, 'fetch', 'info', `Fast-forwarded ${promotion.branch} from its Remote.`)
    }

    const merges = await settleMerges(project, promotion, run, worktree)
    if (!merges.ok) return merges
    if (merges.outcome === 'blocked') {
      return { ok: true, promotion: merges.promotion, run: merges.run, outcome: 'blocked', conflicts: merges.conflicts }
    }
    // Every Feature_Branch is contained: go on to validation (R21.6).
    const next = await settled(await drive(await beginValidation({ project, promotion: merges.promotion, run: merges.run }, options)))
    if (!next.ok) return next
    return { ok: true, promotion: next.promotion, run: next.run, outcome: 'continued', conflicts: [] }
  }

  /** Advances one non-final promotion from its stored state after a restart. */
  async function resumeOne(projectId: string, promotionId: string): Promise<void> {
    const promotion = await storage().promotions.get(projectId, promotionId)
    const project = await storage().projects.get(projectId)
    if (!promotion || !project || INACTIVE_PROMOTION_STATES.includes(promotion.state)) return
    let run = (await storage().pipelineRuns.listForPromotion(projectId, promotionId))[0]

    switch (promotion.state) {
      case 'created': {
        // Nothing but the record exists: end it so the project's active slot is free.
        run ??= await runs().start(promotion)
        await terminate(promotion, run, 'failed', 'The server restarted before the promotion branch was created.')
        return
      }
      case 'branch_created':
      case 'merging': {
        if (!run || run.status !== 'running') run = await runs().start(promotion)
        await runs().log(run.id, 'resume', 'info', `Resuming promotion ${promotion.id} after a restart.`)
        let worktree: Worktree
        try {
          worktree = await worktrees().reuse(project.id, promotion.id, promotion.branch)
        } catch (error) {
          await abandon(promotion, run, error instanceof Error ? error.message : String(error))
          return
        }
        await settleMerges(project, promotion, run, worktree)
        return
      }
      case 'validating':
      case 'validated':
      case 'deploying':
      case 'deployed':
      case 'merging_env':
      case 'pushing': {
        if (!run) return
        await drive({ project, promotion, run })
        return
      }
      default:
        // conflict, merged and awaiting_confirmation wait for the user.
        return
    }
  }

  async function resumeAll(): Promise<void> {
    let projects: LocalProject[]
    try {
      const [cli, sample] = await Promise.all([
        storage().projects.list({ mode: 'cli' }),
        storage().projects.list({ mode: 'sample' }),
      ])
      projects = [...cli, ...sample]
    } catch (error) {
      warn('Could not list projects to resume promotions.', error)
      return
    }
    for (const project of projects) {
      if (!project.versionControl) continue
      try {
        const open = (await storage().promotions.list(project.id)).filter((p) => !INACTIVE_PROMOTION_STATES.includes(p.state))
        for (const promotion of open) {
          try {
            const held = await lock().withLock(project.id, 'promotion.resume', () => resumeOne(project.id, promotion.id))
            if (!held.ok) warn(`Promotion ${promotion.id} of ${project.label} was not resumed: the project is busy.`)
          } catch (error) {
            warn(`Could not resume promotion ${promotion.id} of ${project.label}.`, error)
          }
        }
      } catch (error) {
        warn(`Could not resume the promotions of ${project.label}.`, error)
      }
    }
  }

  return {
    async start(input) {
      const project = await storage().projects.get(input.projectId)
      if (!project) return fail('project_unknown', 'That project does not exist.')
      if (!project.versionControl) return fail('vc_off', 'Turn on version control for this project before promoting.')

      const held = await lock().withLock(project.id, 'promotion.start', () => startLocked(input, project))
      return held.ok ? held.value : held
    },

    validate(projectId, promotionId, options = {}) {
      return locked(projectId, 'promotion.validate', async () => {
        const loaded = await loadContext(projectId, promotionId)
        if (!loaded.ok) return loaded
        if (loaded.ctx.promotion.state !== 'merged') return wrongState(loaded.ctx.promotion, 'validated')
        return settled(await drive(await beginValidation(loaded.ctx, options)))
      })
    },

    sync(projectId, promotionId) {
      return locked(projectId, 'promotion.sync', async () => {
        const loaded = await loadContext(projectId, promotionId)
        if (!loaded.ok) return loaded
        return settled(await drive(loaded.ctx))
      })
    },

    confirm(projectId, promotionId, typedLabel) {
      return locked(projectId, 'promotion.confirm', async (): Promise<ConfirmResult> => {
        const loaded = await loadContext(projectId, promotionId)
        if (!loaded.ok) return loaded
        const { ctx } = loaded
        if (ctx.promotion.state !== 'awaiting_confirmation') return wrongState(ctx.promotion, 'confirmed')
        const deployment = await deploymentOf(ctx.promotion)
        if (!deployment) {
          return settled({ ...ctx, ...(await terminate(ctx.promotion, ctx.run, 'failed', 'The promotion deployment is missing.')) })
        }
        const started = await beginDeploy(ctx, deployment, typedLabel)
        if (started.ok) return settled(await drive(started.ctx))
        const { failure } = started
        if (failure.reason === 'gate_failed') {
          if (failure.reasons.includes('confirmation_mismatch')) {
            return fail('confirmation_mismatch', failure.message)
          }
          return fail('start_blocked', failure.message)
        }
        if (failure.reason === 'target_busy') return fail('start_blocked', failure.message)
        const ended = await terminate(ctx.promotion, ctx.run, 'failed', `The deployment could not start: ${failure.message}`)
        return settled({ ...ctx, ...ended })
      })
    },

    retry(projectId, promotionId, options = {}) {
      return locked(projectId, 'promotion.retry', () => retryLocked(projectId, promotionId, options))
    },

    resumeAll,

    failRun(projectId, promotionId, message) {
      return locked(projectId, 'promotion.fail', async () => {
        const loaded = await loadContext(projectId, promotionId)
        if (!loaded.ok) return loaded
        const { ctx } = loaded
        if (ctx.promotion.state !== 'awaiting_confirmation') return wrongState(ctx.promotion, 'failed')
        return settled({ ...ctx, ...(await terminate(ctx.promotion, ctx.run, 'failed', message)) })
      })
    },

    cancel(projectId, promotionId) {
      return locked(projectId, 'promotion.cancel', async () => {
        const loaded = await loadContext(projectId, promotionId)
        if (!loaded.ok) return loaded
        const { ctx } = loaded
        const { promotion, run } = ctx
        switch (promotion.state) {
          case 'conflict':
          case 'merged':
          case 'validated':
          case 'awaiting_confirmation':
            return settled({ ...ctx, ...(await terminate(promotion, run, 'canceled', 'The promotion was canceled.')) })
          case 'validating': {
            const deployment = await deploymentOf(promotion)
            if (deployment?.validation.jobId) {
              try {
                await (await gateway()).cancel({ targetOrg: deployment.targetUsername, jobId: deployment.validation.jobId })
              } catch {
                // Best effort: the promotion is canceled either way.
              }
            }
            return settled({ ...ctx, ...(await terminate(promotion, run, 'canceled', 'The promotion was canceled during validation.')) })
          }
          case 'deploying': {
            const deployment = await deploymentOf(promotion)
            if (deployment?.status === 'running') {
              const requested = await deployments().cancel(deployment.id)
              if (!requested.ok) return fail('wrong_state', `The deployment could not be canceled: ${requested.message}`)
              await runs().log(run.id, 'cancel', 'warn', 'Cancellation of the deployment was requested.')
            }
            // The job reports `canceled` later; sync moves the promotion once the Job_Monitor stores it.
            return settled(await drive(ctx))
          }
          default:
            return wrongState(promotion, 'canceled')
        }
      })
    },
  }
}

/** The runner for the running app, with the default storage, lock, and services. */
export function getPromotionRunner(): PromotionRunner {
  return createPromotionRunner()
}
