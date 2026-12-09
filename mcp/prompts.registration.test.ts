// The four prompts (R21, R19.4) over MemoryStorage, called directly and through
// a real McpServer on the SDK's in-memory transport.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ComponentError, OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import {
  APPROVAL_PAUSE_SENTENCE,
  buildDeployPrompt,
  capProblems,
  deployChangesText,
  FIX_PROBLEMS_CAP_BYTES,
  fixFailedDeploymentText,
  getStartedText,
  PROMPT_NAMES,
  type PromptDeps,
  promoteStoryText,
  registerPrompts,
} from './prompts'
import { workflowGuideFor } from './guide-input'
import type { ServiceArea } from './tool'

const SFDX_URL = 'force://PlatformCLI::5Aep861secretRefreshToken@acme.my.salesforce.com'
const SETTINGS = 'http://127.0.0.1:3000/settings/agent'

let storage: MemoryStorage
let areas: Record<ServiceArea, boolean>
let envs: Record<string, string>
let deps: PromptDeps

async function addEnv(label: string, orgType: OrgType, level: AgentAccessLevel): Promise<string> {
  const env = await storage.environments.create({ username: `${label.toLowerCase()}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  envs[label] = env.id
  return env.id
}

async function addPipelineProject(label: string, level: AgentAccessLevel): Promise<string> {
  const project = await storage.projects.create({ mode: 'sample', label, root: `/work/${label}`, defaultPackageDir: 'force-app' })
  await storage.accessLevels.set('project', project.id, level)
  await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: envs.Dev, envBranch: 'dev' },
      { environmentId: envs.UAT, envBranch: 'uat' },
      { environmentId: envs.Prod, envBranch: 'main' },
    ],
  })
  return project.id
}

async function failedDeployment(target: string, errors: ComponentError[]): Promise<string> {
  const d = await storage.deployments.create({
    mode: 'sample', name: `To ${target}`, sourceEnvId: envs.Dev, targetEnvId: envs[target], sourceUsername: 'dev@x', targetUsername: 'x@x',
    sourceLabel: 'Dev', targetLabel: target, targetOrgType: 'sandbox', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  await storage.deployments.markRunning(d.id, new Date().toISOString())
  await storage.deployments.finish(d.id, {
    status: 'failed', finishedAt: new Date().toISOString(), steps: [], errors,
    testFailures: [{ className: 'InvoiceTest', methodName: 'testTotal', message: 'Assertion failed', stackTrace: 'Class.InvoiceTest.testTotal: line 9' }],
    failureMessage: null,
  })
  return d.id
}

async function invalidParams(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(McpError)
  expect((error as McpError).code).toBe(ErrorCode.InvalidParams)
  return (error as McpError).message
}

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  envs = {}
  areas = { projects: true, git: true, pipeline: true }
  await addEnv('Dev', 'sandbox', 'full-with-approval')
  await addEnv('UAT', 'sandbox', 'full-with-approval')
  await addEnv('Prod', 'production', 'full-with-approval')
  await addEnv('Hidden', 'production', 'off')
  deps = { storage: () => storage, mode: () => 'sample', available: (area) => areas[area], settingsAddress: () => SETTINGS }
})

describe('get_started (R21.5)', () => {
  it('is the Workflow_Guide, also while Agent_Access is off', async () => {
    const expected = await workflowGuideFor(storage, { mode: 'sample', available: (a) => areas[a], settingsAddress: SETTINGS })
    expect(await getStartedText(deps)).toBe(expected.guide)
    await storage.agentSettings.set({ enabled: false })
    expect(await getStartedText(deps)).toContain('Agent_Access is off')
  })
})

describe('deploy_changes_to_environment (R21.2, R21.6)', () => {
  it('lists the steps with the labels filled in and no approval pause for a sandbox', async () => {
    const text = await deployChangesText(deps, { target: 'UAT', source: 'Dev' })
    for (const tool of ['create_deployment', 'list_changes', 'select_changes', 'validate_deployment', 'deploy', 'wait_for_job']) expect(text).toContain(`\`${tool}\``)
    expect(text).toContain('target "UAT"')
    expect(text).toContain('source: { environment: "Dev" }')
    expect(text).not.toContain(APPROVAL_PAUSE_SENTENCE)
  })

  it('states the approval pause when the live target is a Production_Environment', async () => {
    expect(await deployChangesText(deps, { target: 'Prod' })).toContain(APPROVAL_PAUSE_SENTENCE)
  })

  it('accepts a Local_Project as source', async () => {
    await addPipelineProject('App', 'full-with-approval')
    const text = await deployChangesText(deps, { target: 'UAT', source: 'App' })
    expect(text).toContain('source: { project: "App" }')
    expect(text).toContain('`list_local_changes` with project "App"')
  })

  it('refuses an unknown or off label with InvalidParams listing only visible labels', async () => {
    for (const target of ['Nope', 'Hidden']) {
      const message = await invalidParams(deployChangesText(deps, { target }))
      expect(message).toContain('Valid Environment labels: "Dev", "UAT", "Prod".')
      expect(message.split('Valid')[1]).not.toContain('Hidden')
    }
    await invalidParams(deployChangesText(deps, { target: 'UAT', source: 'Hidden' }))
  })

  it('redacts its text', () => {
    const text = buildDeployPrompt({ target: { label: SFDX_URL, orgType: 'sandbox', level: 'full-with-approval' }, source: null })
    expect(text).not.toContain('5Aep861secretRefreshToken')
  })
})

