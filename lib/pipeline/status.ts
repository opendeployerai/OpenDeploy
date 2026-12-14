// Story_Stage_Status and the pipeline board (R22.1, R23).
//
// The pure functions here (presence, current stage, board, and the status
// transitions) take plain records and return new ones, so they can be tested
// on their own. `createStageStatusService` wraps them with the Storage_Interface
// reads and writes (R2.5) the Promotion_Runner and the pipeline route use.
//
// Transitions (R23.2–R23.4):
// - enterPromotion: the destination status becomes `in_promotion` and remembers
//   the value and promotion id it had before in `priorValue`/`priorPromotionId`.
// - markDeployed: `deployed` with the promotion id and the finish time.
// - restorePrior: a failed or canceled run puts back the remembered value.

import { getStorage, type Storage } from '@/lib/storage'
import { higherStages } from './graph'
import { promotionsAwaitingApproval } from './runs'
import type {
  Pipeline,
  PipelineStage,
  Promotion,
  StageStatusValue,
  StoryStageStatus,
  UserStory,
} from './types'

// --- Pure functions ---------------------------------------------------------

/** The default status of a (story, stage) pair with no stored row (R23.1). */
export function defaultStatus(storyId: string, stageId: string): StoryStageStatus {
  return {
    storyId,
    stageId,
    value: 'not_present',
    promotionId: null,
    updatedAt: null,
    priorValue: null,
    priorPromotionId: null,
  }
}

/** The stored status for (story, stage), or the not_present default (R23.1). */
export function statusFor(statuses: StoryStageStatus[], storyId: string, stageId: string): StoryStageStatus {
  return statuses.find((s) => s.storyId === storyId && s.stageId === stageId) ?? defaultStatus(storyId, stageId)
}

/** Present = the story's starting stage, or its status there is `deployed` (R22.1). */
export function isPresent(story: UserStory, stageId: string, statuses: StoryStageStatus[]): boolean {
  return stageId === story.startStageId || statusFor(statuses, story.id, stageId).value === 'deployed'
}

/** The pipeline's stages in Pipeline order. */
export function orderedStages(pipeline: Pipeline): PipelineStage[] {
  return [...pipeline.stages].sort((a, b) => a.position - b.position)
}

/**
 * A story's current stage is a stage where it is present and none of whose
 * Higher_Stages (by destination links, pipeline-project-ux-and-org-tracking
 * R2.8) has it (R23.5). When several branches qualify, the one at the latest
 * position wins, so on a linear pipeline this is the last stage, in pipeline
 * order, where the story is present. A story present nowhere (its start stage
 * was removed from the pipeline) falls back to the first stage.
 */
export function currentStage(pipeline: Pipeline, statuses: StoryStageStatus[], story: UserStory): PipelineStage {
  const stages = orderedStages(pipeline)
  if (stages.length === 0) throw new Error(`Pipeline ${pipeline.id} has no stages.`)
  const present = new Set(stages.filter((s) => isPresent(story, s.id, statuses)).map((s) => s.id))
  for (let i = stages.length - 1; i >= 0; i--) {
    if (!present.has(stages[i].id)) continue
    const higher = higherStages(stages, stages[i].id)
    if (![...higher].some((id) => present.has(id))) return stages[i]
  }
  return stages[0]
}

/**
 * The status a stage is shown with. `awaiting_approval` is derived from the
 * promotion's derived run status and never stored (R7.5).
 */
export type StageDisplayValue = StageStatusValue | 'awaiting_approval'

/**
 * `awaiting_approval` for an `in_promotion` status whose promotion's run is
 * awaiting approval; otherwise the stored value.
 */
export function stageDisplayValue(
  status: Pick<StoryStageStatus, 'value' | 'promotionId'>,
  awaitingApproval: ReadonlySet<string>,
): StageDisplayValue {
  return status.value === 'in_promotion' && status.promotionId !== null && awaitingApproval.has(status.promotionId)
    ? 'awaiting_approval'
    : status.value
}

