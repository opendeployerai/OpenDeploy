import { describe, expect, it } from 'vitest'
import type { ApprovalStatus } from '../../mcp/approvals/service'
import type { Deployment } from '../storage/types'
import {
  type ApprovalForView,
  approvalScreenPath,
  DEPLOYMENT_DISPLAY_STATUS_LABELS,
  deploymentApproval,
  deploymentDisplayStatus,
  toDeploymentResource,
} from './view'

const approval = (
  id: string,
  status: ApprovalStatus,
  requestedAt: string,
  deploymentId = 'D1',
): ApprovalForView => ({
  id,
  status,
  requestedAt,
  expiresAt: `${requestedAt}+24h`,
  binding: { deploymentId },
})

function deployment(status: Deployment['status']): Deployment {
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

describe('deploymentApproval', () => {
  it('returns null when no request is bound to the deployment', () => {
    expect(deploymentApproval('D1', [])).toBeNull()
    expect(deploymentApproval('D1', [approval('AP0001', 'pending', 't1', 'D2')])).toBeNull()
  })

  it('prefers the pending request, otherwise the latest one', () => {
    const older = approval('AP0001', 'pending', '2025-01-01T00:00:00.000Z')
    const newer = approval('AP0002', 'rejected', '2025-01-02T00:00:00.000Z')
    expect(deploymentApproval('D1', [newer, older])).toEqual({
      id: 'AP0001',
      status: 'pending',
      expiresAt: older.expiresAt,
      address: '/approvals/AP0001',
    })
    const expired = { ...older, status: 'expired' as const }
    expect(deploymentApproval('D1', [expired, newer])?.id).toBe('AP0002')
  })

  it('encodes the id in the approval screen path', () => {
    expect(approvalScreenPath('A/B')).toBe('/approvals/A%2FB')
  })
})

describe('deploymentDisplayStatus (Req 7.4)', () => {
  it('is awaiting_approval only for a queued deployment with a pending request', () => {
    expect(deploymentDisplayStatus('queued', { status: 'pending' })).toBe('awaiting_approval')
    expect(deploymentDisplayStatus('queued', { status: 'expired' })).toBe('queued')
    expect(deploymentDisplayStatus('queued', null)).toBe('queued')
    expect(deploymentDisplayStatus('running', { status: 'pending' })).toBe('running')
    expect(deploymentDisplayStatus('draft', { status: 'pending' })).toBe('draft')
  })

  it('labels the derived status "Production approval"', () => {
    expect(DEPLOYMENT_DISPLAY_STATUS_LABELS.awaiting_approval).toBe('Production approval')
  })
})

describe('toDeploymentResource', () => {
  it('adds the approval and the derived display status, keeping the stored status', () => {
    const resource = toDeploymentResource(deployment('queued'), [approval('AP0001', 'pending', 't1')])
    expect(resource.status).toBe('queued')
    expect(resource.displayStatus).toBe('awaiting_approval')
    expect(resource.approval?.id).toBe('AP0001')
    expect(resource.steps.every((s) => s.state === 'pending')).toBe(true)
  })

  it('shows the stored status once the request leaves pending', () => {
    const resource = toDeploymentResource(deployment('queued'), [approval('AP0001', 'canceled', 't1')])
    expect(resource.displayStatus).toBe('queued')
    expect(resource.approval?.status).toBe('canceled')
  })

  it('has no approval when none is given', () => {
    const resource = toDeploymentResource(deployment('succeeded'))
    expect(resource).toMatchObject({ approval: null, displayStatus: 'succeeded' })
  })
})
