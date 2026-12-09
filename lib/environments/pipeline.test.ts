import { describe, expect, it } from 'vitest'

import type { DeploymentResource } from '../deployments/view'
import { defaultSteps } from '../deployments/view'
import type { DeploymentStatus } from '../deployment-types'
import {
  buildPipelineColumns,
  defaultPair,
  environmentLabel,
  REMOVED_ENVIRONMENT_LABEL,
  selectableOr,
  unavailableReason,
} from './pipeline'
import type { EnvironmentWithStatus } from './registry'

function env(id: string, position: number, available = true): EnvironmentWithStatus {
  return {
    id,
    username: `${id}@example.com`,
    alias: id,
    label: id.toUpperCase(),
    orgType: 'sandbox',
    instanceUrl: null,
    position,
    mode: 'cli',
    createdAt: '2024-01-01T00:00:00.000Z',
    removedAt: null,
    availability: available
      ? { available: true }
      : { available: false, reason: 'disconnected', loginCommand: `sf org login web --alias ${id}` },
  }
}

function deployment(
  id: string,
  sourceEnvId: string,
  targetEnvId: string,
  status: DeploymentStatus,
  finishedAt: string | null = null,
): DeploymentResource {
  return {
    id,
    mode: 'cli',
    name: id,
    source: { kind: 'org' },
    sourceEnvId,
    targetEnvId,
    sourceUsername: `${sourceEnvId}@example.com`,
    targetUsername: `${targetEnvId}@example.com`,
    sourceLabel: `Old ${sourceEnvId}`,
    targetLabel: `Old ${targetEnvId}`,
    targetOrgType: 'sandbox',
    status,
    changes: [],
    selectionHash: '',
    deployJobId: null,
    progress: null,
    errors: [],
    testFailures: [],
    failureMessage: null,
    validation: {
      status: 'none',
      jobId: null,
      testLevel: null,
      selectionHash: null,
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
      finishedAt: null,
    },
    createdAt: '2024-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt,
    lastPolledAt: null,
    steps: defaultSteps(status),
    approval: null,
    displayStatus: status,
  }
}

describe('buildPipelineColumns', () => {
  it('orders columns by saved position, not by list order', () => {
    const columns = buildPipelineColumns([env('prod', 2), env('dev', 0), env('qa', 1)], [])
    expect(columns.map((column) => column.environment.id)).toEqual(['dev', 'qa', 'prod'])
    expect(columns.every((column) => column.latest === null)).toBe(true)
  })

  it('matches deployments by target id and keeps the latest succeeded one', () => {
    const columns = buildPipelineColumns(
      [env('dev', 0), env('qa', 1)],
      [
        deployment('older', 'dev', 'qa', 'succeeded', '2024-02-01T00:00:00.000Z'),
        deployment('newer', 'dev', 'qa', 'succeeded', '2024-03-01T00:00:00.000Z'),
        deployment('failed', 'dev', 'qa', 'failed', '2024-04-01T00:00:00.000Z'),
        deployment('canceled', 'dev', 'qa', 'canceled', '2024-04-02T00:00:00.000Z'),
      ],
    )
    expect(columns[0].latest).toBeNull()
    expect(columns[1].latest?.id).toBe('newer')
  })

  it('does not match by label', () => {
    const renamed = { ...env('qa', 0), label: 'Old qa' }
    const columns = buildPipelineColumns([renamed], [deployment('d', 'dev', 'other', 'succeeded')])
    expect(columns[0].latest).toBeNull()
  })
})

describe('environmentLabel', () => {
  const environments = [env('dev', 0)]

  it('uses the current label of an active environment', () => {
    expect(environmentLabel('dev', 'Old dev', environments)).toEqual({
      label: 'DEV',
      removed: false,
      snapshotLabel: null,
    })
  })

  it('shows "Removed environment" with the snapshot label for a removed reference', () => {
    expect(environmentLabel('qa', 'Old qa', environments)).toEqual({
      label: REMOVED_ENVIRONMENT_LABEL,
      removed: true,
      snapshotLabel: 'Old qa',
    })
  })

  it('falls back to the snapshot label while environments have not loaded', () => {
    expect(environmentLabel('qa', 'Old qa', null)).toEqual({
      label: 'Old qa',
      removed: false,
      snapshotLabel: null,
    })
  })
})

describe('dialog choices', () => {
  it('defaults to the first two available environments in pipeline order', () => {
    expect(defaultPair([env('uat', 2), env('qa', 1, false), env('dev', 0)])).toEqual({
      source: 'dev',
      target: 'uat',
    })
    expect(defaultPair([env('dev', 0)])).toEqual({ source: 'dev', target: null })
    expect(defaultPair([])).toEqual({ source: null, target: null })
  })

  it('keeps a choice only while it names an available environment', () => {
    const environments = [env('dev', 0), env('qa', 1, false)]
    expect(selectableOr('dev', environments, null)).toBe('dev')
    expect(selectableOr('qa', environments, 'dev')).toBe('dev')
    expect(selectableOr('gone', environments, 'dev')).toBe('dev')
    expect(selectableOr(null, environments, null)).toBeNull()
  })

  it('explains why an environment is unavailable', () => {
    expect(unavailableReason({ available: true })).toBeNull()
    expect(unavailableReason({ available: false, reason: 'disconnected', loginCommand: 'x' })).toBe(
      'org not connected',
    )
    expect(unavailableReason({ available: false, reason: 'not_authorized', loginCommand: 'x' })).toBe(
      'org not authorized',
    )
  })
})
