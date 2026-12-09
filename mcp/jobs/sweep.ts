// The Agent_Job stale sweep (R16.7), run only by the Monitor_Lease owner.
//
// Every JOB_SWEEP_MS the owner marks `failed` each running row whose starter
// or local work stopped renewing its heartbeat (`AgentJobService.sweep`).
// `whileOwner` runs it once on acquiring the lease, then on the interval, and
// stops it on demotion or release. The keeper logs a sweep that throws.

import type { LeaseKeeper } from '../../lib/deployments/monitor-lease'
import type { AgentJobService } from './service'

export const JOB_SWEEP_MS = 30_000
export const JOB_SWEEP_DUTY = 'agent-job-sweep'

/** Registers the job sweep with the keeper. Returns a function that removes it. */
export function startJobSweep(keeper: Pick<LeaseKeeper, 'whileOwner'>, jobs: Pick<AgentJobService, 'sweep'>): () => void {
  return keeper.whileOwner(JOB_SWEEP_DUTY, JOB_SWEEP_MS, async () => {
    await jobs.sweep()
  })
}
