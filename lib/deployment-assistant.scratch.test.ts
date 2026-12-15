import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createAssistantActions, type AssistantActions } from './deployment-assistant'
import { createOrgRegistry } from './environments/registry'
import { SampleLifecycleGateway } from './orgs/sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from './orgs/service'
import { createProjectRegistry } from './projects/registry'
import type { AuthorizedOrg } from './salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from './salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from './salesforce/sample-orgs'
import type { AgentAccessLevel, Environment, LocalProject } from './storage'
import { MemoryStorage } from './storage/memory'

// org-lifecycle-management R13.1, R13.2, R13.9: the Deployment_Assistant's scratch org tools call
// the OrgLifecycleService with an `agent` actor, behind the same scratchToolGate as the MCP_Server.

const START = Date.parse('2026-05-04T12:00:00.000Z')
const SCRATCH = 'feature-one@opendeploy-scratch.sample'
const OTHER_SCRATCH = 'teammate@opendeploy-scratch.sample'

let dataDir: string
let storage: MemoryStorage
let service: OrgLifecycleService
let actions: AssistantActions
let devHubEnv: Environment

function scratchOrg(username: string, alias: string): AuthorizedOrg {
  return {
    username,
    alias,
    orgId: '00D0000000SCRATCHA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: '2026-05-11',
  }
}

