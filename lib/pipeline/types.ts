// Domain types for Pipelines, Pipeline_Stages, User_Stories, Promotions,
// Story_Stage_Statuses, and Pipeline_Runs (Part 2b). Pure types and constants:
// no Node, SQL, or UI imports, so storage, services, routes, and the later MCP
// layer can all share them. Every read and write of these records goes through
// the Storage_Interface (R2.5).

import type { StageType } from './graph'

export type { StageType } from './graph'

// --- User stories (lib/pipeline/stories.ts) ---------------------------------

/** A `Type:FullName` component id. */
export type StoryChangeId = string

export type UserStory = {
  /** `US-0001`, sequenced per project (R19.1). */
  id: string
  projectId: string
  /** 1 to 80 characters (R19.2). */
  title: string
  /** Defaults to the first Pipeline_Stage (R19.1). */
  startStageId: string
  /** Union of committed components; never shrinks (R19.8). */
  changeList: StoryChangeId[]
  createdAt: string
}

/** Fields the caller supplies; storage allocates the `US-NNNN` id and `createdAt`. */
export type NewUserStory = Pick<UserStory, 'projectId' | 'title' | 'startStageId'>

// --- Pipeline setup (lib/pipeline/pipelines.ts) -----------------------------

export type PipelineStage = {
  id: string
  pipelineId: string
  /** 0-based order; the last position is the Production_Stage (R13.2). */
  position: number
  /** A saved Environment of this mode. */
  environmentId: string
  /** Environment_Branch name; the last stage's branch is the Main_Branch (R13.2). */
  envBranch: string
  /** Per-stage auto-validate flag, off by default (R18.2). */
  autoValidate: boolean
  /** Build, Test, or Production; `production` exactly on the Production_Stage (R2.1, R2.5). */
  stageType: StageType
  /** The stage this one promotes into; null only for the Production_Stage (R2.1). */
  destinationStageId: string | null
}

export type Pipeline = {
  id: string
  projectId: string
  /** Equals the last stage's envBranch; defaults to 'main'. */
  mainBranch: string
  /** Pipeline-level auto-validate default, off (R18.2). */
  autoValidate: boolean
  /** In position order. */
  stages: PipelineStage[]
}

/**
 * One stage as supplied to `pipelines.save`, in order; storage assigns ids and
 * positions (the index in the list).
 *
 * New stages have no id yet, so a stage names its Destination_Stage by that
 * stage's `environmentId`, which is unique within a pipeline and is also the
 * key `save` uses to keep existing stage ids. Storage resolves it to
 * `destinationStageId`.
 *
 * Both graph fields are optional so linear callers keep working: an omitted
 * `destinationEnvironmentId` means the stage at the next index (none for the
 * last stage), and an omitted `stageType` means `production` for a stage
 * without a destination, `build` for the first stage, and `test` otherwise.
 * For a list that omits both, the result equals `fromLinear` (R2.6).
 */
export type NewStage = {
  environmentId: string
  envBranch: string
  autoValidate?: boolean
  stageType?: StageType
  /** The `environmentId` of the stage this one promotes into; null for the Production_Stage. */
  destinationEnvironmentId?: string | null
}

// --- Promotions (lib/pipeline/promotion-runner.ts) --------------------------

export type PromotionState =
  | 'created'
  | 'branch_created'
  | 'merging'
  | 'conflict'
  | 'merged'
  | 'validating'
  | 'validated'
  | 'awaiting_confirmation'
  | 'deploying'
  | 'deployed'
  | 'merging_env'
  | 'pushing'
  | 'completed'
  | 'failed'
  | 'blocked_merge'
  | 'canceled'

/** Every PromotionState, in state-machine order. */
export const PROMOTION_STATES: readonly PromotionState[] = [
  'created',
  'branch_created',
  'merging',
  'conflict',
  'merged',
  'validating',
  'validated',
  'awaiting_confirmation',
  'deploying',
  'deployed',
  'merging_env',
  'pushing',
  'completed',
  'failed',
  'blocked_merge',
  'canceled',
]

/**
 * States that do not count as active: a project may have at most one promotion
 * outside these states (R14.11, matches the partial unique index).
 */
