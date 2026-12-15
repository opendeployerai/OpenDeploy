/**
 * Browser-safe helpers for the pipeline setup screen (task 18.6).
 * Pure functions only, so they can be tested without a DOM. The server
 * re-checks every rule; these give inline messages before a save (R13.1-R13.4).
 */

import { validatePipelineGraph, type GraphIssue, type StageNode, type StageType } from './graph'
import type { StageRunnability } from './pipelines'
import type { Pipeline } from './types'

/** The Main_Branch name OpenDeployer proposes (R13.2). */
export const PROPOSED_MAIN_BRANCH = 'main'
export const MIN_STAGES = 2

const RESERVED_PREFIXES = ['feature/', 'promotion/'] as const

const DUPLICATE_MESSAGE = 'Each environment and each environment branch can appear once per pipeline.'
const RESERVED_MESSAGE = 'The prefixes "feature/" and "promotion/" are reserved for feature and promotion branches.'

/** One row of the editor. `stageId` is set for rows that are already saved. */
export type StageDraft = {
  key: string
  stageId: string | null
  environmentId: string
  envBranch: string
  autoValidate: boolean
  /**
   * The `key` of the row this stage promotes into, or null for the
   * Production_Stage (R2.2). Absent means the row at the next index (none for
   * the last), as the save route reads an omitted destination.
   */
  destinationKey?: string | null
  /** Absent means `production` without a destination, `build` at index 0, and `test` otherwise. */
  stageType?: StageType
}

/** A row whose destination and type are explicit, as the screen edits them. */
export type ResolvedDraft = StageDraft & { destinationKey: string | null; stageType: StageType }

export type StageIssue = { index: number; message: string }

/**
 * `pipeline` is a list-level rule message; `graph` holds the loop and
 * production-count messages from `validatePipelineGraph` (R2.3, R2.4); stage
 * messages are one per row.
 */
export type DraftCheck = { pipeline: string | null; graph?: string[]; stages: StageIssue[] }

export const STAGE_TYPE_OPTIONS: readonly { value: StageType; label: string }[] = [
  { value: 'build', label: 'Build' },
  { value: 'test', label: 'Test' },
  { value: 'production', label: 'Production' },
]

/** Every row with an explicit destination and type, filling absent ones the way the save route does. */
export function resolveDrafts(drafts: readonly StageDraft[]): ResolvedDraft[] {
  return drafts.map((draft, i) => {
    const destinationKey = draft.destinationKey !== undefined ? draft.destinationKey : i < drafts.length - 1 ? drafts[i + 1].key : null
    const stageType: StageType = draft.stageType ?? (destinationKey === null ? 'production' : i === 0 ? 'build' : 'test')
    return { ...draft, destinationKey, stageType }
  })
}

/** The graph of the rows: each node's id is the row `key` and its position the row index. */
export function draftGraph(drafts: readonly StageDraft[]): StageNode[] {
  return resolveDrafts(drafts).map((draft, position) => ({
    id: draft.key,
    position,
    destinationStageId: draft.destinationKey,
    stageType: draft.stageType,
  }))
}

/** Index of the Production_Stage row: the first row without a destination, else the last row. */
export function productionIndex(drafts: readonly StageDraft[]): number {
  const index = resolveDrafts(drafts).findIndex((draft) => draft.destinationKey === null)
  return index === -1 ? drafts.length - 1 : index
}

/** True when the row at `index` promotes into no other stage. */
export function isProductionDraft(drafts: readonly StageDraft[], index: number): boolean {
  return resolveDrafts(drafts)[index]?.destinationKey === null
}

/** A short name for a row in messages and selects: its branch, else "Stage N". */
export function draftName(drafts: readonly StageDraft[], index: number): string {
  const branch = drafts[index]?.envBranch.trim() ?? ''
  return branch !== '' ? branch : `Stage ${index + 1}`
}

/**
 * Applies a new destination to the row at `index`. Choosing "Production
 * (end)" makes the row's type Production; leaving production makes it Test,
 * so the type rule (R2.5) holds unless the user changes the type afterwards.
 */
export function setDestination(drafts: readonly StageDraft[], index: number, destinationKey: string | null): ResolvedDraft[] {
  return resolveDrafts(drafts).map((draft, i) => {
    if (i !== index) return draft
    const stageType: StageType =
      destinationKey === null ? 'production' : draft.stageType === 'production' ? 'test' : draft.stageType
    return { ...draft, destinationKey, stageType }
  })
}

/**
 * Removes the row at `index`. Rows that promoted into it promote into its
 * destination instead; a row that becomes the end of the pipeline that way
 * gets the Production type.
 */
