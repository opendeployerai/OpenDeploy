import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listChanges, resolveSelection } from '@/lib/changes/finder'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { createJobMonitor } from '@/lib/deployments/job-monitor'
import { createDeploymentService, type DeploymentService } from '@/lib/deployments/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import type { TrackingStatus } from '@/lib/org-history/tracker'
import { setOrgGatewayForTests, type ChangeListing } from '@/lib/salesforce'
import type { HistoryTracker } from '@/lib/salesforce/compare'
import { createMemoryCancellationStore, SAMPLE_RUN_DURATION_MS, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { createBindingCapture } from '../approvals/binding'
import { createApprovalService } from '../approvals/service'
import { createAgentJobService } from '../jobs/service'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { inputJsonSchema, outputJsonSchema } from '../schema'
import type { McpServices } from '../services'
import { ANNOTATION_KEYS, type ElicitationPort } from '../tool'
import { clearComparisonsForTests, latestComparison } from './comparison-store'
import {
  cancelDeployment,
  compareDeployment,
  createDeployment,
  deploy,
  deploymentTools,
  getChangeDiff,
  getDeployment,
  listDeployments,
  selectChanges,
  validateDeployment,
} from './deployments'

const START = Date.parse('2026-12-07T12:00:00Z')
const DELETED_ID = 'ApexClass:RetiredService'
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

/** The sample gateway, with one deleted Change in every listing and a record of the jobs it starts. */
class TestGateway extends SampleOrgGateway {
  deployStarts = 0

  override async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    const listing = await super.listChanges(org, options)
    const deleted = { id: DELETED_ID, type: 'ApexClass', name: 'RetiredService', modifiedBy: 'Ada', lastModified: '2026-12-06T08:00:00.000Z', kind: 'deleted' as const, namespace: null, displayName: 'RetiredService', installed: false }
    return { ...listing, changes: [...listing.changes, deleted] }
  }

  override async startDeploy(input: Parameters<SampleOrgGateway['startDeploy']>[0]) {
    this.deployStarts += 1
    return super.startDeploy(input)
  }

  override async quickDeploy(input: Parameters<SampleOrgGateway['quickDeploy']>[0]) {
    this.deployStarts += 1
    return super.quickDeploy(input)
  }
}

type Err = { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }

let storage: MemoryStorage
let gateway: TestGateway
let clock: number
let dataDir: string
let service: DeploymentService
let extra: DispatchExtra
let deps: DispatchDeps
let envIds: Record<string, string>
let changeIds: string[]
let historyTracker: (() => Promise<HistoryTracker>) | undefined
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

const monitor = () => createJobMonitor({ storage: () => storage, gateway: async () => gateway, now: () => clock, dataDir: () => dataDir })

function value<T>(result: ToolCallResult): T {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as T
}

function errorOf(result: ToolCallResult): Err {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true)
  return result.structuredContent as Err
}

const call = (tool: Parameters<typeof dispatch>[0], args: unknown) => dispatch(tool, args, extra, deps)

async function addEnv(label: string, alias: string, orgType: OrgType, level: AgentAccessLevel): Promise<void> {
  const env = await storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType, instanceUrl: null, mode: 'sample' })
  await storage.accessLevels.set('environment', env.id, level)
  envIds[label] = env.id
}

/** A draft from Dev to `target` with the first two Dev Changes selected, made through the tools. */
async function draft(target: string, name = `Dev to ${target}`): Promise<string> {
  const created = value<{ deploymentId: string }>(await call(createDeployment, { name, target, source: { environment: 'Dev' } }))
  value(await call(selectChanges, { deploymentId: created.deploymentId, changeIds }))
  return created.deploymentId
}

/** Validates through the tool and lets the sample validation finish. */
async function validated(id: string): Promise<void> {
  value(await call(validateDeployment, { deploymentId: id }))
  clock += SAMPLE_RUN_DURATION_MS
  await monitor().tick()
  expect((await storage.deployments.get(id))?.validation.status).toBe('succeeded')
}

