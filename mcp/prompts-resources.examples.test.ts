// Example tests for the four prompts and the seven resource templates
// (R21.1, R21.5, R22.1, R22.3, R22.5), read over the wire: a real McpServer
// with `registerPrompts` and `registerResources`, and an SDK Client on the
// in-memory transport. The data is fixed (sample mode, a frozen clock, and
// counter ids), so the snapshots are the same on every run and every OS.
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { GetPromptResult, ReadResourceResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { setGitRootsResolver } from '@/lib/git/runner'
import { createPipelineService } from '@/lib/pipeline/pipelines'
import { createRunRecorder } from '@/lib/pipeline/runs'
import type { Pipeline } from '@/lib/pipeline/types'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ComponentError, Deployment, Environment, OrgType, TestFailure } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import { type ApprovalBinding, bindingHash, createBindingCapture } from './approvals/binding'
import { createApprovalService } from './approvals/service'
import { guideAccess } from './guide-input'
import { createAgentJobService, type NewAgentJob } from './jobs/service'
import { buildWorkflowGuide, type PromptDeps, registerPrompts } from './prompts'
import { jobLogText, LOG_NEXT_PREFIX, LOG_PAGE_BYTES, RESOURCE_NOT_FOUND, registerResources, type ResourceDeps, resourceUris } from './resources'
import type { McpServices } from './services'

const T0 = '2025-01-02T03:04:05.000Z'
const SETTINGS = 'http://127.0.0.1:3000/settings/agent'
const ALL_AREAS = { projects: true, git: true, pipeline: true } as const

type Label = 'Dev' | 'UAT' | 'Prod' | 'Hidden'

let storage: MemoryStorage
let root: string
let roots: string[]
let dataDir: string
let envs: Record<Label, Environment>
let project: LocalProject
let pipeline: Pipeline
let storyId: string
let promptDeps: PromptDeps
let resourceDeps: ResourceDeps
let server: McpServer
let client: Client

const saved = { source: process.env.OPENDEPLOY_ORG_SOURCE, port: process.env.PORT }

