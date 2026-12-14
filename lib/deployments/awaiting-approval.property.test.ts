// Feature: mcp-server, Property 23: `awaiting_approval` is shown exactly when a bound request is pending
// **Validates: Requirements 7.5**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ApprovalStatus } from '../../mcp/approvals/service'
import type { DeploymentStatus } from '../deployment-types'
import { type ApprovalForRun, deriveRunStatus, PIPELINE_RUN_STATUSES } from '../pipeline/runs'
import { buildBoard, stageDisplayValue } from '../pipeline/status'
import { type Pipeline, PROMOTION_STATES, type StageStatusValue } from '../pipeline/types'
import type { Deployment } from '../storage/types'
import { type ApprovalForView, deploymentApproval, deploymentDisplayStatus, toDeploymentResource } from './view'

const RUNS = { numRuns: 200 }

const DEPLOYMENT_STATUSES: readonly DeploymentStatus[] = ['draft', 'queued', 'running', 'succeeded', 'failed', 'canceled']
const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  'pending',
  'approved',
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
]
const STAGE_VALUES: readonly StageStatusValue[] = ['not_present', 'in_promotion', 'deployed']

const approvalStatus = fc.constantFrom(...APPROVAL_STATUSES)
const timestamp = fc
  .integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2025, 11, 31) })
  .map((ms) => new Date(ms).toISOString())

/** Requests bound to D1 (this deployment) or to other deployments. */
const deploymentApprovals = fc.array(
  fc.record({
    id: fc.integer({ min: 1, max: 9999 }).map((n) => `AP${String(n).padStart(4, '0')}`),
    status: approvalStatus,
    requestedAt: timestamp,
    expiresAt: timestamp,
    binding: fc.record({ deploymentId: fc.constantFrom('D1', 'D2', 'D3') }),
  }),
  { maxLength: 6 },
)

/** Requests bound to this promotion (PR1/P0001), another promotion, another project, or none. */
const runApprovals = fc.array(
  fc.record({
    status: approvalStatus,
    binding: fc.oneof(
      fc.constant({}),
      fc.record({
        promotion: fc.record({
          projectId: fc.constantFrom('PR1', 'PR2'),
          promotionId: fc.constantFrom('P0001', 'P0002'),
        }),
      }),
    ),
  }),
  { maxLength: 6 },
) as fc.Arbitrary<ApprovalForRun[]>

function deployment(status: DeploymentStatus): Deployment {
  return {
    id: 'D1',
    mode: 'cli',
    name: 'Release',
    source: { kind: 'org' },
    sourceEnvId: 'uat',
    targetEnvId: 'prod',
    sourceUsername: 'uat@example.com',
    targetUsername: 'prod@example.com',
    sourceLabel: 'UAT',
    targetLabel: 'Production',
    targetOrgType: 'production',
    status,
    changes: [],
    selectionHash: '',
    deployJobId: null,
    progress: null,
    errors: [],
    testFailures: [],
    failureMessage: null,
    validation: {
      status: 'succeeded',
      jobId: 'V1',
      testLevel: 'RunLocalTests',
      selectionHash: '',
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
      finishedAt: null,
    },
    createdAt: '2025-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    lastPolledAt: null,
  }
}

const boundPending = (approvals: readonly ApprovalForView[]) =>
  approvals.some((a) => a.binding.deploymentId === 'D1' && a.status === 'pending')

const promotionPending = (approvals: readonly ApprovalForRun[]) =>
  approvals.some(
    (a) => a.status === 'pending' && a.binding.promotion?.projectId === 'PR1' && a.binding.promotion.promotionId === 'P0001',
  )

describe('Property 23: awaiting_approval is shown exactly when a bound request is pending', () => {
  it('a deployment shows awaiting_approval iff queued with a pending request bound to it', () => {
    fc.assert(
      fc.property(fc.constantFrom(...DEPLOYMENT_STATUSES), deploymentApprovals, (status, approvals) => {
        const expected = status === 'queued' && boundPending(approvals) ? 'awaiting_approval' : status
        expect(deploymentDisplayStatus(status, deploymentApproval('D1', approvals))).toBe(expected)
        const resource = toDeploymentResource(deployment(status), approvals)
        expect(resource.status).toBe(status)
        expect(resource.displayStatus).toBe(expected)
      }),
      RUNS,
    )
  })

  it('a deployment reverts to its stored status once the bound request leaves pending', () => {
    fc.assert(
      fc.property(
        deploymentApprovals,
        approvalStatus.filter((s) => s !== 'pending'),
        (approvals, next) => {
          const left = approvals.map((a) => (a.binding.deploymentId === 'D1' ? { ...a, status: next } : a))
          expect(toDeploymentResource(deployment('queued'), left).displayStatus).toBe('queued')
        },
      ),
      RUNS,
    )
  })

  it('a run shows awaiting_approval iff running|blocked, awaiting_confirmation, and a bound pending request', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PIPELINE_RUN_STATUSES),
        fc.option(fc.constantFrom(...PROMOTION_STATES), { nil: null }),
        runApprovals,
        (runStatus, promotionState, approvals) => {
          const run = { status: runStatus, projectId: 'PR1', promotionId: 'P0001' }
          const promotion = promotionState === null ? null : { state: promotionState }
          const awaiting =
            (runStatus === 'running' || runStatus === 'blocked') &&
            promotionState === 'awaiting_confirmation' &&
            promotionPending(approvals)
          expect(deriveRunStatus(run, promotion, approvals)).toBe(awaiting ? 'awaiting_approval' : runStatus)
        },
      ),
      RUNS,
    )
  })

  it('a stage shows awaiting_approval iff its status is in_promotion for a waiting promotion', () => {
    const pipeline: Pipeline = {
      id: 'PL1',
      projectId: 'PR1',
      mainBranch: 'main',
      autoValidate: false,
      stages: [
        { id: 'S1', pipelineId: 'PL1', position: 0, environmentId: 'dev', envBranch: 'dev', autoValidate: false, stageType: 'build', destinationStageId: 'S2' },
        { id: 'S2', pipelineId: 'PL1', position: 1, environmentId: 'prod', envBranch: 'main', autoValidate: false, stageType: 'production', destinationStageId: null },
      ],
    }
    fc.assert(
      fc.property(
        fc.constantFrom(...STAGE_VALUES),
        fc.option(fc.constantFrom('P0001', 'P0002'), { nil: null }),
        fc.subarray(['P0001', 'P0002']),
        (value, promotionId, waiting) => {
          const awaiting = new Set(waiting)
          const shown = value === 'in_promotion' && promotionId !== null && awaiting.has(promotionId)
          const expected = shown ? 'awaiting_approval' : value
          expect(stageDisplayValue({ value, promotionId }, awaiting)).toBe(expected)

          const statuses = [
            { storyId: 'US-0001', stageId: 'S2', value, promotionId, updatedAt: null, priorValue: null, priorPromotionId: null },
          ]
          const story = { id: 'US-0001', projectId: 'PR1', title: 'Story', startStageId: 'S1', changeList: [], createdAt: '' }
          const cells = buildBoard(pipeline, [story], statuses, awaiting).flatMap((c) => c.cards.flatMap((k) => k.byStage))
          const cell = cells.find((c) => c.stageId === 'S2')!
          expect(cell.value).toBe(value)
          expect(cell.display).toBe(expected)
        },
      ),
      RUNS,
    )
  })
})
