/**
 * Pure helpers for adding and removing stages on the Pipeline_Canvas
 * (project-page-ux R4, R5). They build a new stage list from the saved
 * pipeline's drafts (`draftsFromPipeline`) and reuse the Pipeline setup page's
 * helpers, so the canvas and the setup page save the same shape through
 * `buildSaveBody`. The server re-checks every rule; the blockers here are hints.
 */

import { hasReservedPrefix, isValidBranchName } from '@/lib/git/refs'
import type { DiagramRunSummary } from './diagram-view'
import type { StageType } from './graph'
import {
  draftName,
  MIN_STAGES,
  removeDraft,
  resolveDrafts,
  type ResolvedDraft,
  type StageDraft,
} from './pipeline-setup-view'

/** Where an Add_Stage_Control sits: on the connector A→B, or before a stage nothing promotes into. */
export type AddPosition =
  | { kind: 'connector'; fromKey: string; toKey: string }
  | { kind: 'before'; targetKey: string }

export type EditBlocker = { reason: string } | null

/** `activeFromKeys` holds the draft keys (stage ids) that have an Active_Promotion. */
export type EditContext = { drafts: readonly StageDraft[]; activeFromKeys: ReadonlySet<string> }

/** Run statuses that mean the promotion from the run's source stage has not finished. */
const ACTIVE_RUN_STATUSES: ReadonlySet<DiagramRunSummary['status']> = new Set(['running', 'awaiting_approval'])

export const MIN_STAGES_REASON = `A pipeline needs at least ${MIN_STAGES} stages.`
export const PRODUCTION_STAGE_REASON = 'Production stage'

/** Keys of the drafts that some other draft promotes into. */
function targetKeys(drafts: readonly ResolvedDraft[]): Set<string> {
  const targets = new Set<string>()
  for (const d of drafts) if (d.destinationKey !== null) targets.add(d.destinationKey)
  return targets
}

/** One `before` per stage nothing promotes into, and one `connector` per stage with a destination (R4.1). */
export function addPositions(drafts: readonly StageDraft[]): AddPosition[] {
  const resolved = resolveDrafts(drafts)
  const targets = targetKeys(resolved)
  const positions: AddPosition[] = []
  for (const d of resolved) {
    if (!targets.has(d.key)) positions.push({ kind: 'before', targetKey: d.key })
    if (d.destinationKey !== null) positions.push({ kind: 'connector', fromKey: d.key, toKey: d.destinationKey })
  }
  return positions
}

/** Environments that are not already a stage, in their original order (R4.4). */
export function availableEnvironments<E extends { id: string }>(environments: readonly E[], drafts: readonly StageDraft[]): E[] {
  const used = new Set(drafts.map((d) => d.environmentId))
  return environments.filter((env) => !used.has(env.id))
}

/**
 * A branch name derived from an Environment label that passes
 * `isValidBranchName`, has no reserved prefix, and is not in `taken` (R4.5).
 */
export function proposeBranch(label: string, taken: readonly string[]): string {
  let base = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (base.endsWith('.lock')) base = `${base.slice(0, -'.lock'.length)}-lock`
  if (base === '') base = 'env'
  else if (hasReservedPrefix(base)) base = `env-${base}`
  if (!isValidBranchName(base).ok) base = 'env'

  const takenSet = new Set(taken)
  if (!takenSet.has(base)) return base
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`
    if (!takenSet.has(candidate)) return candidate
  }
}

/**
 * The drafts with a new stage at `position` (R4.6, R4.7). On `connector A→B`
 * the new stage promotes into B and A promotes into it; on `before S` the new
 * stage promotes into S and no other stage changes. The new row is placed just
 * before its destination. An unknown position returns the drafts unchanged.
 */
export function insertStage(
  drafts: readonly StageDraft[],
  position: AddPosition,
  stage: { key: string; environmentId: string; envBranch: string },
): ResolvedDraft[] {
  const resolved = resolveDrafts(drafts)
  const destinationKey = position.kind === 'connector' ? position.toKey : position.targetKey
  const at = resolved.findIndex((d) => d.key === destinationKey)
  if (at === -1) return resolved

  let stageType: StageType = 'test'
  let rows = resolved
  if (position.kind === 'connector') {
    const from = resolved.find((d) => d.key === position.fromKey)
    if (!from || from.destinationKey !== position.toKey) return resolved
    rows = resolved.map((d) => (d.key === position.fromKey ? { ...d, destinationKey: stage.key } : d))
  } else if (!targetKeys(resolved).has(position.targetKey)) {
    stageType = 'build'
  }

  const row: ResolvedDraft = {
    key: stage.key,
    stageId: null,
    environmentId: stage.environmentId,
    envBranch: stage.envBranch,
    autoValidate: false,
    destinationKey,
    stageType,
  }
  return [...rows.slice(0, at), row, ...rows.slice(at)]
}

/** The drafts without the stage `key`; stages that promoted into it promote into its destination (R5.3). */
export function removeStage(drafts: readonly StageDraft[], key: string): ResolvedDraft[] {
  const index = drafts.findIndex((d) => d.key === key)
  return index === -1 ? resolveDrafts(drafts) : removeDraft(drafts, index)
}

function activeReason(drafts: readonly StageDraft[], key: string): string {
  const index = drafts.findIndex((d) => d.key === key)
  return `A promotion from ${index === -1 ? key : draftName(drafts, index)} is running.`
}

/** Why the Add_Stage_Control at `position` is disabled, or null (R4.9). */
export function addBlocker(position: AddPosition, ctx: EditContext): EditBlocker {
  if (position.kind === 'connector' && ctx.activeFromKeys.has(position.fromKey)) {
    return { reason: activeReason(ctx.drafts, position.fromKey) }
  }
  return null
}

/** Why the remove control of stage `key` is disabled, or null (R5.5, R5.6). */
export function removeBlocker(key: string, ctx: EditContext): EditBlocker {
  const resolved = resolveDrafts(ctx.drafts)
  const stage = resolved.find((d) => d.key === key)
  if (stage && stage.destinationKey === null) return { reason: PRODUCTION_STAGE_REASON }
  if (ctx.drafts.length <= MIN_STAGES) return { reason: MIN_STAGES_REASON }
  if (ctx.activeFromKeys.has(key)) return { reason: activeReason(ctx.drafts, key) }
  const feeder = resolved.find((d) => d.destinationKey === key && ctx.activeFromKeys.has(d.key))
  if (feeder) return { reason: activeReason(ctx.drafts, feeder.key) }
  return null
}

/**
 * Stage ids with an Active_Promotion, read from every stage's `recentRuns`:
 * runs still `running` or awaiting confirmation (shown as `awaiting_approval`)
 * count for their source stage. Saved drafts are keyed by stage id.
 */
export function activeFromKeys(
  stages: readonly { recentRuns: readonly Pick<DiagramRunSummary, 'sourceStageId' | 'status'>[] }[],
): Set<string> {
  const keys = new Set<string>()
  for (const stage of stages) {
    for (const run of stage.recentRuns) if (ACTIVE_RUN_STATUSES.has(run.status)) keys.add(run.sourceStageId)
  }
  return keys
}
