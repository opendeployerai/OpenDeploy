// Approval, settings, and guide tools through the dispatch pipeline (R15, R6.2),
// over a real ApprovalService on MemoryStorage.
import { beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { addresses } from '../addresses'
import { bindingHash } from '../approvals/binding'
import { createApprovalService, type ApprovalRequest } from '../approvals/service'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from '../pipeline'
import { NOT_REACHABLE, PAUSES_FOR_APPROVAL } from '../prompts'
import { createSessionLimiter } from '../rate-limit'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ClientIdentity, ElicitationPort, ServiceArea } from '../tool'
import { createApprovalTools } from './approvals'
import { TOOL_CATALOG } from './index'

const CLIENT: ClientIdentity = { name: 'claude-code', version: '1.2.3' }
const OTHER: ClientIdentity = { name: 'cursor', version: '0.9.0' }
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type ApprovalOut = { id: string; status: string; address: string; expiresAt: string; binding: { deploymentId: string; targetLabel: string }; nextAction: string | null }
type CancelOut = { approval: ApprovalOut; canceled: boolean; refusal: string | null; nextAction: string | null }

let storage: MemoryStorage
let deps: DispatchDeps
let envs: Record<string, string>
let areas: Record<ServiceArea, boolean>
let tools: Map<string, AnyToolDefinition>

function extra(client: ClientIdentity = CLIENT): DispatchExtra {
  return {
    session: { id: 'session-1', transport: 'stdio', client, capabilities: undefined, limiter: createSessionLimiter({ now: Date.now }), elicit: noElicit },
  }
}

const call = (name: string, args: unknown = {}, client?: ClientIdentity) => dispatch(tools.get(name)!, args, extra(client), deps)

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string }
}