/** One story's status in one stage, as the board shows it (R23.6). */
export type StageCell = {
  stageId: string
  value: StageStatusValue
  /** `value`, or `awaiting_approval` while the stage's promotion waits for approval (R7.5). */
  display: StageDisplayValue
  present: boolean
}

export type BoardCard = {
  story: UserStory
  /** The story's status in this column's stage. */
  statusHere: StageStatusValue
  /** `statusHere`, or `awaiting_approval` while the promotion waits for approval (R7.5). */
  displayHere: StageDisplayValue
  /** The story's status in every stage, in pipeline order (R23.6). */
  byStage: StageCell[]
}

export type BoardColumn = {
  stage: PipelineStage
  /** Stories whose current stage is this stage, in story id order. */
  cards: BoardCard[]
  /**
   * Stories present in a Higher_Stage and not present here, by status
   * (R22.2). `missingStories` additionally cross-checks these with Git.
   */
  missing: UserStory[]
}

/**
 * One column per stage in order; each story appears as a card under its current stage (R23.6).
 * `awaitingApproval` holds the ids of promotions whose derived run status is `awaiting_approval`.
 */
export function buildBoard(
  pipeline: Pipeline,
  stories: UserStory[],
  statuses: StoryStageStatus[],
  awaitingApproval: ReadonlySet<string> = new Set(),
): BoardColumn[] {
  const stages = orderedStages(pipeline)
  if (stages.length === 0) return []
  const sorted = [...stories].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const columns: BoardColumn[] = stages.map((stage) => ({ stage, cards: [], missing: [] }))
  const indexOf = new Map(stages.map((s, i) => [s.id, i]))
  const higherStageSets = new Map(stages.map((s) => [s.id, higherStages(stages, s.id)]))

  for (const story of sorted) {
    const byStage = stages.map((stage) => {
      const status = statusFor(statuses, story.id, stage.id)
      return {
        stageId: stage.id,
        value: status.value,
        display: stageDisplayValue(status, awaitingApproval),
        present: isPresent(story, stage.id, statuses),
      }
    })
    const current = currentStage(pipeline, statuses, story)
    const column = columns[indexOf.get(current.id)!]
    const here = statusFor(statuses, story.id, current.id)
    column.cards.push({
      story,
      statusHere: here.value,
      displayHere: stageDisplayValue(here, awaitingApproval),
      byStage,
    })
    // Missing in stage i: not present there, present in one of its Higher_Stages (R2.8).
    const presentIds = new Set(byStage.filter((cell) => cell.present).map((cell) => cell.stageId))
    stages.forEach((stage, i) => {
      if (byStage[i].present) return
      if ([...higherStageSets.get(stage.id)!].some((id) => presentIds.has(id))) columns[i].missing.push(story)
    })
  }
  return columns
}

/**
 * `in_promotion` for `promotionId`, remembering the prior value and promotion
 * id (R23.2). Idempotent: a status already in this promotion is returned as
 * is, so a resumed or retried run keeps the original prior value. A stale
 * `in_promotion` left by another promotion keeps the value from before that one.
 */
export function enterPromotion(current: StoryStageStatus, promotionId: string, at: string): StoryStageStatus {
  if (current.value === 'in_promotion' && current.promotionId === promotionId) return { ...current }
  const stale = current.value === 'in_promotion'
  return {
    storyId: current.storyId,
    stageId: current.stageId,
    value: 'in_promotion',
    promotionId,
    updatedAt: at,
    priorValue: stale ? (current.priorValue ?? 'not_present') : current.value,
    priorPromotionId: stale ? current.priorPromotionId : current.promotionId,
  }
}