beforeEach(async () => {
  clock = START
  setOrgDetailServiceForTests()
  clearComparisonsForTests()
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-deployments-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()

  storage = new MemoryStorage({ now: () => new Date(clock) })
  setStorageForTests(storage)
  await storage.agentSettings.set({ enabled: true })
  gateway = new TestGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  setOrgGatewayForTests(gateway)

  envIds = {}
  await addEnv('Dev', 'sample-dev', 'sandbox', 'full-with-approval')
  await addEnv('QA', 'sample-qa', 'sandbox', 'full-with-approval')
  await addEnv('UAT', 'sample-uat', 'sandbox', 'off')
  await addEnv('Prod', 'sample-prod', 'production', 'full-with-approval')

  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now: () => clock })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now: () => new Date(clock),
    dataDir: () => dataDir,
  })
  const approvals = createApprovalService({
    storage: () => storage,
    now: () => clock,
    capture: createBindingCapture({
      getDeployment: (id) => storage.deployments.get(id),
      currentSelectionHash: (id) => service.currentSelectionHash(id),
      getPromotion: (projectId, promotionId) => storage.promotions.get(projectId, promotionId),
      readPromotionHead: async () => null,
    }),
    runner: {
      startDeployment: (id, options) => service.start(id, options),
      confirmPromotion: () => Promise.reject(new Error('not used')),
      failRun: () => Promise.reject(new Error('not used')),
    },
  })
  const jobs = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    cancelDeployment: (id) => service.cancel(id),
    cancelValidation: (id) => service.cancelValidation(id),
  })
  historyTracker = undefined
  const services = {
    storage,
    registry,
    // Read at call time, so a test can inject an Org_Tracker; absent compares live.
    get orgTracker() {
      return historyTracker
    },
    finder: { listChanges, resolveSelection },
    deployments: service,
    approvals,
    jobs,
    projects: null,
    stories: null,
    pipelines: null,
    promotions: null,
    clock: { now: () => new Date(clock) },
  } as unknown as McpServices

  const listing = await gateway.listChanges('sample-dev@opendeploy.sample', { windowDays: 30, now: new Date(clock) })
  changeIds = listing.changes.filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id)

  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
})

afterEach(async () => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('catalog', () => {
  it('declares each deployment tool with the category and annotations of the catalog table', () => {
    const expected: Record<string, [string, string]> = {
      list_deployments: ['read', 'TFTF'],
      get_deployment: ['read', 'TFTF'],
      create_deployment: ['write-local', 'FFFF'],
      select_changes: ['write-local', 'FFTT'],
      validate_deployment: ['org-nonprod-write', 'FFFT'],
      deploy: ['org-nonprod-write', 'FTFT'],
      cancel_deployment: ['org-nonprod-write', 'FFTT'],
      compare_deployment: ['write-local', 'FFFT'],
      get_change_diff: ['read', 'TFTF'],
    }
    expect(deploymentTools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort())
    for (const tool of deploymentTools) {
      const [category, hints] = expected[tool.name]
      expect(tool.category).toBe(category)
      expect(ANNOTATION_KEYS.map((key) => (tool.annotations[key] ? 'T' : 'F')).join('')).toBe(hints)
      expect(tool.needs).toEqual([])
      expect(tool.description).toMatch(/Approval_Request/)
      expect(() => inputJsonSchema(tool.input)).not.toThrow()
      expect(() => outputJsonSchema(tool.output)).not.toThrow()
    }
    expect(deploy.description).toMatch(/Can start an Approval_Request/)
    expect(cancelDeployment.categoryFor).toBeUndefined()
    expect(getDeployment.truncatable).toEqual(expect.arrayContaining(['errors[].problem', 'testFailures[].stackTrace']))
  })
})

describe('create_deployment and get_deployment', () => {
  it('creates a draft, records the agent as its origin, and reports it with its address', async () => {
    const created = value<{ deploymentId: string; status: string; source: string; target: string; address: string }>(
      await call(createDeployment, { name: 'Release', target: 'QA', source: { environment: 'Dev' } }),
    )
    expect(created).toMatchObject({ status: 'draft', source: 'Dev', target: 'QA' })
    expect(created.address).toBe(`http://127.0.0.1:3000/deployments/${created.deploymentId}`)

    const got = value<Record<string, unknown>>(await call(getDeployment, { deploymentId: created.deploymentId }))
    expect(got).toMatchObject({
      status: 'draft',
      displayStatus: 'draft',
      step: null,
      source: 'Dev',
      sourceKind: 'org',
      target: 'QA',
      startedBy: { kind: 'agent', client: 'test-client', version: '1.0.0' },
      approval: null,
      validation: { status: 'none', current: false },
      address: created.address,
    })
  })

  it('needs exactly one source', async () => {
    // The rule is checked during validation, before the unknown project label is looked up.
    const both = errorOf(await call(createDeployment, { name: 'X', target: 'QA', source: { environment: 'Dev', project: 'P' } }))
    expect(both.errorCode).toBe('invalid_input')
    expect(JSON.stringify(both)).toContain('source')
    const neither = errorOf(await call(createDeployment, { name: 'X', target: 'QA', source: {} }))
    expect(neither.errorCode).toBe('invalid_input')
    expect(JSON.stringify(neither)).toContain('source')
  })

  it('lists only deployments whose Environments are visible, newest first', async () => {
    const first = await draft('QA', 'First')
    clock += 1_000
    const second = await draft('Prod', 'Second')
    await service.create({ name: 'Hidden', sourceEnvId: envIds.Dev, targetEnvId: envIds.UAT })
    const out = value<{ items: { deploymentId: string; startedBy: unknown }[] }>(await call(listDeployments, {}))
    expect(out.items.map((d) => d.deploymentId)).toEqual([second, first])
    expect(out.items[0].startedBy).toEqual({ kind: 'agent', client: 'test-client', version: '1.0.0' })
  })
})

describe('select_changes', () => {
  it('replaces the selection', async () => {
    const id = await draft('QA')
    const out = value<{ changes: string[] }>(await call(selectChanges, { deploymentId: id, changeIds: [changeIds[1]] }))
    expect(out.changes).toEqual([changeIds[1]])
    expect((await storage.deployments.get(id))?.changes.map((c) => c.id)).toEqual([changeIds[1]])
  })

  it('refuses a deleted Change and keeps the selection', async () => {
    const id = await draft('QA')
    const error = errorOf(await call(selectChanges, { deploymentId: id, changeIds: [changeIds[0], DELETED_ID] }))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details?.ids).toEqual([DELETED_ID])
    expect((await storage.deployments.get(id))?.changes.map((c) => c.id)).toEqual(changeIds)
  })
})

