// Shared pieces of the Pipeline_Canvas edit dialogs (project-page-ux R4, R5).
// Both dialogs save the whole stage list through the existing
// `POST /api/projects/[id]/pipeline`, so every server rule still applies.

import { requestJson } from '@/lib/environments/settings-view'
import { buildSaveBody, type StageDraft } from '@/lib/pipeline/pipeline-setup-view'
import { projectApi } from '@/lib/pipeline/pipeline-view'
import type { Pipeline } from '@/lib/pipeline/types'

export type PipelineSaveResponse = { pipeline: Pipeline; missingBranches: string[] }

export const FIELD_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive disabled:opacity-50'

/** What a dialog reports after a successful save: the card to focus and the live-region text (R4.11, R5.8, R6.3). */
export type StageEditDone = { focusStageId: string | null; announcement: string }

export function pipelineUrl(projectId: string): string {
  return `${projectApi(projectId)}/pipeline`
}

/** Saves `drafts` as the project's pipeline. A refusal throws with the server message. */
export function saveStages(projectId: string, drafts: readonly StageDraft[]): Promise<PipelineSaveResponse> {
  return requestJson<PipelineSaveResponse>(
    pipelineUrl(projectId),
    { method: 'POST', body: JSON.stringify(buildSaveBody(drafts)) },
    'Could not save the pipeline.',
  )
}

/** Creates missing Environment_Branches from the Main_Branch, as the Pipeline setup page does (R4.10). */
export function createBranches(projectId: string, branches: readonly string[]): Promise<{ created: string[]; errors: string[] }> {
  return requestJson<{ created: string[]; errors: string[] }>(
    `${pipelineUrl(projectId)}/branches`,
    { method: 'POST', body: JSON.stringify({ branches }) },
    'Could not create the branches.',
  )
}

/** The saved stage id of an Environment; storage may assign new ids on save, so stages are matched by Environment. */
export function stageIdForEnvironment(pipeline: Pipeline | null | undefined, environmentId: string | null | undefined): string | null {
  if (!pipeline || !environmentId) return null
  return pipeline.stages.find((stage) => stage.environmentId === environmentId)?.id ?? null
}

/** A stage's name in sentences: the Environment label, else its branch. */
export function stageLabel(stage: { environmentLabel: string | null; envBranch: string } | undefined, fallback = 'stage'): string {
  return stage ? (stage.environmentLabel ?? stage.envBranch) : fallback
}

export function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}
