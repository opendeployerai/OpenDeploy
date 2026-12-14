// Per-stage data for the Pipeline_Diagram (pipeline-project-ux-and-org-tracking
// R1.5, R1.9, R1.10, R1.13): Stage_Status from the latest Pipeline_Run into
// each stage, Ahead_Count and Behind_Count story ids, and Environment
// availability with a reason.
//
// Pure functions with type-only imports, so the route, the diagram component,
// and the tests can share them.

import type { Availability } from '@/lib/environments/registry'
import { stageCounts, stageStatus, type StageStatus } from './diagram'
import type { StageNode } from './graph'
import type { PipelineRunViewStatus } from './runs'
import type { BoardColumn } from './status'
import type { PipelineRun } from './types'

/** How many of a stage's latest runs the diagram's side sheet lists (R1.8). */
export const RECENT_RUNS_PER_STAGE = 5

/** A run as the diagram needs it; `viewStatus` is the derived status, when known (R7.5). */
export type DiagramRunInput = Pick<
  PipelineRun,
  'id' | 'promotionId' | 'sourceStageId' | 'destStageId' | 'storyIds' | 'status' | 'startedAt' | 'finishedAt'
> & { viewStatus?: PipelineRunViewStatus }

export type DiagramRunSummary = {
  id: string
  promotionId: string
  sourceStageId: string
  destStageId: string
  storyIds: string[]
  /** The derived status (stored status, or `awaiting_approval`). */
  status: PipelineRunViewStatus
  startedAt: string
  finishedAt: string | null
}

/** Environment availability of a stage, with a reason to show on the Stage_Card (R1.10). */
export type StageAvailability =
  | { available: true }
  | {
      available: false
      reason: 'removed' | 'not_authorized' | 'disconnected' | 'orgs_unknown'
      message: string
      loginCommand: string | null
    }

