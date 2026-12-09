// Property 53: Every list tool returns only records of the current mode (R26.4).
//
// Each run stores a random world with records under both Org_Data_Source modes
// (`cli` and `sample`): Environments, Local_Projects (labels may repeat across
// modes), Pipelines, User_Stories, deployments (org and project sources),
// Approval_Requests, and Agent_Jobs, every one at a visible Agent_Access_Level.
// Then, for each mode in turn, the mode is set the way the process sets it
// (OPENDEPLOY_ORG_SOURCE + resetConfigForTests). The dispatch pipeline and the
// handlers both read it from getConfig, so both paths see the same mode. Every
// list tool is dispatched (paging through every page), and the test asserts:
//
// - every returned record belongs to the current mode, and every visible record
//   of the current mode is returned;
// - get_deployment, get_approval_request, and get_job answer an id of the other
//   mode with not_found (and an id of the current mode with a result);
// - a label that exists only in the other mode is not_found for the
//   label-addressed list tools;
// - listResources returns only URIs of the current mode, and all of them.
//
// No `sf` runs: `runSf` and `CliOrgGateway` throw and count on use. Sample mode
// uses the real SampleOrgGateway; cli mode gets a gateway that lists no orgs.
// The real domain services are built on the run's MemoryStorage. The approval
// capture returns the stored binding, so pending requests stay pending.
//
// Not covered with current-mode data, because they need a live Git_Repository
// or org listing: list_changes, list_local_changes, list_branches, and
// list_missing_stories. For those the test checks the isolation of their
// target lookup only (an other-mode label is not_found), which is answered
// before any Git or org work.
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { createDeploymentService } from '@/lib/deployments/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import { createPipelineService } from '@/lib/pipeline/pipelines'
import { createStoryService } from '@/lib/pipeline/stories'
import { createProjectRegistry } from '@/lib/projects/registry'
import { resetOrgGatewayForTests, setOrgGatewayForTests } from '@/lib/salesforce'
import type { OrgGateway } from '@/lib/salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgSourceMode } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import { addresses } from './addresses'
import { bindingHash } from './approvals/binding'
import { createApprovalService } from './approvals/service'
import { createAgentJobService } from './jobs/service'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from './pipeline'
import { createSessionLimiter } from './rate-limit'
import { listResources, resourceUris } from './resources'
import type { McpServices } from './services'
import type { ElicitationPort } from './tool'
import { findTool } from './tools/index'

const cli = vi.hoisted(() => ({ runSfCalls: [] as string[][], gatewaysBuilt: 0 }))

vi.mock('@/lib/salesforce/cli-runner', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/salesforce/cli-runner')>()
  return {
    ...original,
    runSf: (command: { args: string[] }) => {
      cli.runSfCalls.push(command.args)
      throw new Error(`the mode isolation test must not run sf ${command.args.join(' ')}`)
    },
  }
})

vi.mock('@/lib/salesforce/cli-gateway', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/salesforce/cli-gateway')>()
  return {
    ...original,
    CliOrgGateway: class {
      constructor() {
        cli.gatewaysBuilt++
        throw new Error('the mode isolation test must not construct CliOrgGateway')
      }
    },
  }
})

const RUNS = 100
const MODES: readonly OrgSourceMode[] = ['cli', 'sample']
const ENV_LABELS = ['Dev', 'QA', 'UAT', 'Prod', 'Hotfix'] as const
const PROJECT_LABELS = ['App', 'Core', 'Web'] as const
const VISIBLE: readonly Exclude<AgentAccessLevel, 'off'>[] = ['read-only', 'non-production', 'full-with-approval']
const ENV_KEYS = ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const MISSING_ROOT = path.join(os.tmpdir(), 'od-mode-isolation-missing')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

// --- Generators ------------------------------------------------------------------

const levelArb = fc.constantFrom(...VISIBLE)