async function addEnv(label: Label, orgType: OrgType, level: AgentAccessLevel): Promise<Environment> {
  const env = await storage.environments.create({ username: `${label.toLowerCase()}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  return env
}

const ERRORS: ComponentError[] = [
  { component: 'Invoice', type: 'ApexClass', fileName: 'classes/Invoice.cls', line: 12, column: 5, problem: 'Variable does not exist: total' },
  { component: 'Invoice__c.Total__c', type: 'CustomField', fileName: '', line: null, column: null, problem: 'Formula is invalid' },
]
const FAILURES: TestFailure[] = [
  { className: 'InvoiceTest', methodName: 'testTotal', message: 'Assertion failed', stackTrace: 'Class.InvoiceTest.testTotal: line 9' },
]

/** A deployment from Dev that ran and failed with `errors`. */
async function failedDeployment(target: Environment, name: string, errors: ComponentError[] = ERRORS): Promise<Deployment> {
  const d = await storage.deployments.create({
    mode: 'sample', name, sourceEnvId: envs.Dev.id, targetEnvId: target.id, sourceUsername: 'dev@x', targetUsername: target.username,
    sourceLabel: 'Dev', targetLabel: target.label, targetOrgType: target.orgType, selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  await storage.deployments.markRunning(d.id, T0)
  await storage.deployments.finish(d.id, {
    status: 'failed', finishedAt: T0, steps: [{ label: 'Deploy', state: 'failed' }], errors, testFailures: FAILURES, failureMessage: 'Deployment failed',
  })
  return (await storage.deployments.get(d.id))!
}

function jobRow(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample', phase: 'done', ownerId: 'other', heartbeatAt: Date.parse(T0), cancelRequested: false,
    deploymentId: null, validationJobId: null, promotionId: null, projectId: null, pipelineRunId: null, approvalId: null,
    step: null, progress: null, storedStatus: 'failed', result: null, errorCode: null, errorMessage: null,
    clientName: 'c', clientVersion: '1', sessionId: 's', createdAt: T0, finishedAt: T0, ...patch,
  }
}

/** Replaces the temporary folders (raw and JSON-escaped) so the text does not depend on the machine. */
function normalize(text: string): string {
  let out = text
  for (const dir of [...roots, dataDir]) {
    out = out.split(JSON.stringify(dir).slice(1, -1)).join('<root>').split(dir).join('<root>')
  }
  return out
}

function promptText(result: GetPromptResult): string {
  return (result.messages[0].content as { text: string }).text
}

/** One read content, JSON parsed when its MIME type is JSON. */
function readView(result: ReadResourceResult) {
  expect(result.contents).toHaveLength(1)
  const content = result.contents[0] as { uri: string; mimeType: string; text: string }
  const text = normalize(content.text)
  expect(text).not.toContain(os.tmpdir())
  return content.mimeType === 'application/json'
    ? { uri: content.uri, mimeType: content.mimeType, json: JSON.parse(text) }
    : { uri: content.uri, mimeType: content.mimeType, text }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(T0))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.PORT = '3000'
  resetConfigForTests()

  let next = 0
  storage = new MemoryStorage({ now: () => new Date(T0), newId: () => `id-${String(++next).padStart(3, '0')}` })
  await storage.agentSettings.set({ enabled: true })

  root = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-examples-'))
  roots = [...new Set([root, await realpath(root)])]
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-examples-data-'))
  await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }, null, 2))
  setGitRootsResolver(async () => [root])

  envs = {
    Dev: await addEnv('Dev', 'sandbox', 'full-with-approval'),
    UAT: await addEnv('UAT', 'sandbox', 'full-with-approval'),
    Prod: await addEnv('Prod', 'production', 'full-with-approval'),
    Hidden: await addEnv('Hidden', 'production', 'off'),
  }
  project = await storage.projects.create({ mode: 'sample', label: 'App', root, defaultPackageDir: 'force-app' })
  await storage.accessLevels.set('project', project.id, 'full-with-approval')
  pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: envs.Dev.id, envBranch: 'dev' },
      { environmentId: envs.UAT.id, envBranch: 'uat' },
      { environmentId: envs.Prod.id, envBranch: 'main' },
    ],
  })
  storyId = (await storage.userStories.create({ projectId: project.id, title: 'Login page', startStageId: pipeline.stages[0].id })).id

  const approvals = createApprovalService({
    storage: () => storage,
    now: () => Date.now(),
    capture: createBindingCapture({
      getDeployment: (id) => storage.deployments.get(id),
      currentSelectionHash: async (id) => {
        const d = await storage.deployments.get(id)
        return d ? { ok: true, hash: d.selectionHash } : { ok: false, reason: 'not_found', message: 'gone' }
      },
      getPromotion: (projectId, id) => storage.promotions.get(projectId, id),
      readPromotionHead: async () => 'a'.repeat(40),
    }),
  })
  const services = {
    storage,
    deployments: {
      currentSelectionHash: async (id: string) => {
        const d = await storage.deployments.get(id)
        return d ? { ok: true, hash: d.selectionHash } : { ok: false, reason: 'not_found', message: 'gone' }
      },
    },
    projects: createProjectRegistry({ storage: () => storage, mode: () => 'sample', dataDir: () => dataDir }),
    pipelines: createPipelineService({ storage: () => storage, lock: () => createInProcessProjectLock(), listOrgs: async () => [] }),
    runs: createRunRecorder({ storage: () => storage }),
    approvals,
    jobs: createAgentJobService({ storage: () => storage, mode: () => 'sample', stderr: () => {}, ownerId: 'this-process' }),
    clock: { now: () => new Date() },
  } as unknown as McpServices

  promptDeps = { storage: () => storage, mode: () => 'sample', available: (area) => ALL_AREAS[area], settingsAddress: () => SETTINGS }
  resourceDeps = { services: () => services, mode: () => 'sample' }

  server = new McpServer({ name: 'opendeploy-examples', version: '0.0.0' })
  registerPrompts(server, promptDeps)
  registerResources(server, resourceDeps)
  client = new Client({ name: 'examples-client', version: '1.0.0' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
})

afterEach(async () => {
  await client.close()
  await server.close()
  vi.useRealTimers()
  for (const [key, value] of [['OPENDEPLOY_ORG_SOURCE', saved.source], ['PORT', saved.port]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(root, { recursive: true, force: true })
  await rm(dataDir, { recursive: true, force: true })
})

describe('prompts over the wire (R21.1, R21.5)', () => {
  it('get_started is buildWorkflowGuide for the live settings and levels', async () => {
    const result = await client.getPrompt({ name: 'get_started' })
    const expected = buildWorkflowGuide('sample', { enabled: true, elicitationApproval: false, settingsAddress: SETTINGS }, await guideAccess(storage, 'sample', true), ALL_AREAS)
    expect(promptText(result)).toBe(expected)
    expect(result).toMatchSnapshot()
  })

  it('get_started is buildWorkflowGuide while Agent_Access is off', async () => {
    await storage.agentSettings.set({ enabled: false })
    const result = await client.getPrompt({ name: 'get_started' })
    const expected = buildWorkflowGuide('sample', { enabled: false, elicitationApproval: false, settingsAddress: SETTINGS }, { environments: [], projects: [], productionStages: [] }, ALL_AREAS)
    expect(promptText(result)).toBe(expected)
    expect(result).toMatchSnapshot()
  })

  for (const [kind, target] of [['sandbox', 'UAT'], ['production', 'Prod']] as const) {
    describe(`a ${kind} target (${target})`, () => {
      it('deploy_changes_to_environment', async () => {
        expect(await client.getPrompt({ name: 'deploy_changes_to_environment', arguments: { target, source: 'Dev' } })).toMatchSnapshot()
      })

      it('deploy_changes_to_environment without a source', async () => {
        expect(await client.getPrompt({ name: 'deploy_changes_to_environment', arguments: { target } })).toMatchSnapshot()
      })

      it('promote_story_to_stage', async () => {
        expect(await client.getPrompt({ name: 'promote_story_to_stage', arguments: { storyId, stage: target, project: 'App' } })).toMatchSnapshot()
      })

      it('fix_failed_deployment', async () => {
        const d = await failedDeployment(envs[target], `Release to ${target}`)
        expect(await client.getPrompt({ name: 'fix_failed_deployment', arguments: { deploymentId: d.id } })).toMatchSnapshot()
      })
    })
  }
})

describe('resources over the wire (R22.1, R22.3, R22.5)', () => {
  it('reads every template on sample data', async () => {
    const d = await failedDeployment(envs.UAT, 'Release to UAT')
    await storage.agentJobs.create(jobRow({ id: 'job_aaaaaaaaaaaa', kind: 'deployment', deploymentId: d.id }))

    // A production deployment with a current, successful Check_Only_Validation, waiting for approval.
    const prodDeployment = await storage.deployments.create({
      mode: 'sample', name: 'Release to Prod', sourceEnvId: envs.Dev.id, targetEnvId: envs.Prod.id, sourceUsername: 'dev@x', targetUsername: envs.Prod.username,
      sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
    })
    await storage.deployments.startValidation(prodDeployment.id, { testLevel: 'RunLocalTests', selectionHash: 'h' })
    await storage.deployments.recordJob(prodDeployment.id, 'validation', '0Af000000000001')
    await storage.deployments.finishValidation(prodDeployment.id, { status: 'succeeded', finishedAt: T0, quickDeployEligible: true, errors: [], testFailures: [] })
    const binding: ApprovalBinding = {
      deploymentId: prodDeployment.id, selectionHash: 'h', validationId: '0Af000000000001', targetEnvironmentId: envs.Prod.id, targetLabel: 'Prod', testLevel: 'RunLocalTests',
    }
    const approval = await storage.approvals.create({
      kind: 'deployment',
      binding,
      bindingHash: bindingHash(binding),
      clientIdentity: { name: 'c', version: '1' },
      agentJobId: null,
      requestedAt: T0,
      expiresAt: new Date(Date.parse(T0) + 3_600_000).toISOString(),
    })

    const promotion = await storage.promotions.create({
      projectId: project.id, sourceStageId: pipeline.stages[0].id, destStageId: pipeline.stages[1].id, storyIds: [storyId], isBackPromotion: false, destEnvBranch: 'uat',
    })
    const run = await createRunRecorder({ storage: () => storage }).start(promotion)
    await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'info', message: `merged ${storyId} into uat`, at: T0 })

    const uris = {
      deployment: resourceUris.deployment(d.id),
      job: resourceUris.job('job_aaaaaaaaaaaa'),
      jobLog: resourceUris.jobLog('job_aaaaaaaaaaaa'),
      approval: resourceUris.approval(approval.id),
      pipeline: resourceUris.pipeline(project.id),
      promotion: resourceUris.promotion(project.id, promotion.id),
      projectFile: resourceUris.projectFile(project.id),
    }
    const { resourceTemplates } = await client.listResourceTemplates()
    expect(resourceTemplates).toHaveLength(Object.keys(uris).length)

    for (const [name, uri] of Object.entries(uris)) {
      expect(readView(await client.readResource({ uri }))).toMatchSnapshot(name)
    }
  })

  it('gives the same ResourceNotFound for a hidden target as for a missing id', async () => {
    const hidden = await failedDeployment(envs.Hidden, 'Release to Hidden')
    await storage.agentJobs.create(jobRow({ id: 'job_hhhhhhhhhhhh', kind: 'deployment', deploymentId: hidden.id }))
    const notFound = async (uri: string) => {
      const error = await client.readResource({ uri }).then(() => null, (e: unknown) => e as { code: number; message: string })
      expect(error, uri).toMatchObject({ code: RESOURCE_NOT_FOUND })
      return error!.message
    }
    const missing = await notFound(resourceUris.deployment('missing'))
    for (const uri of [resourceUris.deployment(hidden.id), resourceUris.job('job_hhhhhhhhhhhh'), resourceUris.jobLog('job_hhhhhhhhhhhh')]) {
      expect(await notFound(uri)).toBe(missing)
    }
    await storage.accessLevels.set('project', project.id, 'off')
    expect(await notFound(resourceUris.pipeline(project.id))).toBe(missing)
    expect(await notFound(resourceUris.projectFile(project.id))).toBe(missing)
  })

  it('pages jobs/{id}/log so that the pages join to the whole log', async () => {
    const errors = Array.from({ length: 300 }, (_, i): ComponentError => ({
      component: `Class${i}`, type: 'ApexClass', fileName: `classes/Class${i}.cls`, line: i, column: 1, problem: `Problem ${i} ${'é'.repeat(150)} ${'x'.repeat(200)}`,
    }))
    const d = await failedDeployment(envs.UAT, 'Big release', errors)
    await storage.agentJobs.create(jobRow({ id: 'job_bbbbbbbbbbbb', kind: 'deployment', deploymentId: d.id }))

    const pages: string[] = []
    let uri: string | null = resourceUris.jobLog('job_bbbbbbbbbbbb')
    while (uri) {
      const body = (await client.readResource({ uri })).contents[0] as { text: string; mimeType: string }
      expect(body.mimeType).toBe('text/plain')
      const lastBreak = body.text.lastIndexOf('\n')
      const last = body.text.slice(lastBreak + 1)
      const page = last.startsWith(LOG_NEXT_PREFIX) ? body.text.slice(0, lastBreak) : body.text
      expect(Buffer.byteLength(page, 'utf8')).toBeLessThanOrEqual(LOG_PAGE_BYTES)
      pages.push(page)
      uri = last.startsWith(LOG_NEXT_PREFIX) ? /\(read (\S+)\)$/.exec(last)![1] : null
    }

    expect(pages.length).toBeGreaterThan(1)
    expect(pages.join('')).toBe(await jobLogText('job_bbbbbbbbbbbb', resourceDeps))
  })
})