/** The per-stage fields the pipeline GET response adds for the diagram. */
export type DiagramStageFields = {
  /** Stage_Status from the latest Pipeline_Run into this stage (R1.9). */
  status: StageStatus
  latestRun: DiagramRunSummary | null
  /** Up to RECENT_RUNS_PER_STAGE runs into this stage, latest first (R1.8). */
  recentRuns: DiagramRunSummary[]
  /** Ahead and behind User_Story ids on the connector out of this stage; null for the Production_Stage (R1.5). */
  counts: { ahead: string[]; behind: string[] } | null
  availability: StageAvailability
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Orders runs latest first: by `startedAt` time, then by id descending so the
 * order is total and stable when two runs start in the same millisecond.
 * An unparsable `startedAt` sorts as the oldest.
 */
export function compareRunsLatestFirst(a: Pick<PipelineRun, 'id' | 'startedAt'>, b: Pick<PipelineRun, 'id' | 'startedAt'>): number {
  const ta = Date.parse(a.startedAt)
  const tb = Date.parse(b.startedAt)
  const na = Number.isNaN(ta) ? -Infinity : ta
  const nb = Number.isNaN(tb) ? -Infinity : tb
  if (na !== nb) return nb > na ? 1 : -1
  return compareStrings(b.id, a.id)
}

/** Runs whose destination is each stage, latest first. Stages no run targeted have no entry. */
export function runsByDestination<R extends Pick<PipelineRun, 'id' | 'startedAt' | 'destStageId'>>(
  runs: readonly R[],
): Map<string, R[]> {
  const byStage = new Map<string, R[]>()
  for (const run of runs) {
    const list = byStage.get(run.destStageId)
    if (list) list.push(run)
    else byStage.set(run.destStageId, [run])
  }
  for (const list of byStage.values()) list.sort(compareRunsLatestFirst)
  return byStage
}

/** The latest Pipeline_Run whose destination is `stageId`, or null when none targeted it (R1.9). */
export function latestRunIntoStage<R extends Pick<PipelineRun, 'id' | 'startedAt' | 'destStageId'>>(
  runs: readonly R[],
  stageId: string,
): R | null {
  let latest: R | null = null
  for (const run of runs) {
    if (run.destStageId !== stageId) continue
    if (latest === null || compareRunsLatestFirst(run, latest) < 0) latest = run
  }
  return latest
}

/** True while any run is still running, so the diagram refreshes every 3 seconds (R1.13). */
export function anyRunActive(runs: readonly Pick<PipelineRun, 'status'>[]): boolean {
  return runs.some((run) => run.status === 'running')
}

/** Stage id to the ids of the User_Stories present there, read from the board's cells (R22.1 rule). */
export function presenceFromBoard(board: readonly BoardColumn[]): Map<string, Set<string>> {
  const presence = new Map<string, Set<string>>()
  for (const column of board) presence.set(column.stage.id, new Set())
  for (const column of board) {
    for (const card of column.cards) {
      for (const cell of card.byStage) {
        if (!cell.present) continue
        let set = presence.get(cell.stageId)
        if (!set) presence.set(cell.stageId, (set = new Set()))
        set.add(card.story.id)
      }
    }
  }
  return presence
}

/**
 * The Stage_Card availability from the Environment's availability (R1.10).
 * `env` is null when the Environment no longer exists or belongs to the other
 * mode; `envAvailability` is null when the org list could not be read.
 */
export function stageAvailability(
  env: { label: string } | null,
  envAvailability: Availability | null,
): StageAvailability {
  if (env === null) {
    return { available: false, reason: 'removed', message: 'The environment for this stage was removed.', loginCommand: null }
  }
  if (envAvailability === null) {
    return {
      available: false,
      reason: 'orgs_unknown',
      message: `The org list could not be read, so ${env.label} cannot be checked.`,
      loginCommand: null,
    }
  }
  if (envAvailability.available) return { available: true }
  const login = envAvailability.loginCommand ? ` Log in again with: ${envAvailability.loginCommand}` : ''
  switch (envAvailability.reason) {
    case 'removed':
      return { available: false, reason: 'removed', message: `The environment ${env.label} was removed.`, loginCommand: null }
    case 'not_authorized':
      return {
        available: false,
        reason: 'not_authorized',
        message: `The org of ${env.label} is not authorized.${login}`,
        loginCommand: envAvailability.loginCommand,
      }
    case 'disconnected':
      return {
        available: false,
        reason: 'disconnected',
        message: `The org of ${env.label} is disconnected.${login}`,
        loginCommand: envAvailability.loginCommand,
      }
  }
}

function summarize(run: DiagramRunInput): DiagramRunSummary {
  return {
    id: run.id,
    promotionId: run.promotionId,
    sourceStageId: run.sourceStageId,
    destStageId: run.destStageId,
    storyIds: [...run.storyIds],
    status: run.viewStatus ?? run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  }
}

/**
 * The diagram fields of every stage, keyed by stage id. `availability` maps a
 * stage id to its Stage_Card availability; a stage missing from it counts as
 * available. Counts follow `stageCounts` with presence from the board.
 */
export function diagramStageFields(input: {
  stages: readonly StageNode[]
  board: readonly BoardColumn[]
  runs: readonly DiagramRunInput[]
  availability: ReadonlyMap<string, StageAvailability>
}): Map<string, DiagramStageFields> {
  const counts = stageCounts(input.stages, presenceFromBoard(input.board))
  const byDest = runsByDestination(input.runs)
  const result = new Map<string, DiagramStageFields>()
  for (const stage of input.stages) {
    const runs = byDest.get(stage.id) ?? []
    const latest = runs[0] ?? null
    result.set(stage.id, {
      status: stageStatus(latest),
      latestRun: latest ? summarize(latest) : null,
      recentRuns: runs.slice(0, RECENT_RUNS_PER_STAGE).map(summarize),
      counts: counts.get(stage.id) ?? null,
      availability: input.availability.get(stage.id) ?? { available: true },
    })
  }
  return result
}
