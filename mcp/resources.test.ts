// Resources (R22.1, R22.2, R22.3, R22.5, R6.7, R19.4) on MemoryStorage with
// the real tool handlers, the approval service, the job service, the run
// recorder, and the pipeline service. The last block registers the
// resources on a real McpServer and reads them through an SDK Client over
// the in-memory transport.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { setGitRootsResolver } from '@/lib/git/runner'
import { createPipelineService } from '@/lib/pipeline/pipelines'
import { createRunRecorder } from '@/lib/pipeline/runs'
import type { Pipeline } from '@/lib/pipeline/types'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ComponentError, Environment, OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import { createBindingCapture } from './approvals/binding'
import { createApprovalService } from './approvals/service'
import { createAgentJobService, type NewAgentJob } from './jobs/service'
import {
  LIST_MAX,
  LOG_NEXT_PREFIX,
  LOG_PAGE_BYTES,
  RESOURCE_NOT_FOUND,
  RESOURCE_TEMPLATES,
  listResources,
  parseResourceUri,
  readResource,
  registerResources,
  resourceUris,
  type ResourceDeps,
} from './resources'
import type { McpServices } from './services'

const SESSION_TOKEN = '00D000000000001!AQ4AQFakeSessionTokenValue1234567890abcdefghijklmnopqrstuvwxyz'

let storage: MemoryStorage
let deps: ResourceDeps
let root: string
let dataDir: string
let envs: Record<'Dev' | 'QA' | 'Prod', Environment>
let project: LocalProject
let pipeline: Pipeline

const iso = () => new Date().toISOString()

