// Agent_Job tools: get_job, wait_for_job, cancel_job (R16.2 to R16.6, R16.10, R6.13).
//
// - `get_job` reads the job's folded view (`jobs.view`).
// - `wait_for_job` blocks on `jobs.wait` until the job is final, reaches
//   `awaiting_approval`, or 1 to 120 seconds pass (default 50). It writes
//   nothing. The request signal stops it (the job keeps running), and with a
//   progress token it sends at most one `notifications/progress` per second
//   when the step or counts change.
// - `cancel_job` requests cancellation through the screens' cancel paths
//   (`jobs.cancel`). It stays `org-nonprod-write` even when the job targets a
//   Production_Environment or Production_Stage, and authorize routes it
//   `direct`, so it never starts an Approval_Request (R6.13).
//
// A job of the other mode, or one whose linked Environment or Local_Project is
// `off`, is answered `not_found` by the pipeline's target lookup (TargetRef `job`).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import type { TargetLookupFailure } from '../access/authorize'
import { ERROR_CODES, type ErrorSource } from '../errors'
import { createProgressReporter } from '../jobs/progress'
import { type AgentJobView, WAIT_DEFAULT_S, WAIT_MAX_S, WAIT_MIN_S, waitTimeoutMs } from '../jobs/service'
import { buildSummary } from '../results'
import { type AnyToolDefinition, defineTool, type RelatedIds } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

// --- Shared schemas ----------------------------------------------------------------

const JobId = z.string().min(1).max(200).describe('The Agent_Job id (job_...), from the tool that started the job')

const Pair = z.tuple([z.number().int(), z.number().int()]).nullable()

/** AgentJobView (mcp/jobs/service.ts). */
const JobViewSchema = z.object({
  id: z.string(),
  kind: z.enum(['retrieve', 'compare', 'validation', 'deployment', 'promotion']),
  status: z.enum(['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled']),
  step: z.string().nullable(),
  progress: z.object({
    /** [done, total] components, when the org reports them. */
    components: Pair,
    /** [done, total] tests, when the org reports them. */
    tests: Pair,
    done: z.number().optional(),
    total: z.number().nullable().optional(),
  }),
  deploymentId: z.string().nullable(),
  promotionId: z.string().nullable(),
  approvalId: z.string().nullable(),
  pipelineRunId: z.string().nullable(),
  /** Present when the job is final (retrieve and compare results, redacted). */
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.object({ errorCode: z.enum(ERROR_CODES), message: z.string(), nextAction: z.string() }).nullable(),
  nextAction: z.string().nullable(),
  /** The deployment, promotion, approval, or project screen. */
  address: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
})

function jobNotFound(id: string): ErrorSource {
  const failure: TargetLookupFailure = { code: 'not_found', errorCode: 'not_found', scope: 'job', label: id }
  return { from: 'lookup', failure }
}

function relatedOf(job: AgentJobView): RelatedIds {
  const related: RelatedIds = { jobId: job.id }
  if (job.deploymentId) related.deploymentId = job.deploymentId
  if (job.promotionId) related.promotionId = job.promotionId
  if (job.pipelineRunId) related.pipelineRunId = job.pipelineRunId
  if (job.approvalId) related.approvalId = job.approvalId
  return related
}

/** "running, step Deploying (3/10 components)" style text for summaries. */
function describeJob(job: AgentJobView): string {
  const parts: string[] = [job.status]
  if (job.step) parts.push(`step ${job.step}`)
  const { components, tests, done, total } = job.progress
  if (components) parts.push(`${components[0]}/${components[1]} components`)
  if (tests) parts.push(`${tests[0]}/${tests[1]} tests`)
  if (done !== undefined) parts.push(total === null || total === undefined ? `${done} done` : `${done}/${total} done`)
  return parts.join(', ')
}

function jobDetail(job: AgentJobView): string {
  const notes = [`Screen: ${job.address}.`]
  if (job.error) notes.push(`${job.error.errorCode}: ${job.error.message}`)
  return notes.join(' ')
}

// --- get_job -----------------------------------------------------------------------

export const getJob = defineTool({
  name: 'get_job',
  title: 'Get job',
  description:
    "Returns an Agent_Job's kind, status, current step, progress, related deployment, Promotion, Pipeline_Run, " +
    'and Approval_Request ids, its screen address, and its result when finished. Use wait_for_job to block until ' +
    'it changes. Changes nothing. Cannot start an Approval_Request.',
  group: 'job',
  category: 'read',
  needs: [],
  input: z.object({ jobId: JobId }),
  output: z.object({ job: JobViewSchema }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'job', id: input.jobId }],
  summarize: (out) =>
    buildSummary({
      status: `Job ${out.job.id} (${out.job.kind}) is ${describeJob(out.job)}`,
      nextAction: out.job.error?.nextAction ?? out.job.nextAction ?? (out.job.status === 'running' ? 'call wait_for_job' : undefined),
      detail: jobDetail(out.job),
    }),
  handler: async (input, ctx) => {
    const job = await ctx.services.jobs.view(input.jobId)
    if (!job) return { ok: false, failure: jobNotFound(input.jobId) }
    return { ok: true, value: { job }, related: relatedOf(job) }
  },
})