async function addEnv(label: string, orgType: OrgType, level: AgentAccessLevel): Promise<string> {
  const env = await storage.environments.create({ username: `${label.toLowerCase()}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  envs[label] = env.id
  return env.id
}

/** A queued deployment from Dev to the target with a pending Approval_Request from `client`. */
async function pendingApproval(target: string, client: ClientIdentity | null = CLIENT, expiresInMs = 3_600_000): Promise<ApprovalRequest> {
  const d = await storage.deployments.create({
    mode: 'sample', name: `To ${target}`, sourceEnvId: envs.Dev, targetEnvId: envs[target], sourceUsername: 'dev@x', targetUsername: `${target.toLowerCase()}@x`,
    sourceLabel: 'Dev', targetLabel: target, targetOrgType: 'production', selectionHash: 'h',
  })
  await storage.deployments.queue(d.id)
  const binding = { deploymentId: d.id, selectionHash: 'a'.repeat(64), validationId: '0Af000000000001', targetEnvironmentId: envs[target], targetLabel: target, testLevel: 'RunLocalTests' as const }
  return storage.approvals.create({
    kind: 'deployment',
    binding,
    bindingHash: bindingHash(binding),
    clientIdentity: client,
    agentJobId: null,
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  })
}

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  envs = {}
  await addEnv('Dev', 'sandbox', 'full-with-approval')
  await addEnv('Prod', 'production', 'full-with-approval')
  await addEnv('Hidden', 'production', 'off')
  areas = { projects: true, git: true, pipeline: true }
  tools = new Map(createApprovalTools({ mode: () => 'sample', available: (area) => areas[area] }).map((t) => [t.name, t]))

  const approvals = createApprovalService({
    storage: () => storage,
    now: () => Date.now(),
    // The live binding equals the stored one: nothing changed since the request.
    capture: {
      captureBinding: async (deploymentId: string) => {
        const [request] = await storage.approvals.list({ deploymentId })
        return { ok: true, binding: request!.binding }
      },
    } as unknown as Parameters<typeof createApprovalService>[0]['capture'],
  })
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    services: () => ({ storage, approvals }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => addresses().agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
})

describe('catalog', () => {
  it('registers the six tools with the categories and annotations of the catalog table', () => {
    const byName = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]))
    const readLocal = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    for (const name of ['get_approval_request', 'list_approval_requests', 'get_settings']) {
      expect(byName.get(name), name).toMatchObject({ group: 'approval', category: 'read', annotations: readLocal })
    }
    expect(byName.get('cancel_approval_request')).toMatchObject({
      group: 'approval',
      category: 'write-local',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    })
    for (const name of ['get_agent_access', 'get_workflow_guide']) {
      expect(byName.get(name), name).toMatchObject({ group: 'meta', category: 'meta', annotations: readLocal })
    }
    for (const tool of tools.values()) expect(tool.description).toMatch(/Cannot start an Approval_Request/)
  })
})

describe('get_approval_request and list_approval_requests', () => {
  it('return status, binding summary, expiry, and address, and hide a request whose target is off', async () => {
    const visible = await pendingApproval('Prod')
    const hidden = await pendingApproval('Hidden')

    const got = value<{ approval: ApprovalOut }>(await call('get_approval_request', { approvalId: visible.id }))
    expect(got.approval).toMatchObject({
      id: visible.id,
      status: 'pending',
      expiresAt: visible.expiresAt,
      address: addresses().approval(visible.id),
      binding: { deploymentId: visible.binding.deploymentId, targetLabel: 'Prod' },
    })
    expect(got.approval.nextAction).toContain(addresses().approval(visible.id))

    expect(errorOf(await call('get_approval_request', { approvalId: hidden.id })).errorCode).toBe('not_found')
    const listed = value<{ items: ApprovalOut[] }>(await call('list_approval_requests'))
    expect(listed.items.map((i) => i.id)).toEqual([visible.id])
  })

  it('shows a pending request past its expiry as expired', async () => {
    const request = await pendingApproval('Prod', CLIENT, -1_000)
    const listed = value<{ items: ApprovalOut[] }>(await call('list_approval_requests', { status: 'expired' }))
    expect(listed.items).toMatchObject([{ id: request.id, status: 'expired' }])
  })
})

describe('cancel_approval_request', () => {
  it('cancels a pending request from the same client, with an approval audit entry on channel agent', async () => {
    const request = await pendingApproval('Prod')
    const out = value<CancelOut>(await call('cancel_approval_request', { approvalId: request.id }))
    expect(out).toMatchObject({ canceled: true, refusal: null, approval: { status: 'canceled' } })
    expect((await storage.approvals.get(request.id))?.status).toBe('canceled')
    const { items } = await storage.agentAudit.list({ limit: 5 })
    expect(items.find((e) => e.kind === 'approval')).toMatchObject({ approvalEvent: 'canceled', channel: 'agent', approvalId: request.id })
  })

  it('refuses a request made by another client and leaves it unchanged', async () => {
    const request = await pendingApproval('Prod', OTHER)
    const out = value<CancelOut>(await call('cancel_approval_request', { approvalId: request.id }))
    expect(out).toMatchObject({ canceled: false, refusal: 'other_client', approval: { status: 'pending' } })
    expect(await storage.approvals.get(request.id)).toEqual(request)
  })

  it('refuses a request that is no longer pending', async () => {
    const request = await pendingApproval('Prod')
    await storage.approvals.transition(request.id, ['pending'], 'rejected', { decidedAt: new Date().toISOString(), approverChannel: 'ui' })
    const before = await storage.approvals.get(request.id)
    const out = value<CancelOut>(await call('cancel_approval_request', { approvalId: request.id }))
    expect(out).toMatchObject({ canceled: false, refusal: 'not_pending', approval: { status: 'rejected' } })
    expect(await storage.approvals.get(request.id)).toEqual(before)
  })
})

describe('get_settings', () => {
  it('returns the Org_Data_Source, the Recent_Changes_Window, and Elicitation_Approval', async () => {
    await storage.settings.set('recentChangesWindowDays', 7)
    await storage.agentSettings.set({ elicitationApproval: true })
    expect(value(await call('get_settings'))).toEqual({ orgDataSource: 'sample', recentChangesWindowDays: 7, elicitationApproval: true })
  })
})

describe('meta tools while Agent_Access is off', () => {
  it('answer get_agent_access and get_workflow_guide, and refuse the other tools', async () => {
    await storage.agentSettings.set({ enabled: false })
    const access = value<{ enabled: boolean; environments: unknown[]; settingsAddress: string }>(await call('get_agent_access'))
    expect(access).toMatchObject({ enabled: false, environments: [], settingsAddress: addresses().agentAccessSettings() })
    const guide = value<{ guide: string; agentAccess: boolean }>(await call('get_workflow_guide'))
    expect(guide.agentAccess).toBe(false)
    expect(guide.guide).toContain('Agent_Access is off')
    expect(guide.guide).not.toContain('Prod')
    expect(errorOf(await call('get_settings')).errorCode).toBe('agent_access_off')
    expect(errorOf(await call('list_approval_requests')).errorCode).toBe('agent_access_off')
  })

  it('get_agent_access lists the levels of accessible Environments and Local_Projects when on', async () => {
    const project = await storage.projects.create({ mode: 'sample', label: 'App', root: '/work/app', defaultPackageDir: 'force-app' })
    await storage.accessLevels.set('project', project.id, 'read-only')
    const out = value<{ enabled: boolean; environments: { label: string; level: string }[]; projects: unknown[] }>(await call('get_agent_access'))
    expect(out.enabled).toBe(true)
    expect(out.environments.map((e) => `${e.label}:${e.level}`)).toEqual(['Dev:full-with-approval', 'Prod:full-with-approval'])
    expect(out.projects).toEqual([{ label: 'App', level: 'read-only' }])
  })
})

describe('get_workflow_guide', () => {
  async function addPipelineProject(level: AgentAccessLevel) {
    const project = await storage.projects.create({ mode: 'sample', label: 'App', root: '/work/app', defaultPackageDir: 'force-app' })
    await storage.accessLevels.set('project', project.id, level)
    await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: envs.Dev, envBranch: 'dev' },
        { environmentId: envs.Prod, envBranch: 'main' },
      ],
    })
  }

  it('includes the version control flow only when projects, git, and pipeline are all available', async () => {
    const full = value<{ guide: string; versionControlFlow: boolean }>(await call('get_workflow_guide'))
    expect(full.versionControlFlow).toBe(true)
    expect(full.guide).toContain('retrieve_to_project')
    expect(full.guide).toContain('create_deployment')

    areas.git = false
    const orgOnly = value<{ guide: string; versionControlFlow: boolean }>(await call('get_workflow_guide'))
    expect(orgOnly.versionControlFlow).toBe(false)
    expect(orgOnly.guide).not.toContain('retrieve_to_project')
    expect(orgOnly.guide).toContain('create_deployment')
  })

  it('says pauses for approval or not reachable for each Production_Environment and Production_Stage', async () => {
    await addPipelineProject('full-with-approval')
    let guide = value<{ guide: string }>(await call('get_workflow_guide')).guide
    expect(guide).toMatch(new RegExp(`- Prod \\(production\\): full-with-approval\\. Deploying here ${PAUSES_FOR_APPROVAL}`))
    expect(guide).toMatch(new RegExp(`- App, stage Prod: promoting here ${PAUSES_FOR_APPROVAL}`))
    expect(guide).not.toContain('Hidden')

    await storage.accessLevels.set('environment', envs.Prod, 'non-production')
    guide = value<{ guide: string }>(await call('get_workflow_guide')).guide
    expect(guide).toMatch(new RegExp(`- Prod \\(production\\): non-production\\. Deploying here ${NOT_REACHABLE}`))
    expect(guide).toMatch(new RegExp(`- App, stage Prod: promoting here ${NOT_REACHABLE}`))
    expect(guide).not.toContain(PAUSES_FOR_APPROVAL)
  })
})