describe('promote_story_to_stage (R21.3, R21.6)', () => {
  let storyId: string
  beforeEach(async () => {
    const projectId = await addPipelineProject('App', 'full-with-approval')
    const pipeline = await storage.pipelines.get(projectId)
    const first = [...pipeline!.stages].sort((a, b) => a.position - b.position)[0]
    storyId = (await storage.userStories.create({ projectId, title: 'Login page', startStageId: first.id })).id
  })

  it('checks the story, then promotes one stage at a time to the Production_Stage with the approval pause', async () => {
    const text = await promoteStoryText(deps, { storyId, stage: 'Prod' })
    expect(text).toContain('`get_user_story`')
    expect(text).toContain('`list_missing_stories`')
    const uat = text.indexOf('destination "UAT"')
    const prod = text.indexOf('destination "Prod"')
    expect(uat).toBeGreaterThan(0)
    expect(prod).toBeGreaterThan(uat)
    expect(text.match(/`wait_for_job`/g)?.length).toBe(2)
    expect(text).toContain(APPROVAL_PAUSE_SENTENCE)
  })

  it('has no approval pause for a non-production stage', async () => {
    const text = await promoteStoryText(deps, { storyId, stage: 'UAT', project: 'App' })
    expect(text).toContain('destination "UAT"')
    expect(text).not.toContain(APPROVAL_PAUSE_SENTENCE)
  })

  it('refuses an unknown stage, story, or project with InvalidParams listing valid values', async () => {
    expect(await invalidParams(promoteStoryText(deps, { storyId, stage: 'Staging' }))).toContain('"Dev", "UAT", "Prod"')
    expect(await invalidParams(promoteStoryText(deps, { storyId: 'US-9999', stage: 'UAT', project: 'App' }))).toContain(storyId)
    expect(await invalidParams(promoteStoryText(deps, { storyId, stage: 'UAT', project: 'Other' }))).toContain('"App"')
  })

  it('hides a stage whose Environment is at off', async () => {
    await storage.accessLevels.set('environment', envs.UAT, 'off')
    const message = await invalidParams(promoteStoryText(deps, { storyId, stage: 'UAT' }))
    expect(message).toContain('"Dev", "Prod"')
  })
})

