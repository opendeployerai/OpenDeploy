// Registers `ApprovalService.recheckForDeployment` as the approval invalidation
// hook the domain services call after a stored change (lib/approvals/hooks.ts,
// R7.12, R7.16). Each process that changes deployments registers it once: the
// Web_App from instrumentation, an MCP process when it builds its services.

import { setApprovalRecheckHook } from '../../lib/approvals/hooks'
import type { ApprovalService } from './service'

/**
 * Installs the hook. With no `service`, the process-wide MCP approval service
 * is loaded on the first call, so registering costs nothing at startup.
 */
export function installApprovalRecheckHook(service?: Pick<ApprovalService, 'recheckForDeployment'>): void {
  setApprovalRecheckHook(async (deploymentId) => {
    const approvals = service ?? (await import('../services')).getMcpServices().approvals
    await approvals.recheckForDeployment(deploymentId)
  })
}
