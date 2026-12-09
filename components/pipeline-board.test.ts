import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DeploymentStatus } from '@/lib/deployment-types'
import { approvalScreenPath, deploymentDisplayStatus, type DeploymentResource } from '@/lib/deployments/view'
import { AwaitingApprovalList, awaitingApprovalInto } from './pipeline-board'

// Only the fields the board reads; the rest of DeploymentResource is irrelevant here.
function deployment(id: string, targetEnvId: string, status: DeploymentStatus, pending: boolean): DeploymentResource {
  const approval = pending
    ? { id: `AP-${id}`, status: 'pending' as const, expiresAt: '', address: approvalScreenPath(`AP-${id}`) }
    : null
  return {
    id,
    name: `Deploy ${id}`,
    targetEnvId,
    status,
    approval,
    displayStatus: deploymentDisplayStatus(status, approval),
  } as DeploymentResource
}

describe('pipeline board awaiting_approval (R7.4)', () => {
  const deployments = [
    deployment('D2', 'prod', 'queued', true),
    deployment('D1', 'prod', 'queued', true),
    deployment('D3', 'prod', 'queued', false),
    deployment('D4', 'uat', 'queued', true),
    deployment('D5', 'prod', 'running', true),
  ]

  it('picks the queued deployments into the environment with a pending approval', () => {
    expect(awaitingApprovalInto('prod', deployments).map((d) => d.id)).toEqual(['D1', 'D2'])
    expect(awaitingApprovalInto('dev', deployments)).toEqual([])
  })

  it('shows the derived label and links to the approval', () => {
    const html = renderToStaticMarkup(
      createElement(AwaitingApprovalList, { deployments: awaitingApprovalInto('uat', deployments) }),
    )
    expect(html).toContain('Production approval')
    expect(html).toContain('href="/approvals/AP-D4"')
    expect(html).toContain('Deploy D4')
  })

  it('renders nothing when no deployment waits', () => {
    expect(renderToStaticMarkup(createElement(AwaitingApprovalList, { deployments: [] }))).toBe('')
  })
})