describe('validate_deployment', () => {
  it('uses the requested level for a sandbox, NoTestRun by default, and RunLocalTests for production', async () => {
    const qa = await draft('QA')
    const byDefault = value<{ testLevel: string; jobId: string; kind: string }>(await call(validateDeployment, { deploymentId: qa }))
    expect(byDefault).toMatchObject({ testLevel: 'NoTestRun', kind: 'validation' })
    expect(byDefault.jobId).toMatch(/^job_/)
    expect((await storage.deployments.get(qa))?.validation.testLevel).toBe('NoTestRun')

    const qa2 = await draft('QA', 'Second')
    expect(value<{ testLevel: string }>(await call(validateDeployment, { deploymentId: qa2, testLevel: 'RunAllTestsInOrg' })).testLevel).toBe('RunAllTestsInOrg')

    const prod = await draft('Prod')
    expect(value<{ testLevel: string }>(await call(validateDeployment, { deploymentId: prod, testLevel: 'NoTestRun' })).testLevel).toBe('RunLocalTests')
    expect((await storage.deployments.get(prod))?.validation.testLevel).toBe('RunLocalTests')
  })

  it('needs full-with-approval to validate against production', async () => {
    const prod = await draft('Prod')
    await storage.accessLevels.set('environment', envIds.Prod, 'non-production')
    const error = errorOf(await call(validateDeployment, { deploymentId: prod }))
    expect(error.errorCode).toBe('permission_denied')
    expect(error.details).toMatchObject({ label: 'Prod', needs: 'full-with-approval' })
  })
})