export const INACTIVE_PROMOTION_STATES: readonly PromotionState[] = [
  'completed',
  'failed',
  'canceled',
  'blocked_merge',
]

export type Promotion = {
  /** `P0001`, sequenced per project (R14.1). */
  id: string
  projectId: string
  sourceStageId: string
  destStageId: string
  /** Included User_Stories, in US id order (R14.3). */
  storyIds: string[]
  /** `promotion/<id>-<destEnvBranch>` (R14.2). */
  branch: string
  state: PromotionState
  /** Destination lower than the stories' current stage (R22). */
  isBackPromotion: boolean
  deploymentId: string | null
  createdAt: string
}

/**
 * Fields the caller supplies. Storage allocates the `P-NNNN` id, derives
 * `branch` from it and `destEnvBranch`, and starts in state `created`.
 */
export type NewPromotion = Pick<
  Promotion,
  'projectId' | 'sourceStageId' | 'destStageId' | 'storyIds' | 'isBackPromotion'
> & {
  destEnvBranch: string
}

// --- Story stage status (lib/pipeline/status.ts) ----------------------------

export type StageStatusValue = 'not_present' | 'in_promotion' | 'deployed'

export type StoryStageStatus = {
  storyId: string
  stageId: string
  /** Defaults to `not_present` (R23.1). */
  value: StageStatusValue
  /** The promotion that last set it (R23.3). */
  promotionId: string | null
  updatedAt: string | null
  /**
   * While `in_promotion`: the value and promotion id the status had before the
   * promotion set it, so a failed or canceled run can restore them (R23.4).
   * Null in every other state.
   */
  priorValue: StageStatusValue | null
  priorPromotionId: string | null
}

// --- Pipeline runs and logs (lib/pipeline/runs.ts) --------------------------

/** R15.2 */
export type PipelineRunStatus = 'running' | 'blocked' | 'failed' | 'succeeded' | 'canceled'

/** Maximum characters stored per log message; longer messages are truncated (R15). */
export const LOG_MESSAGE_MAX = 2000

/**
 * Cuts a message to at most LOG_MESSAGE_MAX UTF-16 code units without
 * splitting a surrogate pair: a cut that would leave a lone high surrogate
 * drops it too. Both storages use this so they store the same text (SQLite
 * would otherwise turn a lone surrogate into U+FFFD).
 */
export function capLogMessage(message: string): string {
  if (message.length <= LOG_MESSAGE_MAX) return message
  const last = message.charCodeAt(LOG_MESSAGE_MAX - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? LOG_MESSAGE_MAX - 1 : LOG_MESSAGE_MAX
  return message.slice(0, end)
}

/** Maximum log lines stored per run; appending beyond it drops the oldest lines (R15). */
export const LOG_LINES_MAX = 1000

export type PipelineRunLog = {
  runId: string
  /** Append order within the run. */
  seq: number
  /** e.g. 'merge feature/US-0001', 'validate', 'deploy', 'merge int'. */
  step: string
  level: 'info' | 'warn' | 'error'
  /** Redacted with `redactGitText` and capped at LOG_MESSAGE_MAX characters. */
  message: string
  at: string
}

export type MergeResult = {
  storyId: string
  result: 'merged' | 'conflict' | 'already_contained'
}

export type PipelineRun = {
  id: string
  promotionId: string
  projectId: string
  sourceStageId: string
  destStageId: string
  storyIds: string[]
  branch: string
  /** Each Feature_Branch merge result (R15.3). */
  mergeResults: MergeResult[]
  deploymentId: string | null
  validationResult: 'passed' | 'failed' | null
  envMergeResult: 'merged' | 'conflict' | null
  status: PipelineRunStatus
  startedAt: string
  finishedAt: string | null
}

/**
 * Fields recorded when a run is created (R15.1). Storage assigns the id,
 * `startedAt`, status `running`, and empty results.
 */
export type NewPipelineRun = Pick<
  PipelineRun,
  'promotionId' | 'projectId' | 'sourceStageId' | 'destStageId' | 'storyIds' | 'branch'
>
