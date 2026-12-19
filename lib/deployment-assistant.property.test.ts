import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setOrgDetailServiceForTests } from './org-details/service'
import { createAssistantActions, createDeploymentAssistant } from './deployment-assistant'
import { createDeploymentService, type DeploymentService } from './deployments/service'
import { createOrgRegistry } from './environments/registry'
import { createProjectRegistry } from './projects/registry'
import { setOrgGatewayForTests } from './salesforce'
import { SampleOrgGateway } from './salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from './storage'
import { MemoryStorage } from './storage/memory'

// Feature: local-projects-and-version-control, Property 31: The assistant tool set excludes every forbidden action

const ALLOWED = [
  'listEnvironments',
  'listDeployments',
  'getDeploymentStatus',
  'createDeployment',
  'listChanges',
  'selectChanges',
  'validateDeployment',
  'validateAndDeploy',
  'listProjects',
  'showLocalChanges',
  'showGit',
  'listUserStories',
  'listPipelineStages',
  'showPromotionStatus',
  'createUserStory',
  // org-lifecycle-management R13.1: scratch org tools.
  'showDevHub',
  'listScratchOrgs',
  'createScratchOrg',
  'deleteScratchOrg',
  'pushToScratchOrg',
  'runApexTests',
  'getOrgOperation',
  // bulk-data-migration R14.1: data migration tools.
  'listMigrationPlans',
  'getMigrationPlan',
  'startMigrationDryRun',
  'startMigrationRun',
  'getMigrationRun',
  'startDataComparison',
  'getDataComparison',
]

const FORBIDDEN = /commit|merge|push|promot|branch|checkout|reset|rebase|versionControl|enableVersionControl|disableVersionControl|startDeployment|^start/i
/** Names that match the forbidden pattern but are read-only by design. */
const READ_ONLY_EXCEPTIONS = new Set(['showPromotionStatus'])
/** A Scratch_Push deploys source to a Managed_Scratch_Org; it is not a Git push (org-lifecycle R13.1). */
const SCRATCH_EXCEPTIONS = new Set(['pushToScratchOrg'])
/** Data migration starts go through migrationToolGate; none edits plans, retries, rolls back, or copies (bulk-data-migration R14.7). */
const MIGRATION_EXCEPTIONS = new Set(['startMigrationDryRun', 'startMigrationRun', 'startDataComparison'])

const stubModel = { specificationVersion: 'v3', provider: 'stub', modelId: 'stub' } as never

const clockMs = Date.parse('2026-05-04T12:00:00.000Z')
const now = () => new Date(clockMs)
let storage: MemoryStorage
let dataDir: string
let service: DeploymentService
let registry: ReturnType<typeof createOrgRegistry>
let startCalls: string[]

beforeEach(async () => {
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  const gateway = new SampleOrgGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-assistant-prop-'))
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
})