const modeWorldArb = fc.record({
  envs: fc.shuffledSubarray([...ENV_LABELS]).chain((labels) =>
    fc.tuple(...labels.map((label) => fc.record({ label: fc.constant(label), level: levelArb }))).map((envs) => envs),
  ),
  projects: fc.shuffledSubarray([...PROJECT_LABELS]).chain((labels) =>
    fc
      .tuple(
        ...labels.map((label) =>
          fc.record({ label: fc.constant(label), level: levelArb, pipeline: fc.boolean(), stories: fc.integer({ min: 0, max: 3 }) }),
        ),
      )
      .map((projects) => projects),
  ),
  deployments: fc.array(
    fc.record({ src: fc.nat(), tgt: fc.nat(), project: fc.option(fc.nat(), { nil: null }), approval: fc.boolean() }),
    { maxLength: 4 },
  ),
  jobs: fc.integer({ min: 0, max: 3 }),
})

const worldArb = fc.record({ cli: modeWorldArb, sample: modeWorldArb, limit: fc.integer({ min: 1, max: 3 }) })

// --- World -----------------------------------------------------------------------

type Expected = {
  envLabels: string[]
  projects: { id: string; label: string; root: string; pipeline: boolean; storyTitles: string[] }[]
  deployments: string[]
  approvals: string[]
  jobs: string[]
}

