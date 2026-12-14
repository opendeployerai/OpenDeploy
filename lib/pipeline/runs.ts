// Pipeline_Run recording (R15). The Promotion_Runner calls this service to
// open a run when a Promotion starts or is retried, record each step's result
// and log lines, and close the run with a final status. It also reports each
// Promotion with its latest run's status for the history screens.
//
// This module never runs Git or touches the file system: every read and write
// goes through the Storage_Interface (R2.5), and `pipelineRuns.appendLog`
// redacts and caps each log line before it is stored.

import type { ApprovalRequest } from '../../mcp/approvals/service'
import type { StartedByView } from '@/lib/agent/origins'
import { getStorage, type Storage } from '@/lib/storage'
import type {
  MergeResult,
  PipelineRun,
  PipelineRunLog,
  PipelineRunStatus,
  Promotion,
} from './types'

/**
 * The status a Pipeline_Run is shown with. `awaiting_approval` is derived and
 * never stored; `pipeline_runs.status` keeps its `CHECK` constraint (R7.5,
 * amendment to LPVC R15.2).
 */
export type PipelineRunViewStatus = PipelineRunStatus | 'awaiting_approval'

/** A Pipeline_Run as the screens and tools see it, with the derived status. */
export type PipelineRunView = Omit<PipelineRun, 'status'> & {
  status: PipelineRunViewStatus
}

/** The fields of an Approval_Request the derivation reads. */
export type ApprovalForRun = Pick<ApprovalRequest, 'status'> & {
  binding: { promotion?: { projectId: string; promotionId: string } }
}

/** True when a pending Approval_Request is bound to this promotion. */
export function hasPendingPromotionApproval(
  projectId: string,
  promotionId: string,
  approvals: readonly ApprovalForRun[],
): boolean {
  return approvals.some(
    (a) =>
      a.status === 'pending' &&
      a.binding.promotion?.projectId === projectId &&
      a.binding.promotion.promotionId === promotionId,
  )
}

/**
 * `awaiting_approval` when the stored run status is `running` or `blocked`,
 * the promotion is in `awaiting_confirmation`, and a pending Approval_Request
 * is bound to the promotion (R7.5). Otherwise the stored status.
 */
export function deriveRunStatus(
  run: Pick<PipelineRun, 'status' | 'projectId' | 'promotionId'>,
  promotion: Pick<Promotion, 'state'> | null,
  approvals: readonly ApprovalForRun[],
): PipelineRunViewStatus {
  if (run.status !== 'running' && run.status !== 'blocked') return run.status
  if (promotion?.state !== 'awaiting_confirmation') return run.status
  return hasPendingPromotionApproval(run.projectId, run.promotionId, approvals) ? 'awaiting_approval' : run.status
}

export function toPipelineRunView(
  run: PipelineRun,
  promotion: Pick<Promotion, 'state'> | null,
  approvals: readonly ApprovalForRun[],
): PipelineRunView {
  return { ...run, status: deriveRunStatus(run, promotion, approvals) }
}

/** Ids of the project's promotions whose latest run's derived status is `awaiting_approval` (R7.5). */
export async function promotionsAwaitingApproval(storage: Storage, projectId: string): Promise<Set<string>> {
  const approvals = await pendingPromotionApprovals(storage, projectId)
  const ids = new Set<string>()
  if (approvals.length === 0) return ids
  for (const promotion of await storage.promotions.list(projectId)) {
    if (promotion.state !== 'awaiting_confirmation') continue
    const [latest] = await storage.pipelineRuns.listForPromotion(projectId, promotion.id)
    if (latest && deriveRunStatus(latest, promotion, approvals) === 'awaiting_approval') ids.add(promotion.id)
  }
  return ids
}

/**
 * Every Pipeline_Run of the project, each with its derived `viewStatus` (R7.5).
 * The stored `status` is kept so Stage_Status reads the stored value.
 */
export async function projectRunsWithView(
  storage: Storage,
  projectId: string,
): Promise<(PipelineRun & { viewStatus: PipelineRunViewStatus })[]> {
  const [promotions, approvals] = await Promise.all([
    storage.promotions.list(projectId),
    pendingPromotionApprovals(storage, projectId),
  ])
  const lists = await Promise.all(
    promotions.map(async (promotion) =>
      (await storage.pipelineRuns.listForPromotion(projectId, promotion.id)).map((run) => ({
        ...run,
        viewStatus: deriveRunStatus(run, promotion, approvals),
      })),
    ),
  )
  return lists.flat()
}

/** Pending Approval_Requests bound to some promotion of the project. */
export async function pendingPromotionApprovals(storage: Storage, projectId: string): Promise<ApprovalRequest[]> {
  const pending = await storage.approvals.list({ status: ['pending'] })
  return pending.filter((a) => a.binding.promotion?.projectId === projectId)
}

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
  /** The derived status: `awaiting_approval` while a bound Approval_Request is pending (R7.5). */
  latestRunStatus: PipelineRunViewStatus | null
  runCount: number
}

/** A promotion as `GET /api/projects/:id/promotions` returns it: with the creating Agent, or `null` for the Local_User (R25.5). */
export type PromotionListItem = PromotionWithRun & { startedBy?: StartedByView }

/** Everything the run screen shows (R15.5). */
export type PipelineRunDetail = {
  run: PipelineRunView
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
      const [promotions, approvals] = await Promise.all([
        storage().promotions.list(projectId),
        pendingPromotionApprovals(storage(), projectId),
      ])
      return Promise.all(
        promotions.map(async (promotion) => {
          const runs = await storage().pipelineRuns.listForPromotion(projectId, promotion.id)
          const latest = runs[0] ?? null
          return {
            ...promotion,
            latestRunId: latest?.id ?? null,
            latestRunStatus: latest ? deriveRunStatus(latest, promotion, approvals) : null,
            runCount: runs.length,
          }
        }),
      )
    },

    async detail(projectId, runId) {
      const run = await storage().pipelineRuns.get(runId)
      if (!run || run.projectId !== projectId) return null
      const [logs, deployment, promotion, approvals] = await Promise.all([
        storage().pipelineRuns.logs(runId),
        run.deploymentId ? storage().deployments.get(run.deploymentId) : Promise.resolve(null),
        storage().promotions.get(projectId, run.promotionId),
        pendingPromotionApprovals(storage(), projectId),
      ])
      return {
        run: toPipelineRunView(run, promotion, approvals),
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