describe('deploy', () => {
  it('queues and starts a non-production deployment and returns a job id', async () => {
    const id = await draft('QA')
    const out = value<{ jobId: string; kind: string; status: string; plan: string | null; approval: unknown }>(await call(deploy, { deploymentId: id }))
    expect(out).toMatchObject({ kind: 'deployment', status: 'running', plan: 'deploy', approval: null })
    expect(out.jobId).toMatch(/^job_/)
    expect((await storage.deployments.get(id))?.status).toBe('running')
    expect(gateway.deployStarts).toBe(1)
    expect(await storage.approvals.list()).toEqual([])
  })

  it('refuses production without a current validation and leaves the draft editable', async () => {
    const id = await draft('Prod')
    const error = errorOf(await call(deploy, { deploymentId: id }))
    expect(error.errorCode).toBe('validation_required')
    expect(error.nextAction).toContain('validate_deployment')
    expect((await storage.deployments.get(id))?.status).toBe('draft')
  })

  it('answers production with awaiting_approval, the request id, job id, and address, and starts nothing', async () => {
    const id = await draft('Prod')
    await validated(id)
    const out = value<{ jobId: string; status: string; address: string; approval: { id: string; status: string; targetLabel: string; address: string } }>(
      await call(deploy, { deploymentId: id }),
    )
    expect(out.status).toBe('awaiting_approval')
    expect(out.jobId).toMatch(/^job_/)
    expect(out.approval).toMatchObject({ status: 'pending', targetLabel: 'Prod' })
    expect(out.approval.address).toBe(`http://127.0.0.1:3000/approvals/${out.approval.id}`)
    expect(out.address).toBe(out.approval.address)
    expect((await storage.deployments.get(id))?.status).toBe('queued')
    expect(gateway.deployStarts).toBe(0)
    const stored = await storage.approvals.list()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ id: out.approval.id, agentJobId: out.jobId, clientIdentity: { name: 'test-client', version: '1.0.0' } })

    const got = value<{ displayStatus: string; approval: { id: string } }>(await call(getDeployment, { deploymentId: id }))
    expect(got.displayStatus).toBe('awaiting_approval')
    expect(got.approval.id).toBe(out.approval.id)

    // Continuing the pending action waits on the same request (R7.6, R7.14).
    const again = errorOf(await call(deploy, { deploymentId: id }))
    expect(again.errorCode).toBe('awaiting_approval')
    expect(again.details).toMatchObject({ approvalId: out.approval.id, approvalAddress: out.approval.address })
    expect(again.nextAction).toContain(out.approval.address)
    expect(await storage.approvals.list()).toHaveLength(1)
    expect(gateway.deployStarts).toBe(0)
  })

  it('is refused at the non-production level for a production target', async () => {
    const id = await draft('Prod')
    await validated(id)
    await storage.accessLevels.set('environment', envIds.Prod, 'non-production')
    expect(errorOf(await call(deploy, { deploymentId: id })).errorCode).toBe('permission_denied')
    expect(await storage.approvals.list()).toEqual([])
  })
})

describe('cancel_deployment', () => {
  it('cancels a running production deployment at the non-production level without an Approval_Request', async () => {
    const id = await draft('Prod')
    await validated(id)
    expect((await service.queue(id)).ok).toBe(true)
    const started = await service.start(id, { typedLabel: 'Prod' })
    expect(started.ok).toBe(true)
    await storage.accessLevels.set('environment', envIds.Prod, 'non-production')

    const out = value<{ requested: boolean; status: string }>(await call(cancelDeployment, { deploymentId: id }))
    expect(out).toMatchObject({ requested: true, status: 'running' })
    expect(await storage.approvals.list()).toEqual([])
    clock += 1_000
    await monitor().tick()
    expect((await storage.deployments.get(id))?.status).toBe('canceled')
  })

  it('refuses a deployment that is not running', async () => {
    const id = await draft('QA')
    expect(errorOf(await call(cancelDeployment, { deploymentId: id })).errorCode).toBe('invalid_input')
  })
})