afterEach(async () => {
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('Property 31: validateAndDeploy from a project', () => {
  it('never calls start for a project source, whatever the target', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const root = path.join(dataDir, 'proj')
    const classes = path.join(root, 'force-app', 'main', 'default', 'classes')
    await mkdir(classes, { recursive: true })
    await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
    await writeFile(path.join(classes, 'Foo.cls'), 'public class Foo {}')
    await writeFile(
      path.join(classes, 'Foo.cls-meta.xml'),
      '<?xml version="1.0"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>60.0</apiVersion><status>Active</status></ApexClass>',
    )
    const projects = createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir })
    const registered = await projects.register({ root, label: 'Core' })
    if (!registered.ok) throw new Error(registered.message)
    for (const [alias, label, orgType] of [['d', 'Dev', 'sandbox'], ['q', 'QA', 'sandbox'], ['p', 'Production', 'production']] as const) {
      await storage.environments.create({ username: `${alias}@x.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
    }
    const a = createAssistantActions({
      service: {
        ...service,
        start: (id: string, options?: Parameters<DeploymentService['start']>[1]) => {
          startCalls.push(id)
          return service.start(id, options)
        },
      },
      registry,
      storage: () => storage,
      mode: () => 'sample',
      projects,
    })

    await fc.assert(
      fc.asyncProperty(fc.constantFrom('Dev', 'QA', 'Production'), fc.boolean(), async (target, validateFirst) => {
        const created = await a.createDeployment({ name: 'P', sourceProject: 'Core', target })
        const id = (created as { deployment?: { id: string } }).deployment?.id
        expect(id).toBeDefined()
        await a.selectChanges({ deploymentId: id as string, changeIds: ['ApexClass:Foo'] })
        if (validateFirst) await a.validateDeployment({ deploymentId: id as string })
        const result = await a.validateAndDeploy({ deploymentId: id as string })
        expect(result).toMatchObject({ started: false, deployed: false })
        expect(startCalls).toEqual([])
      }),
      { numRuns: 100 },
    )
    // Each run creates, compares, and validates a deployment from the project
    // folder (file I/O); 100 runs can pass 60 s under full-suite load.
  }, 300_000)
})

describe('Property 31: assistant tool set', () => {
  it('exposes exactly the allowed tools and no forbidden action', () => {
    const agent = createDeploymentAssistant({ model: stubModel, service, registry, storage: () => storage, mode: () => 'sample' })
    const names = Object.keys((agent as unknown as { tools: Record<string, unknown> }).tools)

    for (const name of ALLOWED) expect(names).toContain(name)
    expect([...names].sort()).toEqual([...ALLOWED].sort())
    for (const name of names) {
      if (!READ_ONLY_EXCEPTIONS.has(name) && !SCRATCH_EXCEPTIONS.has(name) && !MIGRATION_EXCEPTIONS.has(name)) expect(name).not.toMatch(FORBIDDEN)
    }
    // No plan editing, retry, rollback, or copy tool (bulk-data-migration R14.7).
    for (const name of names) expect(name).not.toMatch(/(save|create|update|delete|edit)MigrationPlan|retry|rollback|copy/i)
    // No org login, Dev Hub designation, or sandbox tool (org-lifecycle R13.9).
    for (const name of names) expect(name).not.toMatch(/login|designate|sandbox|setDevHub|clearDevHub|reconnect/i)
    // createUserStory is the only mutating pipeline tool.
    const pipelineTools = names.filter((n) => /Story|Stage|Promotion|Git|Project/.test(n))
    const mutating = pipelineTools.filter((n) => /^(create|update|delete|set|add|remove|run|start)/i.test(n))
    expect(mutating).toEqual(['createUserStory'])
  })

  it('the assistant actions expose no forbidden action', () => {
    const actions = createAssistantActions({ service, registry, storage: () => storage, mode: () => 'sample' })
    for (const name of Object.keys(actions)) {
      expect(ALLOWED).toContain(name)
    }
  })

  it('redacts generated secrets and credentialed URLs in every tool result, and never starts a non-org deployment', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9]{8,16}$/),
        fc.stringMatching(/^[a-z]{3,8}$/),
        fc.stringMatching(/^[A-Za-z0-9]{8,16}$/),
        async (secret, user, sessionTail) => {
          const sessionId = `00D5g000004abcd!${sessionTail}${'A'.repeat(40)}`
          const credUrl = `https://${user}:${secret}@example.com/repo.git`
          const sfdxUrl = `force://client:${secret}:token@example.my.salesforce.com`

          const localStorage = new MemoryStorage({ now })
          setStorageForTests(localStorage)
          const env = (alias: string, label: string) =>
            localStorage.environments.create({ username: `${alias}@x.sample`, alias, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
          await env('a', 'Dev')
          await env('b', 'QA')
          const localRegistry = createOrgRegistry({ storage: () => localStorage, gateway: async () => new SampleOrgGateway({ now: () => clockMs }), mode: () => 'sample', now: () => clockMs })
          const localService = createDeploymentService({
            storage: () => localStorage,
            gateway: async () => new SampleOrgGateway({ now: () => clockMs }),
            registry: () => localRegistry,
            mode: () => 'sample',
            now,
            dataDir: () => dataDir,
          })
          const projects = createProjectRegistry({ storage: () => localStorage, mode: () => 'sample', dataDir: () => dataDir })
          const projectList = {
            list: async () => [
              {
                id: 'p1',
                label: 'Core',
                root: credUrl,
                defaultPackageDir: sfdxUrl,
                versionControl: true,
                availability: { available: true as const },
              },
            ],
          } as unknown as Pick<typeof projects, 'list'>

          const a = createAssistantActions({
            service: {
              ...localService,
              start: (id: string, options?: Parameters<DeploymentService['start']>[1]) => {
                startCalls.push(id)
                return localService.start(id, options)
              },
            },
            registry: localRegistry,
            storage: () => localStorage,
            mode: () => 'sample',
            projects: projectList,
            git: {
              listBranches: async () => ({ ok: true as const, value: [{ name: 'main', current: true, upstream: null }] }),
              readStatus: async () => ({
                ok: true as const,
                value: { currentBranch: 'main', upstream: null, ahead: 0, behind: 0, hasCommits: true, staged: [], changed: [], untracked: [] },
              }),
              listRemotes: async () => ({
                ok: true as const,
                value: [{ name: 'origin', fetchUrl: credUrl, pushUrl: credUrl }],
              }),
            } as never,
            stories: {
              list: async () => [],
              create: async () => ({
                ok: true as const,
                story: { id: 'US-0001', projectId: 'p1', title: `${credUrl} ${sessionId}`, startStageId: 's1', changeList: [], createdAt: 'now' },
              }),
            } as never,
            finder: {
              listChanges: async () => ({
                tracking: true,
                fetchedAt: now().toISOString(),
                windowDays: 30,
                changes: [
                  { id: 'ApexClass:X', type: 'ApexClass', name: sfdxUrl, modifiedBy: sessionId, lastModified: now().toISOString(), kind: 'changed' as const, namespace: null, displayName: sfdxUrl, installed: false },
                ],
              }),
            },
          })

          const results = [
            await a.listProjects(),
            await a.showGit({ project: 'Core' }),
            await a.createUserStory({ project: 'Core', title: 'x' }),
            await a.listChanges({ environment: 'Dev' }),
          ]
          const text = JSON.stringify(results)
          expect(text).not.toContain(secret)
          expect(text).not.toContain(sessionId)
          expect(text).not.toContain('force://')

          // validateAndDeploy for a non-org source never calls start.
          for (const target of ['QA', 'Dev']) {
            const created = await a.createDeployment({ name: 'P', sourceProject: 'Core', target })
            const id = (created as { deployment?: { id: string } }).deployment?.id
            if (id) await a.validateAndDeploy({ deploymentId: id })
          }
          expect(startCalls).toEqual([])
        },
      ),
      { numRuns: 100 },
    )
  })
})
