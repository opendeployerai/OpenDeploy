import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setOrgDetailServiceForTests } from './org-details/service'
import { createAssistantActions, type AssistantActions } from './deployment-assistant'
import { createDeploymentService, type DeploymentService } from './deployments/service'
import { createOrgRegistry } from './environments/registry'
import { createProjectRegistry } from './projects/registry'
import type { StoryService } from './pipeline/stories'
import { setOrgGatewayForTests } from './salesforce'
import { REDACTED } from './salesforce/redact'
import { SampleOrgGateway } from './salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests, type Environment } from './storage'
import { MemoryStorage } from './storage/memory'

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: SampleOrgGateway
let dataDir: string
let registry: ReturnType<typeof createOrgRegistry>
let service: DeploymentService
let startCalls: string[]
let actions: AssistantActions

async function saveEnv(alias: string, label: string, orgType: Environment['orgType']) {
  return storage.environments.create({
    username: `${alias}@opendeploy.sample`,
    alias,
    label,
    orgType,
    instanceUrl: null,
    mode: 'sample',
  })
}

/** Narrows an action result that may be `{ error }` to its success shape, failing the test otherwise. */
function ok<T>(result: T | { error: string }): T {
  if (typeof result === 'object' && result !== null && 'error' in result) {
    throw new Error(`Unexpected error: ${String((result as { error: unknown }).error)}`)
  }
  return result as T
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-assistant-'))
  registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clockMs })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
  })
  startCalls = []
  const recordingService = {
    ...service,
    start: (id: string, options?: Parameters<DeploymentService['start']>[1]) => {
      startCalls.push(id)
      return service.start(id, options)
    },
  }
  actions = createAssistantActions({
    service: recordingService,
    registry,
    storage: () => storage,
    mode: () => 'sample',
  })
  await saveEnv('sample-dev', 'Dev', 'sandbox')
  await saveEnv('sample-qa', 'QA', 'sandbox')
  await saveEnv('sample-prod', 'Production', 'production')
})