export function removeDraft(drafts: readonly StageDraft[], index: number): ResolvedDraft[] {
  const resolved = resolveDrafts(drafts)
  const removed = resolved[index]
  if (!removed) return resolved
  return resolved
    .filter((_, i) => i !== index)
    .map((draft) => {
      if (draft.destinationKey !== removed.key) return draft
      const destinationKey = removed.destinationKey
      return { ...draft, destinationKey, stageType: destinationKey === null ? 'production' : draft.stageType }
    })
}

/** A new Test row placed before the Production_Stage, promoting into it. */
export function addDraft(drafts: readonly StageDraft[], key: string = newDraftKey()): ResolvedDraft[] {
  const resolved = resolveDrafts(drafts)
  const production = resolved.length === 0 ? -1 : productionIndex(resolved)
  const row: ResolvedDraft = {
    key,
    stageId: null,
    environmentId: '',
    envBranch: '',
    autoValidate: false,
    destinationKey: production === -1 ? null : resolved[production].key,
    stageType: production === -1 ? 'production' : 'test',
  }
  const at = production === -1 ? 0 : production
  return [...resolved.slice(0, at), row, ...resolved.slice(at)]
}

/** One sentence per graph issue, naming rows by `draftName` (R2.3, R2.4, R2.5). */
export function graphIssueMessage(issue: GraphIssue, drafts: readonly StageDraft[]): string {
  const name = (key: string) => {
    const index = drafts.findIndex((d) => d.key === key)
    return index === -1 ? key : draftName(drafts, index)
  }
  switch (issue.kind) {
    case 'production_count':
      return issue.count === 0
        ? 'Every stage promotes into another, so there is no production stage. Set one stage to "Production (end)".'
        : `A pipeline needs exactly one production stage; ${issue.count} stages promote into no other stage.`
    case 'loop':
      return `These stages promote into each other in a loop: ${[...issue.stageIds, issue.stageIds[0]].map(name).join(' → ')}.`
    case 'production_type':
      return isProductionKey(drafts, issue.stageId)
        ? 'The production stage must have the Production stage type.'
        : 'Only the production stage can have the Production stage type.'
    case 'unknown_destination':
      return 'This stage promotes into a stage that is no longer in the list.'
  }
}

function isProductionKey(drafts: readonly StageDraft[], key: string): boolean {
  return resolveDrafts(drafts).some((d) => d.key === key && d.destinationKey === null)
}

let nextKey = 0
/** A key that is stable for a row while it is edited, moved, or removed. */
export function newDraftKey(): string {
  nextKey += 1
  return `draft-${nextKey}`
}

/** Editor rows for a saved pipeline, in order. */
export function draftsFromPipeline(pipeline: Pipeline | null): StageDraft[] {
  if (!pipeline) return []
  return pipeline.stages.map((stage) => ({
    key: stage.id,
    stageId: stage.id,
    environmentId: stage.environmentId,
    envBranch: stage.envBranch,
    autoValidate: stage.autoValidate,
    // Saved rows are keyed by stage id, so the destination stage id is the destination row's key.
    destinationKey: stage.destinationStageId,
    stageType: stage.stageType,
  }))
}

/** Two empty rows, the first promoting into the second, which proposes `main` as the Main_Branch (R13.1, R13.2). */
export function initialDrafts(): StageDraft[] {
  const first = newDraftKey()
  const last = newDraftKey()
  return [
    { key: first, stageId: null, environmentId: '', envBranch: '', autoValidate: false, destinationKey: last, stageType: 'build' },
    { key: last, stageId: null, environmentId: '', envBranch: PROPOSED_MAIN_BRANCH, autoValidate: false, destinationKey: null, stageType: 'production' },
  ]
}

/** The Main_Branch is the Production_Stage's branch (R13.2, R2.1). */
export function mainBranchOf(drafts: readonly StageDraft[]): string {
  return drafts.length === 0 ? PROPOSED_MAIN_BRANCH : drafts[productionIndex(drafts)].envBranch.trim()
}

/** Folds ASCII case the way the server does for the reserved-prefix rule. */
function isReserved(name: string): boolean {
  const folded = name.replace(/[A-Z]/g, (c) => c.toLowerCase())
  return RESERVED_PREFIXES.some((prefix) => folded.startsWith(prefix))
}

