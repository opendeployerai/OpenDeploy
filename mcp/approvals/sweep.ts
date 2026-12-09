// The approval expiry sweep (design "Expiry, enforced lazily and by a sweep",
// R7.10, R7.13). It runs only in the process that holds the Monitor_Lease, so
// the work is not done twice: once when the lease is acquired (start-up) and
// then every APPROVAL_SWEEP_INTERVAL_MS. The keeper stops it on demotion or
// release and logs a failed run.

import type { LeaseKeeper } from '../../lib/deployments/monitor-lease'
import type { ApprovalService } from './service'

/** How often the owner runs `expireDue`. */
export const APPROVAL_SWEEP_INTERVAL_MS = 60_000

/** The `whileOwner` duty name. */
export const APPROVAL_SWEEP_DUTY = 'approval-expiry-sweep'

/**
 * Registers the sweep with the keeper. With no `service`, the process-wide MCP
 * approval service is loaded on the first run. Returns a function that removes
 * the duty.
 */
export function startApprovalSweep(
  keeper: Pick<LeaseKeeper, 'whileOwner'>,
  service?: Pick<ApprovalService, 'expireDue'>,
): () => void {
  return keeper.whileOwner(APPROVAL_SWEEP_DUTY, APPROVAL_SWEEP_INTERVAL_MS, async () => {
    const approvals = service ?? (await import('../services')).getMcpServices().approvals
    await approvals.expireDue()
  })
}