async function registerProject(label: string): Promise<LocalProject> {
  const root = path.join(dataDir, label)
  const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
  await mkdir(classes, { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  await writeFile(path.join(classes, 'Greeter.cls'), 'public class Greeter {}')
  return storage.projects.create({ mode: 'sample', label, root, defaultPackageDir: 'force-app' })
}

async function setLevel(scope: 'environment' | 'project', id: string, level: AgentAccessLevel) {
  await storage.accessLevels.set(scope, id, level)
}

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-assistant-scratch-'))
  storage = new MemoryStorage()
  const orgGateway = new SampleOrgGateway({ now: () => START, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => orgGateway, mode: () => 'sample', now: () => START })
  const lifecycle = new SampleLifecycleGateway({ now: () => START })
  service = createOrgLifecycleService({
    gateway: async () => lifecycle,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: () => START,
    dataDir: () => dataDir,
    ownerId: () => 'owner-test:1',
  })
  actions = createAssistantActions({
    orgs: service,
    storage: () => storage,
    mode: () => 'sample',
    projects: createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir }),
    sessionId: 'chat-1',
  })

  putSimulatedOrg(scratchOrg(SCRATCH, 'feature'))
  putSimulatedOrg(scratchOrg(OTHER_SCRATCH, 'teammate'))
  await storage.managedScratchOrgs.create({
    mode: 'sample',
    username: SCRATCH,
    orgId: '00D0000000SCRATCHA',
    alias: 'feature',
    devHubUsername: SAMPLE_DEV_HUB_USERNAME,
    expirationDate: '2026-05-11',
    operationId: null,
  })
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
  devHubEnv = await storage.environments.create({
    username: SAMPLE_DEV_HUB_USERNAME,
    alias: 'devhub',
    label: 'Dev Hub',
    orgType: 'production',
    instanceUrl: null,
    mode: 'sample',
  })
  await storage.agentSettings.set({ enabled: true })
  await setLevel('environment', devHubEnv.id, 'non-production')
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('scratch org gate (R13.3 to R13.7)', () => {
  it('refuses every scratch org tool while Agent_Access is off', async () => {
    await storage.agentSettings.set({ enabled: false })
    for (const result of [
      await actions.showDevHub(),
      await actions.listScratchOrgs(),
      await actions.createScratchOrg({ alias: 'next' }),
      await actions.runApexTests({ org: 'feature' }),
    ]) {
      expect(result).toMatchObject({ code: 'agent_access_off' })
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses with devhub_not_saved when the Dev Hub is not saved as an Environment', async () => {
    await storage.environments.remove(devHubEnv.id)
    expect(await actions.listScratchOrgs()).toMatchObject({ code: 'devhub_not_saved' })
    expect(await actions.createScratchOrg({ alias: 'next' })).toMatchObject({ code: 'devhub_not_saved' })
  })

  it('allows reads at read-only and refuses writes below non-production, naming the Dev Hub', async () => {
    await setLevel('environment', devHubEnv.id, 'read-only')
    expect(await actions.showDevHub()).toMatchObject({ devHub: { username: SAMPLE_DEV_HUB_USERNAME, label: 'Dev Hub' }, available: true })
    const listed = await actions.listScratchOrgs()
    expect(listed).toMatchObject({ total: expect.any(Number) })
    expect((listed as { scratchOrgs: { username: string; managed: boolean }[] }).scratchOrgs).toContainEqual(
      expect.objectContaining({ username: SCRATCH, managed: true }),
    )

    const denied = await actions.createScratchOrg({ alias: 'next' })
    expect(denied).toMatchObject({ code: 'permission_denied', error: expect.stringContaining('Dev Hub') })
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses reads at off', async () => {
    await setLevel('environment', devHubEnv.id, 'off')
    expect(await actions.showDevHub()).toMatchObject({ code: 'permission_denied' })
  })

  it('acts only on Managed_Scratch_Orgs (R13.6)', async () => {
    const project = await registerProject('core')
    await setLevel('project', project.id, 'non-production')
    for (const result of [
      await actions.deleteScratchOrg({ org: 'teammate' }),
      await actions.runApexTests({ org: OTHER_SCRATCH }),
      await actions.pushToScratchOrg({ project: 'core', org: 'teammate' }),
    ]) {
      expect(result).toMatchObject({ code: 'not_managed_scratch_org' })
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('needs non-production on the Local_Project for a Scratch_Push (R13.7)', async () => {
    const project = await registerProject('core')
    await setLevel('project', project.id, 'read-only')
    const denied = await actions.pushToScratchOrg({ project: 'core', org: 'feature' })
    expect(denied).toMatchObject({ code: 'permission_denied', error: expect.stringContaining('project core') })
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })
})

describe('scratch org operations (R13.1, R13.2)', () => {
  it('creates a scratch org as the agent and reads the operation back', async () => {
    const created = await actions.createScratchOrg({ alias: 'next', durationDays: 3 })
    expect(created).toMatchObject({ started: true, operation: { kind: 'scratch_create', target: 'next', startedBy: 'agent', final: false } })
    const id = (created as { operation: { id: string } }).operation.id

    const stored = await storage.orgOperations.get(id)
    expect(stored?.params).toMatchObject({ alias: 'next', durationDays: 3, saveAsLabel: null, agentSessionId: 'chat-1' })
    expect(await actions.getOrgOperation({ operationId: id })).toMatchObject({ operation: { id, kind: 'scratch_create' } })
  })

  it('pushes to and runs tests in a Managed_Scratch_Org as the agent', async () => {
    const project = await registerProject('core')
    await setLevel('project', project.id, 'non-production')
    const pushed = await actions.pushToScratchOrg({ project: 'core', org: 'feature' })
    expect(pushed).toMatchObject({ started: true, operation: { kind: 'push', startedBy: 'agent' } })

    // A second scratch org, so the running push does not make the target busy.
    await storage.managedScratchOrgs.create({
      mode: 'sample',
      username: OTHER_SCRATCH,
      orgId: '00D0000000SCRATCHB',
      alias: 'teammate',
      devHubUsername: SAMPLE_DEV_HUB_USERNAME,
      expirationDate: '2026-05-11',
      operationId: null,
    })
    const tests = await actions.runApexTests({ org: 'teammate', classNames: ['GreeterTest'] })
    expect(tests).toMatchObject({ started: true, operation: { kind: 'test_run', startedBy: 'agent' } })
    const op = await storage.orgOperations.get((tests as { operation: { id: string } }).operation.id)
    expect(op?.params).toMatchObject({ classNames: ['GreeterTest'], agentSessionId: 'chat-1' })
  })

  it('deletes a Managed_Scratch_Org', async () => {
    const deleted = await actions.deleteScratchOrg({ org: 'feature' })
    expect(deleted).toMatchObject({ deleted: true, username: SCRATCH, savedEnvironmentRemoved: false })
    const records = await storage.managedScratchOrgs.list('sample')
    expect(records.find((r) => r.username === SCRATCH)?.deletedAt).not.toBeNull()
  })

  it('returns unknown_operation for an id that is not a scratch org operation of this mode', async () => {
    expect(await actions.getOrgOperation({ operationId: 'missing' })).toMatchObject({ code: 'unknown_operation' })
  })
})
