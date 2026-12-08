// Pipeline_Run recording (R15). The Promotion_Runner calls this service to
// open a run when a Promotion starts or is retried, record each step's result
// and log lines, and close the run with a final status. It also reports each
// Promotion with its latest run's status for the history screens.
//
// This module never runs Git or touches the file system: every read and write
// goes through the Storage_Interface (R2.5), and `pipelineRuns.appendLog`
// redacts and caps each log line before it is stored.

import { getStorage, type Storage } from '@/lib/storage'
import type {
  MergeResult,
  PipelineRun,
  PipelineRunLog,
  PipelineRunStatus,
  Promotion,
} from './types'

/** Every Pipeline_Run status (R15.2). */
export const PIPELINE_RUN_STATUSES: readonly PipelineRunStatus[] = [
  'running',
  'blocked',
  'failed',
  'succeeded',
  'canceled',
]

/** A status a run cannot leave once reached. */
export type FinalRunStatus = Exclude<PipelineRunStatus, 'running'>

export function isFinalRunStatus(status: PipelineRunStatus): status is FinalRunStatus {
  return status !== 'running'
}

export type RunRecorderErrorReason = 'run_not_found' | 'run_finished' | 'promotion_not_found'

export class RunRecorderError extends Error {
  constructor(
    readonly reason: RunRecorderErrorReason,
    message: string,
  ) {
    super(message)
    this.name = 'RunRecorderError'
  }
}

export type LogLevel = PipelineRunLog['level']

/** A Promotion with the status of its latest Pipeline_Run (R15.4). */
export type PromotionWithRun = Promotion & {
  /** `null` when the promotion has no run yet. */
  latestRunId: string | null
  latestRunStatus: PipelineRunStatus | null
  runCount: number
}

/** Everything the run screen shows (R15.5). */
export type PipelineRunDetail = {
  run: PipelineRun
  /** The created deployment's current status, or `null` before one exists. */
  deployment: { id: string; status: string } | null
  logs: PipelineRunLog[]
}

export interface RunRecorder {
  /** Opens a running run for the promotion's current fields (R15.1). Used on start and on retry. */
  start(promotion: Promotion): Promise<PipelineRun>
  /** Appends one step log line (redacted and capped by storage). */
  log(runId: string, step: string, level: LogLevel, message: string): Promise<void>
  /** Records one Feature_Branch merge result, replacing an earlier result for the same story (R15.3). */
  recordMerge(runId: string, result: MergeResult): Promise<PipelineRun>
  recordDeployment(runId: string, deploymentId: string): Promise<PipelineRun>
  recordValidation(runId: string, result: 'passed' | 'failed'): Promise<PipelineRun>
  recordEnvMerge(runId: string, result: 'merged' | 'conflict'): Promise<PipelineRun>
  /**
   * Closes the run with a final status and finish time. A succeeded run marks
   * its Promotion completed (R15.4). The run is kept (R15.6).
   */
  finish(runId: string, status: FinalRunStatus, message?: string): Promise<PipelineRun>
  /** The promotion's runs, latest first. */
  history(projectId: string, promotionId: string): Promise<PipelineRun[]>
  /** The project's promotions, each with its latest run's status (R15.4). */
  listPromotions(projectId: string): Promise<PromotionWithRun[]>
  /** One run of the project with its deployment status and step log, or `null` (R15.5). */
  detail(projectId: string, runId: string): Promise<PipelineRunDetail | null>
}

export type RunRecorderDeps = {
  storage?: () => Storage
  now?: () => Date
}

