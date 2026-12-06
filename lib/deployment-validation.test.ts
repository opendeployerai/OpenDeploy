import { describe, expect, it } from 'vitest'
import { DEPLOY_STEPS, type DeploymentView } from './deployment-types'
import { validateDeployment } from './deployment-validation'
import { getSourceChanges } from './source-org'

function deployment(overrides: Partial<DeploymentView> = {}): DeploymentView {
  return {
    id: 'd1',
    name: 'Release',
    source: 'dev',
    target: 'qa',
    status: 'draft',
    changes: getSourceChanges('dev').slice(0, 2),
    createdAt: '2026-12-06T12:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    steps: DEPLOY_STEPS.map((label) => ({ label, state: 'pending' })),
    ...overrides,
  }
}

function failedChecks(result: ReturnType<typeof validateDeployment>) {
  return result.checks.filter((check) => !check.passed).map((check) => check.id)
}

describe('validateDeployment', () => {
  it('passes a draft with existing changes and a free target', () => {
    const draft = deployment()
    const result = validateDeployment(draft, [draft])

    expect(result.ok).toBe(true)
    expect(result.checks.map((check) => check.id)).toEqual(['selection', 'source', 'state', 'target'])
  })

  it('fails when nothing is selected', () => {
    const draft = deployment({ changes: [] })

    expect(failedChecks(validateDeployment(draft, [draft]))).toEqual(['selection', 'source'])
  })

  it('fails when a selected change is no longer in the source', () => {
    const missing = { ...getSourceChanges('dev')[0], id: 'removed-from-dev' }
    const draft = deployment({ changes: [missing] })

    const result = validateDeployment(draft, [draft])

    expect(failedChecks(result)).toEqual(['source'])
    expect(result.checks[1].detail).toBe('1 change no longer exist in Dev.')
  })

  it('fails when the deployment has already run', () => {
    const done = deployment({ status: 'succeeded' })

    expect(failedChecks(validateDeployment(done, [done]))).toEqual(['state'])
  })

  it('fails when another deployment is running on the target', () => {
    const draft = deployment()
    const running = deployment({ id: 'd2', source: 'uat', status: 'running' })

    expect(failedChecks(validateDeployment(draft, [draft, running]))).toEqual(['target'])
  })

  it('ignores runs on other targets', () => {
    const draft = deployment()
    const running = deployment({ id: 'd2', target: 'uat', status: 'running' })

    expect(validateDeployment(draft, [draft, running]).ok).toBe(true)
  })
})