// --- wait_for_job ------------------------------------------------------------------

/** Stands in for the request's token; `ctx.progress` sends with the real one and is a no-op without it. */
const REPORTER_TOKEN = 'wait_for_job'

export const waitForJob = defineTool({
  name: 'wait_for_job',
  title: 'Wait for job',
  description:
    `Waits until an Agent_Job finishes, reaches awaiting_approval, or timeoutSeconds pass (${WAIT_MIN_S} to ` +
    `${WAIT_MAX_S}, default ${WAIT_DEFAULT_S}), then returns its status. On timeout it returns settled false: call ` +
    'wait_for_job again. Sends progress notifications when the request carries a progress token. Changes nothing ' +
    'and does not stop the job. Cannot start an Approval_Request.',
  group: 'job',
  category: 'read',
  needs: [],
  input: z.object({
    jobId: JobId,
    timeoutSeconds: z
      .number()
      .int()
      .min(WAIT_MIN_S)
      .max(WAIT_MAX_S)
      .optional()
      .describe(`How long to wait, ${WAIT_MIN_S} to ${WAIT_MAX_S} seconds; default ${WAIT_DEFAULT_S}`),
  }),
  output: z.object({
    job: JobViewSchema,
    /** True only for succeeded, failed, and canceled. */
    settled: z.boolean(),
    reason: z.enum(['settled', 'awaiting_approval', 'timeout']),
    waitedSeconds: z.number(),
    nextAction: z.string().nullable(),
  }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'job', id: input.jobId }],
  summarize: (out) => {
    const status =
      out.reason === 'timeout'
        ? `Job ${out.job.id} is still ${describeJob(out.job)} after ${out.waitedSeconds} s`
        : out.reason === 'awaiting_approval'
          ? `Job ${out.job.id} is awaiting approval`
          : `Job ${out.job.id} (${out.job.kind}) ${describeJob(out.job)}`
    return buildSummary({
      status,
      nextAction: out.job.error?.nextAction ?? out.nextAction ?? undefined,
      detail: jobDetail(out.job),
    })
  },
  handler: async (input, ctx) => {
    const reporter = createProgressReporter({
      progressToken: REPORTER_TOKEN,
      send: ({ params }) =>
        ctx.progress({
          step: params.message ?? 'running',
          done: params.progress,
          ...(params.total !== undefined ? { total: params.total } : {}),
        }),
    })
    // Throws WaitAborted when the request signal aborts: no response is sent and the job is untouched.
    const result = await ctx.services.jobs.wait(input.jobId, {
      timeoutMs: waitTimeoutMs(input.timeoutSeconds),
      signal: ctx.signal,
      onProgress: (job) => reporter.report(job),
    })
    if (!result) return { ok: false, failure: jobNotFound(input.jobId) }
    return {
      ok: true,
      value: {
        job: result.job,
        settled: result.settled,
        reason: result.reason,
        waitedSeconds: result.waitedSeconds,
        nextAction: result.nextAction,
      },
      related: relatedOf(result.job),
    }
  },
})

// --- cancel_job --------------------------------------------------------------------

export const cancelJob = defineTool({
  name: 'cancel_job',
  title: 'Cancel job',
  description:
    'Requests cancellation of a running Agent_Job through the same path as the OpenDeployer screens: the deployment ' +
    'cancel for a validation or deployment, the Pipeline_Run cancel for a promotion, and an abort for a retrieve or ' +
    'comparison. Withdraws a pending Approval_Request this client made for the job. The job shows canceled only ' +
    'once its record says so; call wait_for_job to see it. Allowed at the non-production level for any target, ' +
    'including a Production_Environment, because canceling only reduces risk. Changes the org job and the ' +
    'Local_Database. Cannot start an Approval_Request.',
  group: 'job',
  // R6.13: never raised for production; authorize routes cancel_job `direct`.
  category: 'org-nonprod-write',
  needs: [],
  input: z.object({ jobId: JobId }),
  output: z.object({
    job: JobViewSchema,
    /** False when nothing was asked: the job was already final, or its approval belongs to another client. */
    requested: z.boolean(),
    nextAction: z.string().nullable(),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  targets: (input) => [{ scope: 'job', id: input.jobId }],
  summarize: (out) =>
    buildSummary({
      status: out.requested
        ? `Cancellation requested for job ${out.job.id}; it is ${out.job.status}`
        : `Job ${out.job.id} is ${out.job.status}; nothing was requested`,
      nextAction: out.nextAction ?? undefined,
      detail: jobDetail(out.job),
    }),
  handler: async (input, ctx) => {
    const outcome = await ctx.services.jobs.cancel(input.jobId, ctx)
    if (!outcome.ok) {
      if (outcome.reason === 'not_found') return { ok: false, failure: jobNotFound(input.jobId) }
      return { ok: false, failure: outcome.failure, related: relatedOf(outcome.job) }
    }
    return {
      ok: true,
      value: { job: outcome.job, requested: outcome.requested, nextAction: outcome.nextAction },
      related: relatedOf(outcome.job),
    }
  },
})

export const jobTools: AnyToolDefinition[] = [getJob, waitForJob, cancelJob]