export function createRunRecorder(deps: RunRecorderDeps = {}): RunRecorder {
  const storage = deps.storage ?? getStorage
  const now = deps.now ?? (() => new Date())
  const timestamp = () => now().toISOString()

  /** Loads a run that may still change; finished runs are history and stay as they are. */
  async function openRun(runId: string): Promise<PipelineRun> {
    const run = await storage().pipelineRuns.get(runId)
    if (!run) throw new RunRecorderError('run_not_found', `No pipeline run has the id ${runId}.`)
    if (isFinalRunStatus(run.status)) {
      throw new RunRecorderError('run_finished', `Pipeline run ${runId} already finished as ${run.status}.`)
    }
    return run
  }

  async function log(runId: string, step: string, level: LogLevel, message: string): Promise<void> {
    await storage().pipelineRuns.appendLog(runId, { step, level, message, at: timestamp() })
  }

  async function update(runId: string, patch: Partial<PipelineRun>): Promise<PipelineRun> {
    await openRun(runId)
    return storage().pipelineRuns.update(runId, patch)
  }

  return {
    async start(promotion) {
      const run = await storage().pipelineRuns.create({
        promotionId: promotion.id,
        projectId: promotion.projectId,
        sourceStageId: promotion.sourceStageId,
        destStageId: promotion.destStageId,
        storyIds: [...promotion.storyIds],
        branch: promotion.branch,
      })
      await log(run.id, 'start', 'info', `Started promotion ${promotion.id} on ${promotion.branch}.`)
      return run
    },

    log,

    async recordMerge(runId, result) {
      const run = await openRun(runId)
      const mergeResults = [...run.mergeResults.filter((r) => r.storyId !== result.storyId), result]
      const updated = await storage().pipelineRuns.update(runId, { mergeResults })
      await log(
        runId,
        `merge feature/${result.storyId}`,
        result.result === 'conflict' ? 'error' : 'info',
        mergeMessage(result),
      )
      return updated
    },

    async recordDeployment(runId, deploymentId) {
      const updated = await update(runId, { deploymentId })
      await log(runId, 'deploy', 'info', `Created deployment ${deploymentId}.`)
      return updated
    },

    async recordValidation(runId, result) {
      const updated = await update(runId, { validationResult: result })
      await log(
        runId,
        'validate',
        result === 'passed' ? 'info' : 'error',
        result === 'passed' ? 'Check-only validation passed.' : 'Check-only validation failed.',
      )
      return updated
    },

    async recordEnvMerge(runId, result) {
      const run = await openRun(runId)
      const updated = await storage().pipelineRuns.update(runId, { envMergeResult: result })
      await log(
        runId,
        'merge env',
        result === 'merged' ? 'info' : 'error',
        result === 'merged'
          ? `Merged ${run.branch} into the environment branch.`
          : `Merging ${run.branch} into the environment branch reported a conflict; the merge was aborted.`,
      )
      return updated
    },

    async finish(runId, status, message) {
      const run = await openRun(runId)
      const updated = await storage().pipelineRuns.update(runId, { status, finishedAt: timestamp() })
      const level: LogLevel = status === 'succeeded' ? 'info' : status === 'canceled' ? 'warn' : 'error'
      await log(runId, 'finish', level, message ?? `Run finished as ${status}.`)
      if (status === 'succeeded') {
        const promotion = await storage().promotions.get(run.projectId, run.promotionId)
        if (!promotion) {
          throw new RunRecorderError('promotion_not_found', `No promotion has the id ${run.promotionId}.`)
        }
        if (promotion.state !== 'completed') {
          await storage().promotions.setState(run.projectId, run.promotionId, 'completed')
        }
      }
      return updated
    },

    history(projectId, promotionId) {
      return storage().pipelineRuns.listForPromotion(projectId, promotionId)
    },

    async listPromotions(projectId) {
      const promotions = await storage().promotions.list(projectId)
      return Promise.all(
        promotions.map(async (promotion) => {
          const runs = await storage().pipelineRuns.listForPromotion(projectId, promotion.id)
          const latest = runs[0] ?? null
          return {
            ...promotion,
            latestRunId: latest?.id ?? null,
            latestRunStatus: latest?.status ?? null,
            runCount: runs.length,
          }
        }),
      )
    },

    async detail(projectId, runId) {
      const run = await storage().pipelineRuns.get(runId)
      if (!run || run.projectId !== projectId) return null
      const [logs, deployment] = await Promise.all([
        storage().pipelineRuns.logs(runId),
        run.deploymentId ? storage().deployments.get(run.deploymentId) : Promise.resolve(null),
      ])
      return {
        run,
        deployment: deployment ? { id: deployment.id, status: deployment.status } : null,
        logs,
      }
    },
  }
}

function mergeMessage(result: MergeResult): string {
  switch (result.result) {
    case 'merged':
      return `Merged feature/${result.storyId}.`
    case 'already_contained':
      return `feature/${result.storyId} was already contained.`
    case 'conflict':
      return `Merging feature/${result.storyId} reported a conflict.`
  }
}
