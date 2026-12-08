/**
 * Browser-safe helpers for the pipeline setup screen (task 18.6).
 * Pure functions only, so they can be tested without a DOM. The server
 * re-checks every rule; these give inline messages before a save (R13.1-R13.4).
 */

import type { StageRunnability } from './pipelines'
import type { Pipeline } from './types'

/** The Main_Branch name OpenDeploy proposes (R13.2). */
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
}

export type StageIssue = { index: number; message: string }

export type DraftCheck = { pipeline: string | null; stages: StageIssue[] }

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
  }))
}

/** Two empty rows, the last proposing `main` as the Main_Branch (R13.1, R13.2). */
export function initialDrafts(): StageDraft[] {
  return [
    { key: newDraftKey(), stageId: null, environmentId: '', envBranch: '', autoValidate: false },
    { key: newDraftKey(), stageId: null, environmentId: '', envBranch: PROPOSED_MAIN_BRANCH, autoValidate: false },
  ]
}

/** The Main_Branch is the last stage's branch (R13.2). */
export function mainBranchOf(drafts: readonly StageDraft[]): string {
  return drafts.length === 0 ? PROPOSED_MAIN_BRANCH : drafts[drafts.length - 1].envBranch.trim()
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
  stages.sort((a, b) => a.index - b.index)
  return { pipeline, stages }
}

export function hasIssues(check: DraftCheck): boolean {
  return check.pipeline !== null || check.stages.length > 0
}

/** The body for `POST /api/projects/[id]/pipeline`. */
export function buildSaveBody(drafts: readonly StageDraft[]): {
  stages: { environmentId: string; envBranch: string; autoValidate: boolean }[]
  mainBranch: string
} {
  return {
    stages: drafts.map((d) => ({ environmentId: d.environmentId, envBranch: d.envBranch.trim(), autoValidate: d.autoValidate })),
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
    return stage !== undefined && stage.environmentId === d.environmentId && stage.envBranch === d.envBranch.trim()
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