async function seedMode(storage: MemoryStorage, mode: OrgSourceMode, w: {
  envs: { label: string; level: Exclude<AgentAccessLevel, 'off'> }[]
  projects: { label: string; level: Exclude<AgentAccessLevel, 'off'>; pipeline: boolean; stories: number }[]
  deployments: { src: number; tgt: number; project: number | null; approval: boolean }[]
  jobs: number
}): Promise<Expected> {
  const expected: Expected = { envLabels: [], projects: [], deployments: [], approvals: [], jobs: [] }

  const envs = []
  for (const e of w.envs) {
    const env = await storage.environments.create({
      username: `${mode}-${e.label.toLowerCase()}@od.test`,
      alias: null,
      label: e.label,
      orgType: e.label === 'Prod' ? 'production' : 'sandbox',
      instanceUrl: null,
      mode,
    })
    await storage.accessLevels.set('environment', env.id, e.level)
    envs.push(env)
    expected.envLabels.push(env.label)
  }

  const projects = []
  for (const p of w.projects) {
    const project = await storage.projects.create({ mode, label: p.label, root: path.join(MISSING_ROOT, mode, p.label), defaultPackageDir: 'force-app' })
    await storage.accessLevels.set('project', project.id, p.level)
    let startStageId = 'none'
    const withPipeline = p.pipeline && envs.length > 0
    if (withPipeline) {
      const pipeline = await storage.pipelines.save({
        projectId: project.id,
        mainBranch: `b${envs.length - 1}`,
        stages: envs.map((env, i) => ({ environmentId: env.id, envBranch: `b${i}` })),
      })
      startStageId = [...pipeline.stages].sort((a, b) => a.position - b.position)[0].id
    }
    const storyTitles: string[] = []
    for (let i = 0; i < p.stories; i += 1) {
      const title = `${mode} ${p.label} story ${i}`
      await storage.userStories.create({ projectId: project.id, title, startStageId })
      storyTitles.push(title)
    }
    projects.push(project)
    expected.projects.push({ id: project.id, label: project.label, root: project.root, pipeline: withPipeline, storyTitles })
  }

  // Storage refuses a deployment whose source and target are the same Environment.
  if (envs.length > 1) {
    for (const [i, d] of w.deployments.entries()) {
      const s = d.src % envs.length
      const source = envs[s]
      const target = envs[(s + 1 + (d.tgt % (envs.length - 1))) % envs.length]
      const project = d.project !== null && projects.length > 0 ? projects[d.project % projects.length] : null
      const deployment = await storage.deployments.create({
        mode,
        name: `${mode} deployment ${i}`,
        sourceEnvId: source.id,
        targetEnvId: target.id,
        sourceUsername: source.username,
        targetUsername: target.username,
        sourceLabel: project ? project.label : source.label,
        targetLabel: target.label,
        targetOrgType: target.orgType,
        selectionHash: 'h',
        ...(project ? { source: { kind: 'project' as const, projectId: project.id, projectLabel: project.label } } : {}),
      })
      expected.deployments.push(deployment.id)
      if (d.approval) {
        const binding = {
          deploymentId: deployment.id,
          selectionHash: 'a'.repeat(64),
          validationId: '0Af000000000001',
          targetEnvironmentId: target.id,
          targetLabel: target.label,
          testLevel: 'RunLocalTests' as const,
        }
        const request = await storage.approvals.create({
          kind: 'deployment',
          binding,
          bindingHash: bindingHash(binding),
          clientIdentity: { name: 'mode-test', version: '1' },
          agentJobId: null,
          requestedAt: new Date(Date.now() - i * 1000).toISOString(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
        expected.approvals.push(request.id)
      }
    }
  }

  for (let i = 0; i < w.jobs; i += 1) {
    const id = `job_${mode}${String(i).padStart(4, '0')}`
    await storage.agentJobs.create({
      id,
      kind: 'retrieve',
      mode,
      phase: 'tracking',
      ownerId: 'other-owner',
      heartbeatAt: Date.now(),
      cancelRequested: false,
      deploymentId: null,
      validationJobId: null,
      promotionId: null,
      projectId: null,
      pipelineRunId: null,
      approvalId: null,
      step: null,
      progress: null,
      storedStatus: 'running',
      result: null,
      errorCode: null,
      errorMessage: null,
      clientName: 'mode-test',
      clientVersion: '1',
      sessionId: 'other-session',
      createdAt: new Date(Date.now() - i * 1000).toISOString(),
      finishedAt: null,
    })
    expected.jobs.push(id)
  }
  return expected
}

/** The real domain services on `storage`; the mode is read from getConfig by each of them. */
function buildServices(storage: MemoryStorage, gateway: OrgGateway): McpServices {
  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway })
  const projects = createProjectRegistry({ storage: () => storage })
  const deployments = createDeploymentService({ storage: () => storage, gateway: async () => gateway, registry: () => registry, projects: () => projects })
  const approvals = createApprovalService({
    storage: () => storage,
    now: () => Date.now(),
    // The live binding equals the stored one: nothing changed since the request.
    capture: {
      captureBinding: async (deploymentId: string) => {
        const [request] = await storage.approvals.list({ deploymentId })
        return request ? { ok: true, binding: request.binding } : { ok: false, reason: 'not_found', what: 'deployment' }
      },
    } as unknown as Parameters<typeof createApprovalService>[0]['capture'],
  })
  const unused = (name: string) =>
    new Proxy({}, { get: () => () => Promise.reject(new Error(`${name} is not used by the mode isolation test`)) })
  return {
    deployments,
    registry,
    finder: unused('finder'),
    projects,
    retrieve: unused('retrieve'),
    localChanges: unused('localChanges'),
    repo: unused('repo'),
    stories: createStoryService({ storage: () => storage }),
    pipelines: createPipelineService({ storage: () => storage, listOrgs: async () => (await registry.listOrgs()).orgs }),
    promotions: unused('promotions'),
    runs: unused('runs'),
    approvals,
    jobs: createAgentJobService({ storage: () => storage, stderr: () => {} }),
    storage,
    clock: { now: () => new Date() },
  } as unknown as McpServices
}

function setMode(mode: OrgSourceMode): void {
  process.env.OPENDEPLOY_ORG_SOURCE = mode
  resetConfigForTests()
}

// --- Calls -----------------------------------------------------------------------

type Caller = (name: string, args?: Json) => Promise<ToolCallResult>

function okValue(name: string, result: ToolCallResult): Json {
  expect(result.isError, `${name}: ${JSON.stringify(result.structuredContent)}`).toBeUndefined()
  return result.structuredContent as Json
}

function expectNotFound(name: string, args: Json, result: ToolCallResult): void {
  expect(result.isError, `${name} ${JSON.stringify(args)} should be not_found: ${JSON.stringify(result.structuredContent)}`).toBe(true)
  expect((result.structuredContent as Json).errorCode, `${name} ${JSON.stringify(args)}`).toBe('not_found')
}

/** Every item of a paginated list tool, following nextCursor to the end. */
async function allPages(call: Caller, name: string, args: Json, limit: number): Promise<Json[]> {
  const items: Json[] = []
  let cursor: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const out = okValue(name, await call(name, { ...args, limit, ...(cursor ? { cursor } : {}) }))
    items.push(...out.items)
    if (!out.nextCursor) return items
    cursor = out.nextCursor
  }
  throw new Error(`${name} did not finish paging`)
}

