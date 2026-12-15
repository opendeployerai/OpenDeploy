// Sample mode end to end over the MCP protocol (task 15.2; R26.1, R26.3, R26.4, R26.5).
//
// A real McpServer from `createMcpServer`, the real domain services
// (`getMcpServices`), MemoryStorage seeded by `seedSampleGit` (or only
// `seedSampleEnvironments` when Git is missing), and an SDK Client over the
// in-memory transport. The CLI_Runner (`runSf`) and `CliOrgGateway` are
// replaced by versions that throw and count on use, so a single Salesforce_CLI
// call or CLI gateway construction fails the test.
//
// Every catalog tool is called with minimal valid input. A tool may answer
// with a typed tool error (a refused precondition is a normal answer), but
// never with `internal_error`, never by throwing, and never through `sf`.
// Every resource template is read and every prompt is fetched the same way.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { SAMPLE_PROJECT_LABEL, seedSampleEnvironments, seedSampleGit } from '@/lib/pipeline/sample'
import { resetOrgGatewayForTests } from '@/lib/salesforce'
import { SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { PROMPT_NAMES } from './prompts'
import { RESOURCE_TEMPLATES } from './resources'
import { createMcpServer, type McpServerHandle, SAMPLE_INSTRUCTIONS_PREFIX } from './server'
import { resetMcpServicesForTests } from './services'
import { createChangeDetector } from './subscriptions'
import { TOOL_CATALOG } from './tools/index'

const cli = vi.hoisted(() => ({ runSfCalls: [] as string[][], gatewaysBuilt: 0 }))

vi.mock('@/lib/salesforce/cli-runner', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/salesforce/cli-runner')>()
  return {
    ...original,
    runSf: (command: { args: string[] }) => {
      cli.runSfCalls.push(command.args)
      throw new Error(`sample mode must not run sf ${command.args.join(' ')}`)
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
        throw new Error('sample mode must not construct CliOrgGateway')
      }
    },
  }
})

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR'] as const
const TIMEOUT = 300_000
const savedEnv: Record<string, string | undefined> = {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type ToolAnswer = { ok: true; value: Json } | { ok: false; errorCode: string; message: string }

function gitInstalled(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

let base: string
let storage: MemoryStorage
let handle: McpServerHandle
let client: Client
let projectId: string | null = null
const answers = new Map<string, ToolAnswer>()

/** Calls a tool and records its answer; a protocol error or a throw fails the test. */
async function call(name: string, args: Json): Promise<ToolAnswer> {
  const result = await client.callTool({ name, arguments: args })
  const content = (result.structuredContent ?? {}) as Json
  const answer: ToolAnswer = result.isError
    ? { ok: false, errorCode: String(content.errorCode), message: String(content.message) }
    : { ok: true, value: content }
  answers.set(name, answer)
  return answer
}

const valueOf = (answer: ToolAnswer): Json => (answer.ok ? answer.value : {})

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-mcp-sample-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = path.join(base, 'data')
  resetConfigForTests()
  resetOrgGatewayForTests()
  resetMcpServicesForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  await storage.agentSettings.set({ enabled: true })

  if (gitInstalled()) {
    const seeded = await seedSampleGit()
    if (seeded.status !== 'seeded') throw new Error(`The sample project was not seeded: ${JSON.stringify(seeded)}`)
    projectId = seeded.projectId
  } else {
    // R16.5: without Git the org and Environment flows still work; the Git tools answer with typed errors.
    await seedSampleEnvironments()
  }
  for (const env of await storage.environments.list()) await storage.accessLevels.set('environment', env.id, 'full-with-approval')
  for (const project of await storage.projects.list({ mode: 'sample' })) await storage.accessLevels.set('project', project.id, 'full-with-approval')

  // A cli-mode job: sample mode must answer it as unknown (R26.4).
  await storage.agentJobs.create({
    id: 'job_cliModeOnly1',
    kind: 'retrieve',
    mode: 'cli',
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
    clientName: 'other',
    clientVersion: '1',
    sessionId: 'other-session',
    createdAt: new Date().toISOString(),
    finishedAt: null,
  })

  const noTimers = { setInterval: () => null, clearInterval: () => {} }
  handle = createMcpServer({
    transport: 'stdio',
    sessionId: 'sample-session',
    timers: noTimers,
    detector: createChangeDetector({ storage: () => storage, timers: noTimers }),
    stderr: () => {},
  })
  client = new Client({ name: 'sample-e2e', version: '1.0.0' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([handle.connect(serverSide), client.connect(clientSide)])
}, TIMEOUT)

afterAll(async () => {
  await client?.close().catch(() => undefined)
  await handle?.close().catch(() => undefined)
  // Let simulated jobs started by the tools settle before the folders go.
  await new Promise((resolve) => setTimeout(resolve, 200))
  resetMcpServicesForTests()
  resetOrgGatewayForTests()
  resetStorageForTests()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetConfigForTests()
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, TIMEOUT)

describe('sample mode over MCP (R26)', () => {
  it('states in the server instructions that sample data is in use (R26.5)', () => {
    expect(client.getInstructions()?.startsWith(SAMPLE_INSTRUCTIONS_PREFIX)).toBe(true)
  })

  it(
    'answers every catalog tool on sample data with zero sf calls (R26.1, R26.3)',
    async () => {
      const project = SAMPLE_PROJECT_LABEL

      // Environments and deployments.
      await call('list_environments', {})
      const changes = await call('list_changes', { environment: 'Dev' })
      const changeId: string = valueOf(changes).items?.[0]?.id ?? 'ApexClass:Missing'
      await call('get_tracking_status', { environment: 'Dev' })
      await call('list_deployments', {})
      const created = await call('create_deployment', { name: 'MCP sample', target: 'QA', source: { environment: 'Dev' } })
      const deploymentId: string = valueOf(created).deploymentId ?? 'D_missing'
      await call('get_deployment', { deploymentId })
      await call('select_changes', { deploymentId, changeIds: [changeId] })
      await call('compare_deployment', { deploymentId })
      await call('get_change_diff', { deploymentId })
      const validation = await call('validate_deployment', { deploymentId, testLevel: 'NoTestRun' })
      const jobId: string = valueOf(validation).jobId ?? 'job_missing'
      await call('get_job', { jobId })
      await call('wait_for_job', { jobId, timeoutSeconds: 1 })
      await call('deploy', { deploymentId, testLevel: 'NoTestRun' })
      await call('cancel_deployment', { deploymentId })
      await call('cancel_job', { jobId })

      // Local_Projects.
      await call('list_projects', {})
      await mkdir(path.join(base, 'work'), { recursive: true })
      const newProject = await call('create_project', { label: 'MCP New', parentDir: path.join(base, 'work') })
      expect(newProject, JSON.stringify(newProject)).toMatchObject({ ok: true, value: { label: 'MCP New', defaultPackageDir: 'force-app' } })
      await call('register_project', { label: 'MCP Registered', root: path.join(base, 'work', 'not-a-project') })
      await call('retrieve_to_project', { project, environment: 'Dev', changes: [changeId] })
      await call('list_local_changes', { project })
      await call('read_project_file', { project, path: 'sfdx-project.json' })

      // Git.
      await call('get_repository_status', { project })
      await call('list_branches', { project })
      await call('get_file_diff', { project, path: 'README.md' })
      await call('commit_files', { project, paths: ['README.md'], message: 'Nothing to commit' })
      await call('create_branch', { project, name: 'feature/mcp-sample' })
      await call('switch_branch', { project, branch: 'main' })
      await call('fetch_remote', { project })
      await call('pull_branch', { project })
      await call('push_branch', { project })

      // User_Stories and the pipeline.
      await call('list_user_stories', { project })
      await call('get_user_story', { project, storyId: 'US-0001' })
      await call('create_user_story', { project, title: 'MCP sample story' })
      await call('commit_to_user_story', { project, storyId: 'US-0001', changes: [changeId], environment: 'Dev', message: 'From MCP' })
      await call('list_pipelines', {})
      await call('get_pipeline', { project })
      await call('list_missing_stories', { project, stage: 'QA' })
      const promoted = await call('promote_user_stories', { project, stories: ['US-0001'], destination: 'QA' })
      await call('back_promote_user_stories', { project, stories: ['US-0001'], destination: 'Dev' })
      const promotionId: string = valueOf(promoted).promotionId ?? 'P0001'
      await call('retry_promotion', { project, promotionId })
      await call('get_promotion', { project, promotionId })

      // Approvals, settings, and the guide.
      const approvals = await call('list_approval_requests', {})
      const approvalId: string = valueOf(approvals).items?.[0]?.id ?? 'AP_missing'
      await call('get_approval_request', { approvalId })
      await call('cancel_approval_request', { approvalId })
      await call('get_settings', {})
      await call('get_agent_access', {})
      await call('get_workflow_guide', {})

      // Scratch orgs, with the sample Dev Hub (saved as Production) designated.
      await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
      await call('get_dev_hub', {})
      await call('list_scratch_orgs', {})
      const scratch = await call('create_scratch_org', { alias: 'mcp-sample-scratch', idempotencyKey: 'e2e-create-1' })
      expect(scratch, JSON.stringify(scratch)).toMatchObject({ ok: true })
      await call('get_org_operation', { operationId: valueOf(scratch).operation?.id ?? 'op_missing' })
      await call('push_to_scratch_org', { project, org: 'mcp-sample-scratch' })
      await call('start_apex_tests', { org: 'mcp-sample-scratch' })
      await call('delete_scratch_org', { org: 'mcp-sample-scratch' })

      // Data migration, with a saved plan from Dev to QA.
      const envs = await storage.environments.list()
      const envId = (label: string) => envs.find((e) => e.label === label)?.id ?? `missing-${label}`
      const plan = await storage.migrationPlans.create({
        mode: 'sample',
        name: 'MCP sample plan',
        sourceEnvId: envId('Dev'),
        targetEnvId: envId('QA'),
        objects: [
          {
            object: 'Account',
            fields: ['Name', 'Legacy_Id__c'],
            filter: { condition: null, limit: null },
            operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' },
            lookupRules: {},
            maskingRules: {},
          },
        ],
        options: { skipMigrated: true },
      })
      await call('list_migration_plans', {})
      await call('get_migration_plan', { planId: plan.id })
      await call('start_migration_dry_run', { planId: plan.id })
      const run = await call('start_migration_run', { planId: plan.id, idempotencyKey: 'e2e-run-1' })
      await call('get_migration_run', { runId: valueOf(run).run?.id ?? 'run_missing' })
      const comparison = await call('start_data_comparison', { planId: plan.id })
      await call('get_data_comparison', { comparisonId: valueOf(comparison).comparison?.id ?? 'comparison_missing' })

      expect([...answers.keys()].sort()).toEqual(TOOL_CATALOG.map((t) => t.name).sort())
      for (const [name, answer] of answers) {
        if (!answer.ok) expect(answer.errorCode, `${name}: ${answer.message}`).not.toBe('internal_error')
      }
      // The org reads answer with sample data.
      expect(answers.get('list_environments')).toMatchObject({ ok: true })
      expect(valueOf(answers.get('list_environments')!).environments.map((e: Json) => e.label)).toEqual(
        expect.arrayContaining(['Dev', 'QA', 'UAT', 'Production']),
      )
      expect(changes.ok).toBe(true)
      expect(created.ok).toBe(true)
      expect(cli.runSfCalls).toEqual([])
      expect(cli.gatewaysBuilt).toBe(0)
    },
    TIMEOUT,
  )

  it('answers a job of the other mode as not_found (R26.4)', async () => {
    expect(await call('get_job', { jobId: 'job_cliModeOnly1' })).toMatchObject({ ok: false, errorCode: 'not_found' })
  })

  it(
    'reads every resource template with zero sf calls (R26.1, R26.3)',
    async () => {
      const deployments = (await storage.deployments.list({ mode: 'sample' })).map((d) => d.id)
      const jobs = (await Promise.all(deployments.map((id) => storage.agentJobs.findByDeployment(id)))).flat().map((j) => j.id)
      const approval = (await storage.approvals.list())[0]?.id ?? 'AP_missing'
      const promotion = projectId ? (await storage.promotions.list(projectId))[0]?.id : undefined
      const pid = projectId ?? 'missing-project'
      const uris: Record<string, string> = {
        deployment: `opendeploy://deployments/${deployments[0] ?? 'D_missing'}`,
        job: `opendeploy://jobs/${jobs[0] ?? 'job_missing'}`,
        'job-log': `opendeploy://jobs/${jobs[0] ?? 'job_missing'}/log`,
        approval: `opendeploy://approvals/${approval}`,
        pipeline: `opendeploy://pipelines/${pid}`,
        promotion: `opendeploy://promotions/${encodeURIComponent(`${pid}:${promotion ?? 'P9999'}`)}`,
        'project-sfdx-project': `opendeploy://projects/${pid}/sfdx-project.json`,
      }
      expect(Object.keys(uris).sort()).toEqual(RESOURCE_TEMPLATES.map((t) => t.name).sort())

      const read: Record<string, 'read' | 'not_found'> = {}
      for (const [name, uri] of Object.entries(uris)) {
        try {
          const result = await client.readResource({ uri })
          expect(result.contents.length, name).toBeGreaterThan(0)
          read[name] = 'read'
        } catch (error) {
          // A missing record is a protocol error naming the URI, not a crash.
          expect(error, name).toBeInstanceOf(McpError)
          read[name] = 'not_found'
        }
      }
      expect(read.deployment).toBe('read')
      if (projectId) {
        expect(read.pipeline).toBe('read')
        expect(read['project-sfdx-project']).toBe('read')
      }
      expect(cli.runSfCalls).toEqual([])
      expect(cli.gatewaysBuilt).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'gets every prompt with zero sf calls (R26.1, R26.3)',
    async () => {
      const deploymentId = (await storage.deployments.list({ mode: 'sample' }))[0]?.id ?? 'D_missing'
      const args: Record<string, Record<string, string>> = {
        get_started: {},
        deploy_changes_to_environment: { target: 'QA', source: 'Dev' },
        promote_story_to_stage: { storyId: 'US-0001', stage: 'QA', project: SAMPLE_PROJECT_LABEL },
        fix_failed_deployment: { deploymentId },
      }
      expect(Object.keys(args).sort()).toEqual([...PROMPT_NAMES].sort())

      const got: Record<string, 'text' | 'refused'> = {}
      for (const name of PROMPT_NAMES) {
        try {
          const result = await client.getPrompt({ name, arguments: args[name] })
          expect(result.messages.length, name).toBeGreaterThan(0)
          got[name] = 'text'
        } catch (error) {
          // fix_failed_deployment refuses a deployment that has not failed, and
          // promote_story_to_stage a project without a pipeline (no Git), as McpErrors.
          expect(error, name).toBeInstanceOf(McpError)
          got[name] = 'refused'
        }
      }
      expect(got.get_started).toBe('text')
      expect(got.deploy_changes_to_environment).toBe('text')
      if (projectId) expect(got.promote_story_to_stage).toBe('text')
      expect(cli.runSfCalls).toEqual([])
      expect(cli.gatewaysBuilt).toBe(0)
    },
    TIMEOUT,
  )
})