afterEach(async () => {
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

/** Creates a deployment through the assistant and selects the first two source changes. */
async function preparedDeployment(source: string, target: string) {
  const created = ok(await actions.createDeployment({ name: 'Release', source, target }))
  if (!('deployment' in created) || !created.deployment) throw new Error('No deployment was created.')
  const listed = ok(await actions.listChanges({ environment: source }))
  if (!('changes' in listed) || !listed.changes) throw new Error('No changes were listed.')
  const ids = listed.changes.filter((change) => change.kind !== 'deleted').slice(0, 2).map((change) => change.id)
  ok(await actions.selectChanges({ deploymentId: created.deployment.id, changeIds: ids }))
  return created.deployment.id
}

describe('environment labels (Req 13.2)', () => {
  it('resolves labels ignoring case and surrounding spaces', async () => {
    const created = ok(await actions.createDeployment({ name: 'Release', source: ' dev ', target: 'qa' }))
    expect(created).toMatchObject({ deployment: { source: 'Dev', target: 'QA', status: 'draft' } })
  })

  it('returns an error listing the valid labels for an unknown label', async () => {
    const result = await actions.createDeployment({ name: 'Release', source: 'Staging', target: 'QA' })
    expect(result).toEqual({
      error: 'No environment is labeled "Staging". Valid labels: Dev, QA, Production.',
      validLabels: ['Dev', 'QA', 'Production'],
    })
    expect(await storage.deployments.list({ mode: 'sample' })).toEqual([])

    const changes = await actions.listChanges({ environment: 'uat' })
    expect(changes).toMatchObject({ validLabels: ['Dev', 'QA', 'Production'] })
  })
})

describe('validateAndDeploy', () => {
  it('only validates a production target and asks the user to confirm on the review screen (Req 13.3)', async () => {
    const id = await preparedDeployment('Dev', 'production')

    const result = await actions.validateAndDeploy({ deploymentId: id })

    expect(result).toMatchObject({
      started: false,
      deployed: false,
      needsConfirmation: true,
      reviewUrl: `/deployments/${id}/review`,
      validationStatus: 'running',
    })
    expect(startCalls).toEqual([])
    const stored = await storage.deployments.get(id)
    expect(stored?.status).toBe('queued')
    expect(stored?.validation.status).toBe('running')
    expect(stored?.validation.jobId).not.toBeNull()
  })

  it('queues and starts a deployment to a non-production target', async () => {
    const id = await preparedDeployment('Dev', 'QA')

    const result = await actions.validateAndDeploy({ deploymentId: id })

    expect(result).toMatchObject({ started: true, deployment: { id, status: 'running' } })
    expect(startCalls).toEqual([id])
  })
})

describe('redaction (Req 12.6)', () => {
  it('removes session ids and SFDX auth URLs from tool results', async () => {
    const sessionId = `00D5g000004abcd!${'A'.repeat(48)}`
    const redacting = createAssistantActions({
      service,
      registry,
      storage: () => storage,
      mode: () => 'sample',
      finder: {
        listChanges: async () => ({
          tracking: true,
          fetchedAt: now().toISOString(),
          windowDays: 30,
          changes: [
            {
              id: 'ApexClass:Leaky',
              type: 'ApexClass',
              name: 'force://client:secret:token@example.my.salesforce.com',
              modifiedBy: sessionId,
              lastModified: now().toISOString(),
              kind: 'changed',
              namespace: null,
              displayName: 'force://client:secret:token@example.my.salesforce.com',
              installed: false,
            },
          ],
        }),
      },
    })

    const result = JSON.stringify(await redacting.listChanges({ environment: 'Dev' }))
    expect(result).not.toContain(sessionId)
    expect(result).not.toContain('force://')
    expect(result).toContain(REDACTED)
  })
})

describe('project and pipeline tools (Req 17)', () => {
  let projectRoot: string

  async function registerProject(versionControl = false) {
    projectRoot = path.join(dataDir, 'proj')
    await mkdir(path.join(projectRoot, 'force-app', 'main', 'default', 'classes'), { recursive: true })
    await writeFile(path.join(projectRoot, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
    await writeFile(path.join(projectRoot, 'force-app', 'main', 'default', 'classes', 'Foo.cls'), 'public class Foo {}')
    await writeFile(
      path.join(projectRoot, 'force-app', 'main', 'default', 'classes', 'Foo.cls-meta.xml'),
      '<?xml version="1.0"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>60.0</apiVersion><status>Active</status></ApexClass>',
    )
    const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
    const registered = await projects.register({ root: projectRoot, label: 'Core' })
    if (!registered.ok) throw new Error(registered.message)
    if (versionControl) await storage.projects.setVersionControl(registered.project.id, true)
    return { projects, project: registered.project }
  }

  function projectActions(extra: Parameters<typeof createAssistantActions>[0] = {}) {
    return createAssistantActions({ service, registry, storage: () => storage, mode: () => 'sample', ...extra })
  }

  it('lists projects by label with availability and the version control flag', async () => {
    const { projects } = await registerProject()
    const result = ok(await projectActions({ projects }).listProjects())
    expect(result).toMatchObject({ projects: [{ label: 'Core', available: true, versionControl: false }] })
  })

  it('reports an unknown project label with the valid ones', async () => {
    const { projects } = await registerProject()
    const result = await projectActions({ projects }).showLocalChanges({ project: 'Nope' })
    expect(result).toMatchObject({ validLabels: ['Core'] })
  })

  it('refuses git, story, and pipeline views when version control is off', async () => {
    const { projects } = await registerProject(false)
    const a = projectActions({ projects })
    for (const result of [await a.showGit({ project: 'core' }), await a.listUserStories({ project: 'core' }), await a.listPipelineStages({ project: 'core' }), await a.showPromotionStatus({ project: 'core' })]) {
      expect(result).toMatchObject({ error: expect.stringContaining('Version control is off') })
    }
  })

  it('creates a story through the story service and redacts the result', async () => {
    const { projects, project } = await registerProject(true)
    const create = vi.fn(async () => ({
      ok: true as const,
      story: { id: 'US-0001', projectId: project.id, title: 'force://c:s:t@x.my.salesforce.com', startStageId: 's1', changeList: [], createdAt: 'now' },
    }))
    const stories = { list: vi.fn(async () => []), create } as unknown as Pick<StoryService, 'list' | 'create'>
    const result = ok(await projectActions({ projects, stories }).createUserStory({ project: 'Core', title: 'Add Foo' }))
    expect(create).toHaveBeenCalledWith({ projectId: project.id, title: 'Add Foo', startStageId: undefined })
    expect(result).toMatchObject({ created: true, featureBranch: 'feature/US-0001' })
    expect(JSON.stringify(result)).not.toContain('force://')
  })

  it('returns the story service refusal as a plain error', async () => {
    const { projects } = await registerProject(true)
    const stories = {
      list: async () => [],
      create: async () => ({ ok: false as const, reason: 'invalid_title' as const, rule: 'empty' as const, message: 'Enter a title for the user story.' }),
    }
    const result = await projectActions({ projects, stories }).createUserStory({ project: 'Core', title: ' ' })
    expect(result).toMatchObject({ created: false, reason: 'invalid_title', error: 'Enter a title for the user story.' })
  })

  it('redacts Remote URL credentials in git output (Req 17.6)', async () => {
    const { projects } = await registerProject(true)
    const git = {
      listBranches: async () => ({ ok: true as const, value: [{ name: 'main', current: true, upstream: null }] }),
      readStatus: async () => ({
        ok: true as const,
        value: { currentBranch: 'main', upstream: null, ahead: 0, behind: 0, hasCommits: true, staged: [], changed: [], untracked: [] },
      }),
      listRemotes: async () => ({
        ok: true as const,
        value: [{ name: 'origin', fetchUrl: 'https://user:hunter2@example.com/r.git', pushUrl: 'https://user:hunter2@example.com/r.git' }],
      }),
    }
    const result = JSON.stringify(ok(await projectActions({ projects, git }).showGit({ project: 'Core' })))
    expect(result).not.toContain('hunter2')
    expect(result).toContain('"currentBranch":"main"')
  })

  it('deploys from a project by validating only and pointing to the review screen (Req 17.4)', async () => {
    const { projects } = await registerProject()
    const a = projectActions({ projects })
    const created = ok(await a.createDeployment({ name: 'From project', sourceProject: 'core', target: 'QA' }))
    if (!('deployment' in created) || !created.deployment) throw new Error('No deployment was created.')
    const id = created.deployment.id
    expect(created.deployment).toMatchObject({ sourceKind: 'project', targetIsProduction: false })
    ok(await a.selectChanges({ deploymentId: id, changeIds: ['ApexClass:Foo'] }))

    const result = await a.validateAndDeploy({ deploymentId: id })

    expect(result).toMatchObject({ started: false, deployed: false, needsConfirmation: true, reviewUrl: `/deployments/${id}/review` })
    expect(startCalls).toEqual([])
  })

  it('rejects giving both or neither of source and sourceProject', async () => {
    expect(await actions.createDeployment({ name: 'x', target: 'QA' })).toMatchObject({ error: expect.any(String) })
    expect(await actions.createDeployment({ name: 'x', source: 'Dev', sourceProject: 'Core', target: 'QA' })).toMatchObject({ error: expect.any(String) })
  })
})