const sorted = (values: readonly string[]) => [...values].sort()

// --- Test ------------------------------------------------------------------------

const savedEnv: Record<string, string | undefined> = {}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.OPENDEPLOY_DATA_DIR = path.join(os.tmpdir(), 'od-mode-isolation-data')
})

afterAll(() => {
  resetOrgGatewayForTests()
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
})

describe('Property 53: every list tool returns only records of the current mode', () => {
  it(
    'lists, reads, and resources stay inside the current mode (R26.4)',
    async () => {
      await fc.assert(
        fc.asyncProperty(worldArb, async (world) => {
          const storage = new MemoryStorage()
          setStorageForTests(storage)
          await storage.agentSettings.set({ enabled: true })
          const expected: Record<OrgSourceMode, Expected> = {
            cli: await seedMode(storage, 'cli', world.cli),
            sample: await seedMode(storage, 'sample', world.sample),
          }

          for (const mode of MODES) {
            const other: OrgSourceMode = mode === 'cli' ? 'sample' : 'cli'
            setMode(mode)
            const gateway: OrgGateway =
              mode === 'sample'
                ? new SampleOrgGateway({ now: () => Date.now(), cancellations: createMemoryCancellationStore() })
                : ({ listOrgs: async () => [] } as unknown as OrgGateway)
            setOrgGatewayForTests(gateway)
            const services = buildServices(storage, gateway)
            const extra: DispatchExtra = {
              session: {
                id: `mode-${mode}`,
                transport: 'stdio',
                client: { name: 'mode-test', version: '1' },
                capabilities: undefined,
                limiter: createSessionLimiter({ now: Date.now }),
                elicit: noElicit,
              },
            }
            // No `mode` dep: dispatch reads getConfig().orgSource, as the handlers do.
            const deps: DispatchDeps = {
              storage: () => storage,
              services: () => services,
              serviceAvailable: () => true,
              settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
              outputCheck: 'throw',
              stderr: () => {},
            }
            const call: Caller = (name, args = {}) => dispatch(findTool(name)!, args, extra, deps)
            const mine = expected[mode]
            const theirs = expected[other]

            // list_environments: labels may repeat across modes, so compare the multiset.
            const envOut = okValue('list_environments', await call('list_environments'))
            expect(sorted(envOut.environments.map((e: Json) => e.label)), `${mode} list_environments`).toEqual(sorted(mine.envLabels))

            // list_projects: the root names the mode.
            const projectsOut = okValue('list_projects', await call('list_projects'))
            expect(sorted(projectsOut.projects.map((p: Json) => p.root)), `${mode} list_projects`).toEqual(sorted(mine.projects.map((p) => p.root)))

            // list_deployments and get_deployment.
            const deployments = await allPages(call, 'list_deployments', {}, world.limit)
            expect(sorted(deployments.map((d) => d.deploymentId)), `${mode} list_deployments`).toEqual(sorted(mine.deployments))
            for (const id of mine.deployments) okValue('get_deployment', await call('get_deployment', { deploymentId: id }))
            for (const id of theirs.deployments) expectNotFound('get_deployment', { deploymentId: id }, await call('get_deployment', { deploymentId: id }))

            // list_approval_requests and get_approval_request.
            const approvals = await allPages(call, 'list_approval_requests', {}, world.limit)
            expect(sorted(approvals.map((a) => a.id)), `${mode} list_approval_requests`).toEqual(sorted(mine.approvals))
            for (const id of mine.approvals) okValue('get_approval_request', await call('get_approval_request', { approvalId: id }))
            for (const id of theirs.approvals) expectNotFound('get_approval_request', { approvalId: id }, await call('get_approval_request', { approvalId: id }))

            // get_job.
            for (const id of mine.jobs) okValue('get_job', await call('get_job', { jobId: id }))
            for (const id of theirs.jobs) expectNotFound('get_job', { jobId: id }, await call('get_job', { jobId: id }))

            // list_pipelines: addresses carry the project id.
            const pipelinesOut = okValue('list_pipelines', await call('list_pipelines'))
            expect(sorted(pipelinesOut.pipelines.map((p: Json) => p.address)), `${mode} list_pipelines`).toEqual(
              sorted(mine.projects.filter((p) => p.pipeline).map((p) => addresses().pipeline(p.id))),
            )
            expect(sorted(pipelinesOut.projectsWithoutPipeline), `${mode} projectsWithoutPipeline`).toEqual(
              sorted(mine.projects.filter((p) => !p.pipeline).map((p) => p.label)),
            )
            // Stage Environment labels come from this mode's Environments only.
            for (const p of pipelinesOut.pipelines as Json[]) {
              for (const stage of p.stages as Json[]) expect(mine.envLabels).toContain(stage.environment)
            }

            // list_user_stories: titles name the mode and the project.
            for (const project of mine.projects) {
              const stories = await allPages(call, 'list_user_stories', { project: project.label }, world.limit)
              expect(sorted(stories.map((s) => s.title)), `${mode} list_user_stories ${project.label}`).toEqual(sorted(project.storyTitles))
            }

            // Labels only the other mode has are unknown here.
            const myProjectLabels = new Set(mine.projects.map((p) => p.label))
            for (const label of theirs.projects.map((p) => p.label).filter((l) => !myProjectLabels.has(l))) {
              for (const [name, args] of [
                ['list_user_stories', { project: label }],
                ['list_local_changes', { project: label }],
                ['list_branches', { project: label }],
                ['list_missing_stories', { project: label, stage: 'b0' }],
                ['get_pipeline', { project: label }],
              ] as const) {
                expectNotFound(name, args, await call(name, args))
              }
            }
            const myEnvLabels = new Set(mine.envLabels)
            for (const label of theirs.envLabels.filter((l) => !myEnvLabels.has(l))) {
              expectNotFound('list_changes', { environment: label }, await call('list_changes', { environment: label }))
              expectNotFound('list_deployments', { target: label }, await call('list_deployments', { target: label }))
            }

            // listResources: only this mode's pipelines, running jobs, and deployments.
            const resources = await listResources({ services: () => services })
            const expectedUris = [
              ...mine.projects.filter((p) => p.pipeline).map((p) => resourceUris.pipeline(p.id)),
              ...mine.jobs.map((id) => resourceUris.job(id)),
              ...mine.deployments.map((id) => resourceUris.deployment(id)),
            ]
            expect(sorted(resources.map((r) => r.uri)), `${mode} listResources`).toEqual(sorted(expectedUris))
          }
          expect(cli.runSfCalls).toEqual([])
          expect(cli.gatewaysBuilt).toBe(0)
        }),
        { numRuns: RUNS },
      )
    },
    600_000,
  )
})
