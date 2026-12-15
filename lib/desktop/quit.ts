/**
 * Quit confirmation (R8.6): ask before quitting while any deployment is
 * `queued` or `running`. The deployment continues in Salesforce and
 * OpenDeployer resumes tracking it on the next start.
 */

export const IN_FLIGHT_STATUSES: ReadonlySet<string> = new Set(['queued', 'running'])

export const QUIT_CONFIRMATION_MESSAGE =
  'A deployment is still in progress. It continues in Salesforce, and OpenDeployer resumes tracking it the next time it starts.'

export function needsQuitConfirmation(deployments: ReadonlyArray<{ status: string }>): boolean {
  return deployments.some((d) => IN_FLIGHT_STATUSES.has(d.status))
}
