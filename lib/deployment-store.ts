import {
  DEPLOY_STEPS,
  STEP_DURATION_MS,
  type Deployment,
  type DeploymentView,
  type NewDeployment,
  type SourceChange,
  type StepView,
} from './deployment-types'
import { getSourceChanges } from './source-org'

const RUN_DURATION_MS = DEPLOY_STEPS.length * STEP_DURATION_MS

type DeploymentStore = {
  deployments: Deployment[]
}

// Versioned key so hot reloads never reuse a store shaped by an earlier schema.
const globalForStore = globalThis as typeof globalThis & {
  __opendeployStoreV3?: DeploymentStore
}

function getStore(): DeploymentStore {
  globalForStore.__opendeployStoreV3 ??= {
    deployments: createSeedDeployments(Date.now()),
  }
  return globalForStore.__opendeployStoreV3
}

function createSeedDeployments(now: number): Deployment[] {
  const minutesAgo = (minutes: number) =>
    new Date(now - minutes * 60_000).toISOString()

  const succeeded = (
    name: string,
    source: Deployment['source'],
    target: Deployment['target'],
    changes: Deployment['changes'],
    ageMinutes: number,
  ): Deployment => ({
    id: crypto.randomUUID(),
    name,
    source,
    target,
    status: 'succeeded',
    changes,
    createdAt: minutesAgo(ageMinutes + 2),
    startedAt: minutesAgo(ageMinutes + 1),
    finishedAt: minutesAgo(ageMinutes),
  })

  return [
    succeeded('Opportunity stage update', 'dev', 'qa', getSourceChanges('dev').slice(0, 2), 45),
    succeeded('Account validation rules', 'qa', 'uat', getSourceChanges('qa').slice(0, 2), 180),
    succeeded('Quote PDF template', 'uat', 'prod', getSourceChanges('uat'), 4320),
  ]
}

function settleDeployment(deployment: Deployment, now: number): void {
  if (deployment.status !== 'running' || deployment.startedAt === null) return

  const startedAt = Date.parse(deployment.startedAt)
  if (now - startedAt < RUN_DURATION_MS) return

  deployment.status = 'succeeded'
  deployment.finishedAt = new Date(startedAt + RUN_DURATION_MS).toISOString()
}

function settleAll(now: number): void {
  getStore().deployments.forEach((deployment) => settleDeployment(deployment, now))
}

function toView(deployment: Deployment, now: number): DeploymentView {
  const elapsedMs =
    deployment.startedAt === null ? 0 : now - Date.parse(deployment.startedAt)
  const activeIndex =
    deployment.status === 'running'
      ? Math.floor(elapsedMs / STEP_DURATION_MS)
      : null

  const steps: StepView[] = DEPLOY_STEPS.map((label, index) => {
    if (deployment.status === 'succeeded') return { label, state: 'done' }
    if (activeIndex === null) return { label, state: 'pending' }
    if (index < activeIndex) return { label, state: 'done' }
    if (index === activeIndex) return { label, state: 'active' }
    return { label, state: 'pending' }
  })

  return { ...deployment, steps }
}

export function listDeployments(now = Date.now()): DeploymentView[] {
  settleAll(now)
  return getStore()
    .deployments.map((deployment) => toView(deployment, now))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

export function getDeployment(id: string, now = Date.now()): DeploymentView | null {
  settleAll(now)
  const deployment = getStore().deployments.find((candidate) => candidate.id === id)
  return deployment ? toView(deployment, now) : null
}

export function createDeployment(
  input: NewDeployment,
  now = Date.now(),
): DeploymentView {
  const deployment: Deployment = {
    id: crypto.randomUUID(),
    name: input.name,
    source: input.source,
    target: input.target,
    status: 'draft',
    changes: [],
    createdAt: new Date(now).toISOString(),
    startedAt: null,
    finishedAt: null,
  }
  getStore().deployments.push(deployment)
  return toView(deployment, now)
}

export type QueueDeploymentResult =
  | { ok: true; deployment: DeploymentView }
  | { ok: false; reason: 'not_found' | 'not_draft' }

export function queueDeployment(
  id: string,
  changes: SourceChange[],
  now = Date.now(),
): QueueDeploymentResult {
  const deployment = getStore().deployments.find((candidate) => candidate.id === id)
  if (!deployment) return { ok: false, reason: 'not_found' }
  if (deployment.status !== 'draft') return { ok: false, reason: 'not_draft' }

  deployment.changes = changes
  deployment.status = 'queued'
  return { ok: true, deployment: toView(deployment, now) }
}

export type SaveSelectionResult =
  | { ok: true; deployment: DeploymentView }
  | { ok: false; reason: 'not_found' | 'not_draft' }

export function saveSelection(
  id: string,
  changes: SourceChange[],
  now = Date.now(),
): SaveSelectionResult {
  const deployment = getStore().deployments.find((candidate) => candidate.id === id)
  if (!deployment) return { ok: false, reason: 'not_found' }
  if (deployment.status !== 'draft') return { ok: false, reason: 'not_draft' }

  deployment.changes = changes
  return { ok: true, deployment: toView(deployment, now) }
}

export type StartDeploymentResult =
  | { ok: true; deployment: DeploymentView }
  | { ok: false; reason: 'not_found' | 'not_queued' | 'environment_busy' }

export function startDeployment(
  id: string,
  now = Date.now(),
): StartDeploymentResult {
  settleAll(now)
  const { deployments } = getStore()

  const deployment = deployments.find((candidate) => candidate.id === id)
  if (!deployment) return { ok: false, reason: 'not_found' }
  if (deployment.status !== 'queued') return { ok: false, reason: 'not_queued' }

  const environmentBusy = deployments.some(
    (candidate) =>
      candidate.target === deployment.target && candidate.status === 'running',
  )
  if (environmentBusy) return { ok: false, reason: 'environment_busy' }

  deployment.status = 'running'
  deployment.startedAt = new Date(now).toISOString()
  return { ok: true, deployment: toView(deployment, now) }
}