/** `deployed` with the promotion id and the finish time (R23.3). */
export function markDeployed(current: StoryStageStatus, promotionId: string, finishedAt: string): StoryStageStatus {
  return {
    storyId: current.storyId,
    stageId: current.stageId,
    value: 'deployed',
    promotionId,
    updatedAt: finishedAt,
    priorValue: null,
    priorPromotionId: null,
  }
}

/**
 * Returns a status that `promotionId` set to `in_promotion` to the value it had
 * before (R23.4). Any other status is returned unchanged.
 */
export function restorePrior(current: StoryStageStatus, promotionId: string, at: string): StoryStageStatus {
  if (current.value !== 'in_promotion' || current.promotionId !== promotionId) return { ...current }
  return {
    storyId: current.storyId,
    stageId: current.stageId,
    value: current.priorValue ?? 'not_present',
    promotionId: current.priorPromotionId,
    updatedAt: at,
    priorValue: null,
    priorPromotionId: null,
  }
}

// --- Storage-bound service --------------------------------------------------

export interface StageStatusService {
  forProject(projectId: string): Promise<StoryStageStatus[]>
  /** Sets each included story `in_promotion` in the destination stage (R23.2). Call when a run is running. */
  enterPromotion(promotion: Promotion): Promise<StoryStageStatus[]>
  /** Sets each included story `deployed` in the destination stage after a successful deploy (R23.3, R22.4). */
  markDeployed(promotion: Promotion, finishedAt?: string): Promise<StoryStageStatus[]>
  /** Restores each included story's prior destination status after a failed or canceled run (R23.4). */
  restorePrior(promotion: Promotion): Promise<StoryStageStatus[]>
  /** The project's board, or `null` when it has no pipeline (R23.6). */
  board(projectId: string): Promise<BoardColumn[] | null>
}

export type StageStatusServiceDeps = {
  storage?: () => Storage
  now?: () => Date
}

export function createStageStatusService(deps: StageStatusServiceDeps = {}): StageStatusService {
  const storage = deps.storage ?? getStorage
  const now = deps.now ?? (() => new Date())
  const timestamp = () => now().toISOString()

  /** Applies `next` to each included story's destination status and writes the changed ones. */
  async function apply(
    promotion: Promotion,
    next: (current: StoryStageStatus) => StoryStageStatus,
  ): Promise<StoryStageStatus[]> {
    const statuses = await storage().storyStageStatuses.forProject(promotion.projectId)
    const result: StoryStageStatus[] = []
    for (const storyId of promotion.storyIds) {
      const current = statusFor(statuses, storyId, promotion.destStageId)
      const updated = next(current)
      if (!sameStatus(current, updated)) await storage().storyStageStatuses.set(promotion.projectId, updated)
      result.push(updated)
    }
    return result
  }

  return {
    forProject: (projectId) => storage().storyStageStatuses.forProject(projectId),

    enterPromotion(promotion) {
      const at = timestamp()
      return apply(promotion, (s) => enterPromotion(s, promotion.id, at))
    },

    markDeployed(promotion, finishedAt) {
      const at = finishedAt ?? timestamp()
      return apply(promotion, (s) => markDeployed(s, promotion.id, at))
    },

    restorePrior(promotion) {
      const at = timestamp()
      return apply(promotion, (s) => restorePrior(s, promotion.id, at))
    },

    async board(projectId) {
      const pipeline = await storage().pipelines.get(projectId)
      if (!pipeline) return null
      const [stories, statuses, awaiting] = await Promise.all([
        storage().userStories.list(projectId),
        storage().storyStageStatuses.forProject(projectId),
        promotionsAwaitingApproval(storage(), projectId),
      ])
      return buildBoard(pipeline, stories, statuses, awaiting)
    },
  }
}

function sameStatus(a: StoryStageStatus, b: StoryStageStatus): boolean {
  return (
    a.value === b.value &&
    a.promotionId === b.promotionId &&
    a.updatedAt === b.updatedAt &&
    a.priorValue === b.priorValue &&
    a.priorPromotionId === b.priorPromotionId
  )
}