/** Checks the rules the editor can check without Git (R13.1, R13.3, R13.4). Messages are per stage. */
export function checkDrafts(drafts: readonly StageDraft[]): DraftCheck {
  const stages: StageIssue[] = []
  const add = (index: number, message: string) => {
    if (!stages.some((issue) => issue.index === index)) stages.push({ index, message })
  }
  const pipeline = drafts.length < MIN_STAGES ? `A pipeline needs at least ${MIN_STAGES} stages.` : null

  const envs = new Set<string>()
  const branches = new Set<string>()
  drafts.forEach((draft, index) => {
    const branch = draft.envBranch.trim()
    if (draft.environmentId === '') add(index, 'Choose an environment.')
    else if (envs.has(draft.environmentId)) add(index, DUPLICATE_MESSAGE)
    envs.add(draft.environmentId)

    if (branch === '') add(index, 'Enter a branch name.')
    else if (branches.has(branch)) add(index, DUPLICATE_MESSAGE)
    else if (isReserved(branch)) add(index, RESERVED_MESSAGE)
    branches.add(branch)
  })

  // R2.3 to R2.5: every graph issue at once, so the screen shows them together.
  const graph: string[] = []
  const indexByKey = new Map(drafts.map((d, i) => [d.key, i]))
  for (const issue of validatePipelineGraph(draftGraph(drafts))) {
    const message = graphIssueMessage(issue, drafts)
    if (issue.kind === 'production_type' || issue.kind === 'unknown_destination') {
      const index = indexByKey.get(issue.stageId)
      if (index !== undefined) add(index, message)
    } else {
      graph.push(message)
    }
  }
  stages.sort((a, b) => a.index - b.index)
  return { pipeline, graph, stages }
}

export function hasIssues(check: DraftCheck): boolean {
  return check.pipeline !== null || (check.graph?.length ?? 0) > 0 || check.stages.length > 0
}

export type SaveStage = {
  environmentId: string
  envBranch: string
  autoValidate: boolean
  stageType: StageType
  /** The Environment id of the stage this one promotes into; null for the Production_Stage. */
  destinationEnvironmentId: string | null
}

/** The body for `POST /api/projects/[id]/pipeline`, naming each destination by Environment id. */
export function buildSaveBody(drafts: readonly StageDraft[]): { stages: SaveStage[]; mainBranch: string } {
  const resolved = resolveDrafts(drafts)
  const envByKey = new Map(resolved.map((d) => [d.key, d.environmentId]))
  return {
    stages: resolved.map((d) => ({
      environmentId: d.environmentId,
      envBranch: d.envBranch.trim(),
      autoValidate: d.autoValidate,
      stageType: d.stageType,
      destinationEnvironmentId: d.destinationKey === null ? null : (envByKey.get(d.destinationKey) ?? d.destinationKey),
    })),
    mainBranch: mainBranchOf(drafts),
  }
}

/** Moves the row at `from` to `to`, clamping `to`. Out-of-range `from` returns a copy. */
export function moveDraft<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]
  if (from < 0 || from >= next.length) return next
  const target = Math.max(0, Math.min(next.length - 1, to))
  const [moved] = next.splice(from, 1)
  next.splice(target, 0, moved)
  return next
}

/**
 * True when the rows are the saved stages with only their order changed, so the
 * reorder route can save the move without re-validating the whole list (R13.9).
 */
export function isOrderOnlyChange(pipeline: Pipeline | null, drafts: readonly StageDraft[]): boolean {
  if (!pipeline || drafts.length !== pipeline.stages.length) return false
  const saved = new Map(pipeline.stages.map((s) => [s.id, s]))
  return drafts.every((d) => {
    const stage = d.stageId === null ? undefined : saved.get(d.stageId)
    return (
      stage !== undefined &&
      stage.environmentId === d.environmentId &&
      stage.envBranch === d.envBranch.trim() &&
      // A row without an explicit destination or type follows the list order, so it is never order-only.
      d.destinationKey === stage.destinationStageId &&
      d.stageType === stage.stageType
    )
  })
}

/** Ids of the saved rows, in their current order, for the reorder route. */
export function orderedStageIds(drafts: readonly StageDraft[]): string[] {
  return drafts.flatMap((d) => (d.stageId === null ? [] : [d.stageId]))
}

/** Text and tone for a stage's runnability badge (R13.8, R13.10, R13.11). */
export function runnabilityBadge(runnability: StageRunnability): { text: string; runnable: boolean; hint: string | null } {
  if (runnability.runnable) return { text: 'Runnable', runnable: true, hint: null }
  switch (runnability.reason) {
    case 'branch_missing':
      return { text: 'Branch missing', runnable: false, hint: runnability.message }
    case 'env_removed':
      return { text: 'Environment removed', runnable: false, hint: runnability.message }
    case 'env_unavailable':
      return { text: 'Environment unavailable', runnable: false, hint: runnability.message }
  }
}

/** Names the stage's position: the last stage is the Production_Stage (R13.2). */
export function stageRole(index: number, total: number): string {
  return index === total - 1 ? 'Production stage (main branch)' : `Stage ${index + 1}`
}

/** The prompt text for branches that do not exist yet (R13.5). */
export function missingBranchesPrompt(missing: readonly string[], mainBranch: string): string {
  if (missing.length === 0) return ''
  const names = missing.join(', ')
  return missing.length === 1
    ? `The branch ${names} does not exist. Create it from ${mainBranch}?`
    : `These branches do not exist: ${names}. Create them from ${mainBranch}?`
}