describe('fix_failed_deployment (R21.4, R19.4)', () => {
  it('includes the redacted component errors and test failures and the fix steps', async () => {
    const id = await failedDeployment('UAT', [
      { component: 'Invoice', type: 'ApexClass', fileName: 'classes/Invoice.cls', line: 12, column: 5, problem: `Bad auth ${SFDX_URL}` },
    ])
    const text = await fixFailedDeploymentText(deps, { deploymentId: id })
    expect(text).toContain('ApexClass Invoice (classes/Invoice.cls:12:5): Bad auth')
    expect(text).toContain('InvoiceTest.testTotal: Assertion failed')
    expect(text).not.toContain('5Aep861secretRefreshToken')
    expect(text).toContain('`validate_deployment`')
    expect(text).not.toContain(APPROVAL_PAUSE_SENTENCE)
  })

  it('caps the problems at 24 KB and points to get_deployment', async () => {
    const big = Array.from({ length: 400 }, (_, i): ComponentError => ({
      component: `C${i}`, type: 'ApexClass', fileName: `classes/C${i}.cls`, line: 1, column: 1, problem: 'é'.repeat(100),
    }))
    const id = await failedDeployment('Prod', big)
    const text = await fixFailedDeploymentText(deps, { deploymentId: id })
    expect(text).toContain(`Call \`get_deployment\` with deploymentId "${id}"`)
    expect(text).toContain(APPROVAL_PAUSE_SENTENCE)
    const capped = capProblems(big.map((e) => `- ${e.problem}`))
    expect(capped.cut).toBe(true)
    expect(Buffer.byteLength(capped.text, 'utf8')).toBeLessThanOrEqual(FIX_PROBLEMS_CAP_BYTES)
  })

  it('refuses an unknown or hidden deployment with InvalidParams', async () => {
    const hidden = await failedDeployment('Hidden', [])
    const visible = await failedDeployment('UAT', [])
    const message = await invalidParams(fixFailedDeploymentText(deps, { deploymentId: hidden }))
    const valid = message.split('Valid')[1]
    expect(valid).toContain(visible)
    expect(valid).not.toContain(hidden)
  })
})

describe('registerPrompts over the in-memory transport (R21.1)', () => {
  let client: Client
  let server: McpServer

  beforeEach(async () => {
    server = new McpServer({ name: 'opendeploy-test', version: '0.0.0' })
    registerPrompts(server, deps)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '1.0.0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  })

  afterEach(async () => {
    await client.close()
    await server.close()
  })

  it('lists the four prompts, also while Agent_Access is off', async () => {
    await storage.agentSettings.set({ enabled: false })
    const { prompts } = await client.listPrompts()
    expect(prompts.map((p) => p.name).sort()).toEqual([...PROMPT_NAMES].sort())
    const started = await client.getPrompt({ name: 'get_started' })
    expect(started.messages[0]).toMatchObject({ role: 'user', content: { type: 'text' } })
    expect((started.messages[0].content as { text: string }).text).toContain('Agent_Access is off')
  })

  it('returns a user message and refuses unknown labels with InvalidParams', async () => {
    const result = await client.getPrompt({ name: 'deploy_changes_to_environment', arguments: { target: 'Prod', source: 'Dev' } })
    expect((result.messages[0].content as { text: string }).text).toContain(APPROVAL_PAUSE_SENTENCE)
    const error = await client.getPrompt({ name: 'deploy_changes_to_environment', arguments: { target: 'Hidden' } }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(McpError)
    expect((error as McpError).code).toBe(ErrorCode.InvalidParams)
  })

  it('completes target labels without the off Environment', async () => {
    const all = await client.complete({ ref: { type: 'ref/prompt', name: 'deploy_changes_to_environment' }, argument: { name: 'target', value: '' } })
    expect(all.completion.values).toEqual(['Dev', 'UAT', 'Prod'])
    const p = await client.complete({ ref: { type: 'ref/prompt', name: 'deploy_changes_to_environment' }, argument: { name: 'target', value: 'p' } })
    expect(p.completion.values).toEqual(['Prod'])
  })
})
