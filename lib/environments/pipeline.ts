/**
 * Pure helpers for showing saved Environments on the dashboard: the pipeline
 * board columns, deployment source and target labels, and the choices offered
 * in the new-deployment dialog. Client components import this module, so it
 * holds only types and pure functions.
 */

import type { DeploymentResource } from '../deployments/view'
import type { Availability, EnvironmentWithStatus } from './registry'

export const REMOVED_ENVIRONMENT_LABEL = 'Removed environment'

/** Active Environments sorted by their saved pipeline position (Req 6.6). */
export function sortByPosition<T extends { position: number }>(environments: readonly T[]): T[] {
  return [...environments].sort((a, b) => a.position - b.position)
}

export type PipelineColumn = {
  environment: EnvironmentWithStatus
  /** The most recent succeeded deployment into this Environment, if any. */
  latest: DeploymentResource | null
}

function completedAt(deployment: DeploymentResource): string {
  return deployment.finishedAt ?? deployment.createdAt
}

/**
 * One column per active Environment in pipeline order. Deployments are matched
 * by `targetEnvId`, so renaming an Environment keeps its history.
 */
export function buildPipelineColumns(
  environments: readonly EnvironmentWithStatus[],
  deployments: readonly DeploymentResource[],
): PipelineColumn[] {
  return sortByPosition(environments).map((environment) => {
    let latest: DeploymentResource | null = null
    for (const deployment of deployments) {
      if (deployment.targetEnvId !== environment.id || deployment.status !== 'succeeded') continue
      if (!latest || completedAt(deployment) > completedAt(latest)) latest = deployment
    }
    return { environment, latest }
  })
}

export type EnvironmentLabel = {
  label: string
  removed: boolean
  /** The label saved with the deployment, shown as secondary text when it was removed. */
  snapshotLabel: string | null
}

/**
 * How to show a deployment's source or target. `environments` is null while
 * the list has not loaded, in which case the saved snapshot label is used.
 * A reference to an Environment that is not active is "Removed environment" (Req 6.10).
 */
export function environmentLabel(
  envId: string,
  snapshotLabel: string,
  environments: readonly EnvironmentWithStatus[] | null,
): EnvironmentLabel {
  if (environments === null) return { label: snapshotLabel, removed: false, snapshotLabel: null }
  const environment = environments.find((candidate) => candidate.id === envId)
  if (!environment) return { label: REMOVED_ENVIRONMENT_LABEL, removed: true, snapshotLabel }
  return { label: environment.label, removed: false, snapshotLabel: null }
}

/** A short reason why an Environment cannot be chosen, or null when it can. */
export function unavailableReason(availability: Availability): string | null {
  if (availability.available) return null
  switch (availability.reason) {
    case 'removed':
      return 'removed'
    case 'not_authorized':
      return 'org not authorized'
    case 'disconnected':
      return 'org not connected'
  }
}

export function isSelectable(environment: EnvironmentWithStatus): boolean {
  return environment.availability.available
}

/**
 * The source and target the dialog starts with: the first available
 * Environment in pipeline order and the next available one after it.
 */
export function defaultPair(environments: readonly EnvironmentWithStatus[]): {
  source: string | null
  target: string | null
} {
  const available = sortByPosition(environments).filter(isSelectable)
  return { source: available[0]?.id ?? null, target: available[1]?.id ?? null }
}

/** `id` when it names an available Environment, otherwise `fallback`. */
export function selectableOr(
  id: string | null,
  environments: readonly EnvironmentWithStatus[],
  fallback: string | null,
): string | null {
  if (id !== null && environments.some((env) => env.id === id && isSelectable(env))) return id
  return fallback
}