async function addEnv(label: 'Dev' | 'QA' | 'Prod', orgType: OrgType, level: AgentAccessLevel): Promise<Environment> {
  const env = await storage.environments.create({ username: `${label.toLowerCase()}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  return env
}

async function deployment(target: Environment = envs.QA, name = 'Release') {
  return storage.deployments.create({
    mode: 'sample', name, sourceEnvId: envs.Dev.id, targetEnvId: target.id, sourceUsername: 'dev@x', targetUsername: target.username,
    sourceLabel: 'Dev', targetLabel: target.label, targetOrgType: target.orgType, selectionHash: 'h',
  })
}

function jobRow(patch: Partial<NewAgentJob> & Pick<NewAgentJob, 'id' | 'kind'>): NewAgentJob {
  return {
    mode: 'sample', phase: 'tracking', ownerId: 'other', heartbeatAt: Date.now(), cancelRequested: false,
    deploymentId: null, validationJobId: null, promotionId: null, projectId: null, pipelineRunId: null, approvalId: null,
    step: null, progress: null, storedStatus: 'running', result: null, errorCode: null, errorMessage: null,
    clientName: 'c', clientVersion: '1', sessionId: 's', createdAt: iso(), finishedAt: null, ...patch,
  }
}

function text(result: Awaited<ReturnType<typeof readResource>>): string {
  const content = result.contents[0] as { text: string }
  return content.text
}

async function expectNotFound(uri: string) {
  await expect(readResource(uri, deps)).rejects.toMatchObject({ code: RESOURCE_NOT_FOUND })
}

/** A deployment that failed with many long component errors, and a deployment job for it. */
async function failedDeploymentJob(errorCount: number) {
  const d = await deployment()
  await storage.deployments.queue(d.id)
  await storage.deployments.markRunning(d.id, iso())
  const errors: ComponentError[] = Array.from({ length: errorCount }, (_, i) => ({
    component: `Class${i}`, type: 'ApexClass', fileName: `classes/Class${i}.cls`, line: i, column: 1,
    problem: `Problem ${i} ${'é'.repeat(200)} ${'x'.repeat(300)}`,
  }))
  await storage.deployments.finish(d.id, { status: 'failed', finishedAt: iso(), steps: [{ label: 'Deploy', state: 'failed' }], errors, testFailures: [], failureMessage: `Failed with ${SESSION_TOKEN}` })
  await storage.agentJobs.create(jobRow({ id: 'job_big', kind: 'deployment', deploymentId: d.id, storedStatus: 'failed', phase: 'done', finishedAt: iso() }))
  return d
}

const savedSource = process.env.OPENDEPLOY_ORG_SOURCE

beforeEach(async () => {
  // The deployment tool reads the Org_Data_Source from the configuration.
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  root = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-resources-'))
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-resources-data-'))
  await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app' }], note: SESSION_TOKEN }))
  setGitRootsResolver(async () => [root])

  envs = {
    Dev: await addEnv('Dev', 'sandbox', 'full-with-approval'),
    QA: await addEnv('QA', 'sandbox', 'read-only'),
    Prod: await addEnv('Prod', 'production', 'full-with-approval'),
  }
  project = await storage.projects.create({ mode: 'sample', label: 'App', root, defaultPackageDir: 'force-app' })
  await storage.accessLevels.set('project', project.id, 'full-with-approval')
  pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: envs.Dev.id, envBranch: 'dev' },
      { environmentId: envs.QA.id, envBranch: 'qa' },
      { environmentId: envs.Prod.id, envBranch: 'main' },
    ],
  })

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
  const jobs = createAgentJobService({ storage: () => storage, mode: () => 'sample', stderr: () => {} })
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
    jobs,
    clock: { now: () => new Date() },
  } as unknown as McpServices
  deps = { services: () => services, mode: () => 'sample' }
})

afterEach(async () => {
  if (savedSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = savedSource
  resetConfigForTests()
  await rm(root, { recursive: true, force: true })
  await rm(dataDir, { recursive: true, force: true })
})

describe('resource URIs', () => {
  it('percent-encodes <projectId>:<promotionId> and parses it back', () => {
    const uri = resourceUris.promotion('proj-1', 'P0001')
    expect(uri).toBe('opendeploy://promotions/proj-1%3AP0001')
    expect(parseResourceUri(uri)).toEqual({ kind: 'promotion', projectId: 'proj-1', promotionId: 'P0001' })
    expect(parseResourceUri('opendeploy://promotions/P0001')).toBeNull()
  })

  it('parses every template and the optional log cursor', () => {
    expect(parseResourceUri(resourceUris.deployment('d 1'))).toEqual({ kind: 'deployment', id: 'd 1' })
    expect(parseResourceUri(resourceUris.job('job_a'))).toEqual({ kind: 'job', id: 'job_a' })
    expect(parseResourceUri(resourceUris.jobLog('job_a'))).toEqual({ kind: 'job-log', id: 'job_a', cursor: null })
    expect(parseResourceUri(resourceUris.jobLog('job_a', 'abc.def'))).toEqual({ kind: 'job-log', id: 'job_a', cursor: 'abc.def' })
    expect(parseResourceUri(resourceUris.approval('AP1'))).toEqual({ kind: 'approval', id: 'AP1' })
    expect(parseResourceUri(resourceUris.pipeline('p1'))).toEqual({ kind: 'pipeline', projectId: 'p1' })
    expect(parseResourceUri(resourceUris.projectFile('p1'))).toEqual({ kind: 'project-file', projectId: 'p1' })
    expect(parseResourceUri('opendeploy://other/x')).toBeNull()
  })
})

describe('readResource', () => {
  it('reads a deployment as the get_deployment output, redacted', async () => {
    const d = await failedDeploymentJob(2)
    const out = JSON.parse(text(await readResource(resourceUris.deployment(d.id), deps)))
    expect(out).toMatchObject({ deploymentId: d.id, status: 'failed', target: 'QA', errorCount: 2 })
    expect(out.failureMessage).not.toContain(SESSION_TOKEN)
  })

  it('reads a job as its AgentJobView', async () => {
    const d = await deployment()
    await storage.agentJobs.create(jobRow({ id: 'job_a', kind: 'deployment', deploymentId: d.id }))
    const result = await readResource(resourceUris.job('job_a'), deps)
    expect(result.contents[0].mimeType).toBe('application/json')
    expect(JSON.parse(text(result))).toMatchObject({ id: 'job_a', kind: 'deployment', deploymentId: d.id })
  })

  it('reads an approval with its binding summary', async () => {
    const d = await deployment(envs.Prod)
    const approval = await storage.approvals.create({
      kind: 'deployment',
      binding: { deploymentId: d.id, selectionHash: 'h', validationId: '0Af1', targetEnvironmentId: envs.Prod.id, targetLabel: 'Prod', testLevel: 'RunLocalTests' },
      bindingHash: 'b'.repeat(64),
      clientIdentity: { name: 'c', version: '1' },
      agentJobId: null,
      requestedAt: iso(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const out = JSON.parse(text(await readResource(resourceUris.approval(approval.id), deps)))
    expect(out).toMatchObject({ id: approval.id, kind: 'deployment', binding: { deploymentId: d.id, targetLabel: 'Prod' } })
  })

  it('reads a pipeline with its stages and stories', async () => {
    await storage.userStories.create({ projectId: project.id, title: 'First', startStageId: pipeline.stages[0].id })
    const out = JSON.parse(text(await readResource(resourceUris.pipeline(project.id), deps)))
    expect(out.project).toBe('App')
    expect(out.stages.map((s: { envBranch: string }) => s.envBranch)).toEqual(['dev', 'qa', 'main'])
    expect(out.items).toHaveLength(1)
    expect(out.nextCursor).toBeUndefined()
  })

  it('reads a promotion through its encoded URI with the latest run and logs', async () => {
    const promotion = await storage.promotions.create({
      projectId: project.id, sourceStageId: pipeline.stages[0].id, destStageId: pipeline.stages[1].id, storyIds: [], isBackPromotion: false, destEnvBranch: 'qa',
    })
    const run = await createRunRecorder({ storage: () => storage }).start(promotion)
    await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'info', message: 'merged', at: iso() })
    const out = JSON.parse(text(await readResource(resourceUris.promotion(project.id, promotion.id), deps)))
    expect(out).toMatchObject({ promotionId: promotion.id, promotionRef: resourceUris.promotion(project.id, promotion.id), run: { id: run.id } })
    expect(out.run.logs.map((l: { message: string }) => l.message)).toContain('merged')
  })

  it('reads sfdx-project.json redacted', async () => {
    const body = text(await readResource(resourceUris.projectFile(project.id), deps))
    expect(body).toContain('packageDirectories')
    expect(body).not.toContain(SESSION_TOKEN)
  })

  it('serves a promotion job log from the Pipeline_Run log lines', async () => {
    const promotion = await storage.promotions.create({
      projectId: project.id, sourceStageId: pipeline.stages[0].id, destStageId: pipeline.stages[1].id, storyIds: [], isBackPromotion: false, destEnvBranch: 'qa',
    })
    const run = await createRunRecorder({ storage: () => storage }).start(promotion)
    await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'warn', message: 'merging US-0001', at: iso() })
    await storage.agentJobs.create(jobRow({ id: 'job_p', kind: 'promotion', projectId: project.id, promotionId: promotion.id, pipelineRunId: run.id }))
    const result = await readResource(resourceUris.jobLog('job_p'), deps)
    expect(result.contents[0].mimeType).toBe('text/plain')
    expect(text(result)).toContain('[warn] merge: merging US-0001')
  })

  it('pages a long job log in 48 KB pages that join to the whole log', async () => {
    await failedDeploymentJob(300)
    const pages: string[] = []
    let uri: string | null = resourceUris.jobLog('job_big')
    while (uri) {
      const body = text(await readResource(uri, deps))
      const lastBreak = body.lastIndexOf('\n')
      const last = body.slice(lastBreak + 1)
      if (last.startsWith(LOG_NEXT_PREFIX)) {
        pages.push(body.slice(0, lastBreak))
        uri = /\(read (\S+)\)$/.exec(last)![1]
      } else {
        pages.push(body)
        uri = null
      }
      expect(Buffer.byteLength(pages.at(-1)!, 'utf8')).toBeLessThanOrEqual(LOG_PAGE_BYTES)
    }
    expect(pages.length).toBeGreaterThan(2)
    const whole = pages.join('')
    expect(whole.split('\n').filter((l) => l.includes('[error] component:'))).toHaveLength(300)
    expect(whole).toContain('Problem 299')
    expect(whole).not.toContain(SESSION_TOKEN)
  })

  it('refuses a cursor that was altered or belongs to another job', async () => {
    await failedDeploymentJob(300)
    await expect(readResource(resourceUris.jobLog('job_big', 'nope'), deps)).rejects.toBeInstanceOf(McpError)
    await expect(readResource(resourceUris.jobLog('job_big', 'nope'), deps)).rejects.not.toMatchObject({ code: RESOURCE_NOT_FOUND })
  })

  it('gives ResourceNotFound for a missing id', async () => {
    await expectNotFound(resourceUris.deployment('missing'))
    await expectNotFound(resourceUris.job('job_missing'))
    await expectNotFound(resourceUris.jobLog('job_missing'))
    await expectNotFound(resourceUris.approval('AP-missing'))
    await expectNotFound(resourceUris.pipeline('missing'))
    await expectNotFound(resourceUris.promotion(project.id, 'P9999'))
    await expectNotFound(resourceUris.projectFile('missing'))
    await expectNotFound('opendeploy://unknown/x')
  })

  it('gives the same ResourceNotFound for a target at off', async () => {
    const d = await deployment()
    await storage.agentJobs.create(jobRow({ id: 'job_a', kind: 'deployment', deploymentId: d.id }))
    await storage.accessLevels.set('environment', envs.QA.id, 'off')
    await storage.accessLevels.set('project', project.id, 'off')
    await expectNotFound(resourceUris.deployment(d.id))
    await expectNotFound(resourceUris.job('job_a'))
    await expectNotFound(resourceUris.jobLog('job_a'))
    await expectNotFound(resourceUris.pipeline(project.id))
    await expectNotFound(resourceUris.projectFile(project.id))
  })

  it('gives ResourceNotFound for everything while Agent_Access is off', async () => {
    const d = await deployment()
    await storage.agentSettings.set({ enabled: false })
    await expectNotFound(resourceUris.deployment(d.id))
    await expectNotFound(resourceUris.pipeline(project.id))
    expect(await listResources(deps)).toEqual([])
  })
})

describe('listResources', () => {
  it('lists pipelines, active jobs, and at most 20 deployments, capped at 50', async () => {
    for (let i = 0; i < 25; i += 1) await deployment(envs.QA, `D${i}`)
    for (let i = 0; i < 40; i += 1) await storage.agentJobs.create(jobRow({ id: `job_${String(i).padStart(12, '0')}`, kind: 'retrieve' }))
    const listed = await listResources(deps)
    expect(listed.length).toBe(LIST_MAX)
    expect(listed[0].uri).toBe(resourceUris.pipeline(project.id))
    expect(listed.filter((r) => r.uri.startsWith('opendeploy://jobs/'))).toHaveLength(40)
    expect(listed.filter((r) => r.uri.startsWith('opendeploy://deployments/'))).toHaveLength(9)
  })

  it('leaves out hidden deployments and lists at most 20', async () => {
    for (let i = 0; i < 25; i += 1) await deployment(envs.QA, `D${i}`)
    const hidden = await deployment(envs.Prod, 'Hidden')
    await storage.accessLevels.set('environment', envs.Prod.id, 'off')
    const listed = await listResources(deps)
    const deployments = listed.filter((r) => r.uri.startsWith('opendeploy://deployments/'))
    expect(deployments).toHaveLength(20)
    expect(deployments.map((r) => r.uri)).not.toContain(resourceUris.deployment(hidden.id))
  })
})

describe('registerResources on an McpServer', () => {
  async function connect() {
    const server = new McpServer({ name: 'opendeploy-test', version: '0.0.0' })
    registerResources(server, deps)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    return { server, client }
  }

  it('lists the seven templates', async () => {
    const { server, client } = await connect()
    const { resourceTemplates } = await client.listResourceTemplates()
    expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(RESOURCE_TEMPLATES.map((t) => t.uriTemplate))
    expect(resourceTemplates.find((t) => t.name === 'job-log')?.mimeType).toBe('text/plain')
    await server.close()
  })

  it('reads through the SDK, including a log without a cursor, and answers hidden ids with -32002', async () => {
    const d = await failedDeploymentJob(300)
    const { server, client } = await connect()
    const read = await client.readResource({ uri: resourceUris.deployment(d.id) })
    expect(JSON.parse((read.contents[0] as { text: string }).text)).toMatchObject({ deploymentId: d.id })

    const first = (await client.readResource({ uri: resourceUris.jobLog('job_big') })).contents[0] as { text: string }
    const next = /\(read (\S+)\)$/.exec(first.text)![1]
    const second = (await client.readResource({ uri: next })).contents[0] as { text: string }
    expect(second.text.length).toBeGreaterThan(0)

    await storage.accessLevels.set('environment', envs.QA.id, 'off')
    await expect(client.readResource({ uri: resourceUris.deployment(d.id) })).rejects.toMatchObject({ code: RESOURCE_NOT_FOUND })
    await server.close()
  })

  it('serves resources/list from the shared listing', async () => {
    await deployment()
    const { server, client } = await connect()
    const { resources } = await client.listResources()
    expect(resources.map((r) => r.uri)).toContain(resourceUris.pipeline(project.id))
    expect(resources.filter((r) => r.uri.startsWith('opendeploy://deployments/'))).toHaveLength(1)
    await server.close()
  })
})