describe('compare_deployment and get_change_diff', () => {
  type Diff = {
    changes: { changeId: string; status: string; files: { path: string }[] }[]
    diff: { changeId: string; file: string; lines: { kind: string; text: string }[]; nextCursor: string | null; total?: number } | null
    current: boolean
  }

  it('compares the selection as a job, then serves classifications and paged line differences', async () => {
    const id = await draft('QA')
    const started = value<{ jobId: string; kind: string; status: string; changes: { changeId: string; status: string }[] | null }>(
      await call(compareDeployment, { deploymentId: id }),
    )
    expect(started).toMatchObject({ kind: 'compare', status: 'succeeded' })
    expect(started.changes?.map((c) => c.changeId)).toEqual(changeIds)
    for (const change of started.changes ?? []) expect(['new', 'modified', 'unchanged', 'could-not-compare']).toContain(change.status)

    const all = value<Diff>(await call(getChangeDiff, { deploymentId: id }))
    expect(all.current).toBe(true)
    expect(all.diff).toBeNull()
    const compared = all.changes.find((c) => c.files.length > 0)
    expect(compared).toBeDefined()

    const file = compared!.files[0].path
    const whole = value<Diff>(await call(getChangeDiff, { deploymentId: id, changeId: compared!.changeId, file }))
    expect(whole.diff).toMatchObject({ changeId: compared!.changeId, file })
    const total = whole.diff!.total!
    expect(total).toBeGreaterThan(0)

    const lines: string[] = []
    let cursor: string | undefined
    for (let page = 0; page <= total; page += 1) {
      const out = value<Diff>(await call(getChangeDiff, { deploymentId: id, changeId: compared!.changeId, file, limit: 1, ...(cursor ? { cursor } : {}) }))
      lines.push(...out.diff!.lines.map((l) => `${l.kind}:${l.text}`))
      if (!out.diff!.nextCursor) break
      cursor = out.diff!.nextCursor
    }
    expect(lines).toEqual(whole.diff!.lines.map((l) => `${l.kind}:${l.text}`))
  })

  describe('with tracked history (R14.1)', () => {
    const SYNCED = '2026-12-07T11:30:00.000Z'
    const STORED = new Map([['classes/Stored.cls', 'stored body']])

    /** Tracks everything in every Environment; `failFresh` lists Environments whose check fails. */
    function useTracker(failFresh: string[] = []): string[] {
      const calls: string[] = []
      const tracker: HistoryTracker = {
        async getStatus(envId) {
          calls.push(`status:${envId}`)
          return { envId, enabled: true, selection: { all: true, types: [], components: [] } } as unknown as TrackingStatus
        },
        async ensureFresh(envId) {
          calls.push(`fresh:${envId}`)
          return failFresh.includes(envId) ? { ok: false, reason: 'audit check failed' } : { ok: true, syncedAt: SYNCED }
        },
        async readComponent(envId, changeId) {
          calls.push(`read:${envId}:${changeId}`)
          return new Map(STORED)
        },
      }
      historyTracker = async () => tracker
      return calls
    }

    function countRetrieves(): string[] {
      const orgs: string[] = []
      const inner = gateway.retrieve.bind(gateway)
      gateway.retrieve = async (org, ids, outputDir) => {
        orgs.push(org)
        return inner(org, ids, outputDir)
      }
      return orgs
    }

    it('reads both sides from tracked history and records each side as history', async () => {
      const calls = useTracker()
      const retrieved = countRetrieves()
      const id = await draft('QA')
      const started = value<{ changes: { changeId: string; status: string }[] | null }>(await call(compareDeployment, { deploymentId: id }))

      // Both sides hold the same stored files, so every Change is unchanged.
      expect(started.changes?.map((c) => c.status)).toEqual(changeIds.map(() => 'unchanged'))
      expect(retrieved).toEqual([])
      expect(calls).toEqual(expect.arrayContaining([`fresh:${envIds.Dev}`, `fresh:${envIds.QA}`, `read:${envIds.QA}:${changeIds[0]}`]))
      expect(latestComparison(id)?.comparisons.map((c) => c.origins)).toEqual(
        changeIds.map(() => ({ source: { kind: 'history', syncedAt: SYNCED }, target: { kind: 'history', syncedAt: SYNCED } })),
      )
    })

    it('retrieves the side whose freshness check failed, with the reason in its origin (R11.3)', async () => {
      useTracker([envIds.QA])
      const retrieved = countRetrieves()
      const id = await draft('QA')
      value(await call(compareDeployment, { deploymentId: id }))

      expect(retrieved).toEqual(['sample-qa@opendeploy.sample'])
      for (const c of latestComparison(id)?.comparisons ?? []) {
        expect(c.origins).toEqual({ source: { kind: 'history', syncedAt: SYNCED }, target: { kind: 'live', reason: expect.stringContaining('audit check failed') } })
      }
    })

    it('with live, retrieves both sides without asking the tracker (R11.5)', async () => {
      const calls = useTracker()
      const retrieved = countRetrieves()
      const id = await draft('QA')
      value(await call(compareDeployment, { deploymentId: id, live: true }))

      expect(calls).toEqual([])
      expect(retrieved.sort()).toEqual(['sample-dev@opendeploy.sample', 'sample-qa@opendeploy.sample'])
      for (const c of latestComparison(id)?.comparisons ?? []) {
        expect(c.origins).toEqual({ source: { kind: 'live' }, target: { kind: 'live' } })
      }
    })
  })

  it('asks for compare_deployment when no comparison exists', async () => {
    const id = await draft('QA')
    const error = errorOf(await call(getChangeDiff, { deploymentId: id }))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.message).toContain('compare_deployment')
  })
})
