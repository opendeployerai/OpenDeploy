import {
  formatChangeCount,
  getEnvironmentLabel,
  type DeploymentView,
} from './deployment-types'
import { getSourceChanges } from './source-org'

export type ValidationCheck = {
  id: string
  label: string
  passed: boolean
  detail: string
}

export type ValidationResult = {
  ok: boolean
  checks: ValidationCheck[]
}

const RUNNABLE_STATUSES: ReadonlySet<DeploymentView['status']> = new Set([
  'draft',
  'queued',
])

export function validateDeployment(
  deployment: DeploymentView,
  allDeployments: DeploymentView[],
): ValidationResult {
  const sourceLabel = getEnvironmentLabel(deployment.source)
  const targetLabel = getEnvironmentLabel(deployment.target)
  const selectedCount = deployment.changes.length

  const sourceIds = new Set(
    getSourceChanges(deployment.source).map((change) => change.id),
  )
  const missingCount = deployment.changes.filter(
    (change) => !sourceIds.has(change.id),
  ).length

  const isRunnable = RUNNABLE_STATUSES.has(deployment.status)
  const targetBusy = allDeployments.some(
    (other) =>
      other.id !== deployment.id &&
      other.target === deployment.target &&
      other.status === 'running',
  )

  const checks: ValidationCheck[] = [
    {
      id: 'selection',
      label: 'Changes selected',
      passed: selectedCount > 0,
      detail:
        selectedCount > 0
          ? `${formatChangeCount(selectedCount)} selected from ${sourceLabel}.`
          : 'Select at least one change.',
    },
    {
      id: 'source',
      label: `Changes exist in ${sourceLabel}`,
      passed: selectedCount > 0 && missingCount === 0,
      detail:
        selectedCount === 0
          ? 'Nothing to check yet.'
          : missingCount === 0
            ? `All selected changes are still in ${sourceLabel}.`
            : `${formatChangeCount(missingCount)} no longer exist in ${sourceLabel}.`,
    },
    {
      id: 'state',
      label: 'Deployment can run',
      passed: isRunnable,
      detail: isRunnable
        ? 'This deployment has not started yet.'
        : `This deployment is already ${deployment.status}.`,
    },
    {
      id: 'target',
      label: `${targetLabel} is available`,
      passed: !targetBusy,
      detail: targetBusy
        ? `Another deployment is running on ${targetLabel}.`
        : `No deployment is running on ${targetLabel}.`,
    },
  ]

  return { ok: checks.every((check) => check.passed), checks }
}
