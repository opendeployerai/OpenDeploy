/**
 * Browser-safe helpers for the pipeline board and promotion views (task 18.7).
 * Pure functions plus one fetch wrapper that takes `fetch` as a parameter, so they test without a DOM.
 */

import type { PipelineRunViewStatus } from './runs'
import type { BoardColumn, StageDisplayValue } from './status'
import { INACTIVE_PROMOTION_STATES, type PipelineRun, type Promotion, type PromotionState, type StageStatusValue } from './types'

/** A stage as `GET /pipeline` returns it (see `StageView`), reduced to what the screens read. */
export type StageSummary = {
  id: string
  position: number
  envBranch: string
  environmentLabel: string | null
  runnability: { runnable: true } | { runnable: false; reason: string; message: string }
}

export type PromotionConflictView = { storyId: string; files: string[] }

export const PROMOTION_STATE_LABELS: Record<PromotionState, string> = {
  created: 'Created',
  branch_created: 'Branch created',
  merging: 'Merging feature branches',
  conflict: 'Merge conflict',
  merged: 'Merged, ready to validate',
  validating: 'Validating',
  validated: 'Validated',
  awaiting_confirmation: 'Awaiting confirmation',
  deploying: 'Deploying',
  deployed: 'Deployed',
  merging_env: 'Merging into environment branch',
  pushing: 'Pushing',
  completed: 'Completed',
  failed: 'Failed',
  blocked_merge: 'Deployed, environment branch not updated',
  canceled: 'Canceled',
}

/** Labels for the stored run statuses plus the derived `awaiting_approval` (R7.5). */
export const RUN_STATUS_LABELS: Record<PipelineRunViewStatus, string> = {
  running: 'Running',
  awaiting_approval: 'Awaiting approval',
  blocked: 'Blocked',
  failed: 'Failed',
  succeeded: 'Succeeded',
  canceled: 'Canceled',
}

export const STAGE_STATUS_LABELS: Record<StageStatusValue, string> = {
  not_present: 'Not present',
  in_promotion: 'In promotion',
  deployed: 'Deployed',
}

/** Labels for a board cell's shown status, including the derived `awaiting_approval` (R7.5). */
export const STAGE_DISPLAY_LABELS: Record<StageDisplayValue, string> = {
  ...STAGE_STATUS_LABELS,
  awaiting_approval: 'Awaiting approval',
}

export function promotionStateLabel(state: PromotionState): string {
  return PROMOTION_STATE_LABELS[state] ?? state
}

/** True while the promotion counts against the one-active-promotion rule (R14.11). */
export function isActivePromotion(state: PromotionState): boolean {
  return !INACTIVE_PROMOTION_STATES.includes(state)
}

export type PromotionActions = {
  /** Start the Check_Only_Validation of a merged promotion. */
  validate: boolean
  /** Re-read the stored validation or deploy result. */
  sync: boolean
  /** Retry after the user resolved a conflict (R21.3). */
  retry: boolean
  /** Typed-label confirmation for a production destination (R14.5). */
  confirm: boolean
  cancel: boolean
}

/** Which actions the detail view offers for a promotion state. */
export function promotionActions(state: PromotionState): PromotionActions {
  return {
    validate: state === 'merged',
    sync: ['validating', 'deploying', 'deployed', 'merging_env', 'pushing'].includes(state),
    retry: state === 'conflict',
    confirm: state === 'awaiting_confirmation',
    cancel: isActivePromotion(state),
  }
}

/** The typed confirmation matches only when it is exactly the destination label (R14.5, R7.7). */
export { canConfirm as typedLabelMatches } from '../deployments/confirm'

export type NextPromotion =
  | { ok: true; sourceStage: StageSummary; destStage: StageSummary; storyIds: string[]; production: boolean }
  | { ok: false; reason: string }

/** The promotion a column offers: its cards go to the next stage (R14.1). */
export function nextPromotion(board: readonly BoardColumn[], stages: readonly StageSummary[], index: number, selected?: ReadonlySet<string>): NextPromotion {
  const column = board[index]
  const next = board[index + 1]
  if (!column || !next) return { ok: false, reason: 'This is the last stage.' }
  const source = stages.find((s) => s.id === column.stage.id)
  const dest = stages.find((s) => s.id === next.stage.id)
  if (!source || !dest) return { ok: false, reason: 'The stage is not part of the pipeline.' }
  const storyIds = column.cards.map((card) => card.story.id).filter((id) => selected === undefined || selected.has(id))
  if (storyIds.length === 0) return { ok: false, reason: 'No stories to promote.' }
  if (!dest.runnability.runnable) return { ok: false, reason: dest.runnability.message }
  return { ok: true, sourceStage: source, destStage: dest, storyIds, production: index + 1 === board.length - 1 }
}

/** A short status line for a story card: status here plus every stage's status (R23.6). */
export function cardStatusText(displayHere: StageDisplayValue): string {
  return STAGE_DISPLAY_LABELS[displayHere]
}

/** Text colour for a shown stage status: amber while in promotion or awaiting approval (R7.5). */
export function stageDisplayClass(display: StageDisplayValue): string {
  switch (display) {
    case 'awaiting_approval':
      return 'font-medium text-amber-700'
    case 'in_promotion':
      return 'text-amber-700'
    case 'deployed':
    case 'not_present':
      return 'text-muted-foreground'
    default: {
      const unreachable: never = display
      return unreachable
    }
  }
}

export function stageLabel(stage: StageSummary | undefined, fallback: string): string {
  if (!stage) return fallback
  return stage.environmentLabel ? `${stage.environmentLabel} (${stage.envBranch})` : stage.envBranch
}

/* --------------------------------------------------------------- API calls */

export type StepOutcome = {
  ok: boolean
  status: number
  /** Present on 202/200 and on 409s that still carry the records (merge_conflict, blocked_merge, branches_diverged). */
  promotion: Promotion | null
  run: PipelineRun | null
  conflicts: PromotionConflictView[]
  error: string | null
  code: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/** Reads a promotion API response, keeping the records a 409 carries. */
export function readStepOutcome(status: number, ok: boolean, body: unknown, fallback: string): StepOutcome {
  const record = asRecord(body)
  const promotion = typeof record.promotion === 'object' && record.promotion !== null ? (record.promotion as Promotion) : null
  const run = typeof record.run === 'object' && record.run !== null ? (record.run as PipelineRun) : null
  const conflicts = Array.isArray(record.conflicts) ? (record.conflicts as PromotionConflictView[]) : []
  const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : null
  return {
    ok,
    status,
    promotion,
    run,
    conflicts,
    error: ok ? null : (message ?? fallback),
    code: typeof record.code === 'string' ? record.code : null,
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>

/** POSTs a promotion action. Never throws on an HTTP error; network failures become an error outcome. */
export async function postPromotionAction(
  fetcher: FetchLike,
  url: string,
  payload: unknown,
  fallback: string,
): Promise<StepOutcome> {
  try {
    const response = await fetcher(url, {
      method: 'POST',
      ...(payload === undefined ? {} : { body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } }),
    })
    const body: unknown = await response.json().catch(() => null)
    return readStepOutcome(response.status, response.ok, body, fallback)
  } catch {
    return readStepOutcome(0, false, null, fallback)
  }
}

export function projectApi(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}`
}

export function promotionApi(projectId: string, promotionId: string, action: string): string {
  return `${projectApi(projectId)}/promotions/${encodeURIComponent(promotionId)}/${action}`
}

export function pipelineBoardPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/pipeline`
}
