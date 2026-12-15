import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  exec: vi.fn(),
  fork: vi.fn(),
}))

import * as childProcess from 'node:child_process'
import { STEP_DURATION_MS } from '../deployment-types'
import { UnknownOrgError } from './args'
import { OrgGatewayError } from './gateway'
import { SqliteStorage } from '../storage/sqlite'
import {
  SAMPLE_RUN_DURATION_MS,
  SampleOrgGateway,
  createMemoryCancellationStore,
  createStorageCancellationStore,
} from './sample-gateway'

const START = Date.parse('2026-12-06T12:00:00.000Z')
const LISTING = { windowDays: 30, now: new Date(START) }

let clock = START
let dir: string
let gateway: SampleOrgGateway

beforeEach(async () => {
  clock = START
  gateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  dir = await mkdtemp(path.join(tmpdir(), 'sample-gateway-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function startedDeploy(testLevel: 'NoTestRun' | 'RunLocalTests' = 'RunLocalTests') {
  const sourceDir = path.join(dir, 'source')
  await gateway.retrieve('sample-dev', ['ApexClass:OpportunityStageHandler', 'Flow:Opportunity_Stage_Update'], sourceDir)
  return gateway.startDeploy({ targetOrg: 'sample-qa', sourceDir, testLevel })
}

describe('orgs and changes', () => {
  it('exposes four sandboxes and one production org', async () => {
    const orgs = await gateway.listOrgs()
    expect(orgs.map((org) => [org.alias, org.isSandbox])).toEqual([
      ['sample-dev', true],
      ['sample-qa', true],
      ['sample-uat', true],
      ['sample-hotfix', true],
      ['sample-prod', false],
    ])
    expect(orgs.every((org) => org.connectedStatus === 'Connected' && !org.isScratch)).toBe(true)
    expect(orgs.filter((org) => org.isDevHub).map((org) => org.alias)).toEqual(['sample-prod'])
    expect(orgs.every((org) => !org.isExpired && org.expirationDate === null)).toBe(true)
  })

  it('lists sample-dev changes keyed by Type:FullName', async () => {
    const listing = await gateway.listChanges('sample-dev', LISTING)
    expect(listing.tracking).toBe(true)
    expect(listing.changes.map((change) => change.id)).toEqual([
      'Flow:Opportunity_Stage_Update',
      'ApexClass:OpportunityStageHandler',
      'LightningComponentBundle:stageTracker',
      'CustomField:Opportunity.Stage_Reason__c',
    ])
    expect(listing.changes.every((change) => change.id === `${change.type}:${change.name}`)).toBe(true)
  })

  it('lists namespaced sample-hotfix changes, installed and own (R15.2)', async () => {
    const listing = await gateway.listChanges('sample-hotfix', LISTING)
    expect(listing.changes.map(({ id, namespace, displayName, installed }) => ({ id, namespace, displayName, installed }))).toEqual([
      { id: 'ApexClass:myns__InvoiceService', namespace: 'myns', displayName: 'InvoiceService', installed: false },
      { id: 'CustomField:Account.myns__Tier__c', namespace: 'myns', displayName: 'Account.Tier__c', installed: false },
      { id: 'ApexClass:CHANNEL_ORDERS__OrderService', namespace: 'CHANNEL_ORDERS', displayName: 'OrderService', installed: true },
      {
        id: 'CustomField:Account.CHANNEL_ORDERS__Order_Count__c',
        namespace: 'CHANNEL_ORDERS',
        displayName: 'Account.Order_Count__c',
        installed: true,
      },
    ])
    // The org's own components are retrievable with their sample bodies.
    const out = path.join(dir, 'hotfix')
    const retrieved = await gateway.retrieve('sample-hotfix', ['ApexClass:myns__InvoiceService'], out)
    expect(retrieved.problems).toEqual([])
    const cls = retrieved.files.find((file) => file.fileName.endsWith('.cls'))!
    expect(await readFile(path.join(out, ...cls.fileName.split('/')), 'utf8')).toContain('class myns__InvoiceService')
  })

  it('accepts the username as well as the alias and rejects unknown orgs', async () => {
    const [dev] = await gateway.listOrgs()
    await expect(gateway.listChanges(dev.username, LISTING)).resolves.toMatchObject({ tracking: true })
    await expect(gateway.listChanges('someone-else', LISTING)).rejects.toBeInstanceOf(UnknownOrgError)
    expect((await gateway.listChanges('sample-prod', LISTING)).changes).toEqual([])
  })
})

describe('retrieve', () => {
  it('writes sample bodies and reports components missing from the org', async () => {
    const result = await gateway.retrieve(
      'sample-qa',
      ['ApexClass:OpportunityStageHandler', 'LightningComponentBundle:stageTracker'],
      dir,
    )

    expect(result.problems).toEqual([
      {
        changeId: 'LightningComponentBundle:stageTracker',
        problem: "Entity of type 'LightningComponentBundle' named 'stageTracker' cannot be found",
      },
    ])
    expect(result.files.map((file) => file.fileName)).toEqual([
      'main/default/classes/OpportunityStageHandler.cls',
      'main/default/classes/OpportunityStageHandler.cls-meta.xml',
    ])
    const body = await readFile(path.join(dir, 'main/default/classes/OpportunityStageHandler.cls'), 'utf8')
    expect(body).toContain('Last_Stage_Change__c')
  })

  it('rejects ids that are not Type:FullName', async () => {
    await expect(gateway.retrieve('sample-dev', ['--flag'], dir)).rejects.toBeInstanceOf(OrgGatewayError)
  })
})

describe('simulated jobs', () => {
  it('reproduces the four-step run from elapsed time', async () => {
    const { jobId } = await startedDeploy()
    const reportAt = async (ms: number) => {
      clock = START + ms
      return gateway.report({ targetOrg: 'sample-qa', jobId })
    }

    expect(await reportAt(0)).toMatchObject({ status: 'Pending', numberComponentsDeployed: 0, checkOnly: false })
    const deploying = await reportAt(STEP_DURATION_MS + 100)
    expect(deploying.status).toBe('InProgress')
    expect(deploying.numberComponentsDeployed).toBeLessThan(deploying.numberComponentsTotal)
    expect(await reportAt(2 * STEP_DURATION_MS + 100)).toMatchObject({
      status: 'InProgress',
      numberComponentsDeployed: 2,
      numberComponentsTotal: 2,
      numberTestsCompleted: 0,
      numberTestsTotal: 4,
    })
    expect(await reportAt(3 * STEP_DURATION_MS + 100)).toMatchObject({ status: 'InProgress', numberTestsCompleted: 4 })
    expect(await reportAt(SAMPLE_RUN_DURATION_MS)).toMatchObject({ status: 'Succeeded', numberComponentsDeployed: 2 })
  })

  it('reports Canceled after a cancel, with progress frozen', async () => {
    const { jobId } = await startedDeploy()
    clock = START + 2 * STEP_DURATION_MS + 100
    await gateway.cancel({ targetOrg: 'sample-qa', jobId })

    clock = START + 10 * SAMPLE_RUN_DURATION_MS
    expect(await gateway.report({ targetOrg: 'sample-qa', jobId })).toMatchObject({
      status: 'Canceled',
      numberComponentsDeployed: 2,
      numberTestsCompleted: 0,
    })
  })

  it('keeps reporting a job from its id alone, as after a restart', async () => {
    const { jobId } = await startedDeploy('NoTestRun')
    const restarted = new SampleOrgGateway({
      now: () => START + SAMPLE_RUN_DURATION_MS,
      cancellations: createMemoryCancellationStore(),
    })
    expect(await restarted.report({ targetOrg: 'sample-qa', jobId })).toMatchObject({
      status: 'Succeeded',
      numberTestsTotal: 0,
    })
  })

  it('marks validations check-only and quick-deploys a succeeded validation', async () => {
    const sourceDir = path.join(dir, 'source')
    await gateway.retrieve('sample-dev', ['ApexClass:OpportunityStageHandler'], sourceDir)
    const { jobId } = await gateway.startValidation({ targetOrg: 'sample-prod', sourceDir, testLevel: 'RunLocalTests' })
    expect((await gateway.report({ targetOrg: 'sample-prod', jobId })).checkOnly).toBe(true)

    await expect(gateway.quickDeploy({ targetOrg: 'sample-prod', validationJobId: jobId })).rejects.toBeInstanceOf(
      OrgGatewayError,
    )
    clock = START + SAMPLE_RUN_DURATION_MS
    const quick = await gateway.quickDeploy({ targetOrg: 'sample-prod', validationJobId: jobId })
    expect(await gateway.report({ targetOrg: 'sample-prod', jobId: quick.jobId })).toMatchObject({
      status: 'Pending',
      checkOnly: false,
      numberComponentsTotal: 1,
    })
  })

  it('reports a cancel made through another gateway on the same database (R4.12)', async () => {
    const dbPath = path.join(dir, 'opendeploy.db')
    // Two connections to one file, as the web server and the MCP server would hold.
    const first = new SqliteStorage({ path: dbPath })
    const second = new SqliteStorage({ path: dbPath })
    try {
      gateway = new SampleOrgGateway({ now: () => clock, cancellations: createStorageCancellationStore(() => first) })
      const other = new SampleOrgGateway({ now: () => clock, cancellations: createStorageCancellationStore(() => second) })
      const { jobId } = await startedDeploy()
      const canceledAt = START + 2 * STEP_DURATION_MS + 100
      clock = canceledAt
      await gateway.cancel({ targetOrg: 'sample-qa', jobId })

      clock = START + 10 * SAMPLE_RUN_DURATION_MS
      expect(await other.report({ targetOrg: 'sample-qa', jobId })).toMatchObject({
        status: 'Canceled',
        numberComponentsDeployed: 2,
      })
      // A later cancel from the second gateway keeps the first time.
      await other.cancel({ targetOrg: 'sample-qa', jobId })
      expect(await second.sampleJobs.getCanceledAt(jobId)).toBe(canceledAt)
    } finally {
      first.close()
      second.close()
    }
  })

  it('rejects job ids it did not create', async () => {
    await expect(gateway.report({ targetOrg: 'sample-qa', jobId: '0Af000000000001' })).rejects.toBeInstanceOf(
      OrgGatewayError,
    )
  })
})

describe('no Salesforce CLI process (Req 5.2)', () => {
  it('never spawns a child process across every operation', async () => {
    const { jobId } = await startedDeploy()
    await gateway.listOrgs()
    await gateway.listChanges('sample-dev', LISTING)
    await gateway.report({ targetOrg: 'sample-qa', jobId })
    await gateway.cancel({ targetOrg: 'sample-qa', jobId })

    expect(childProcess.spawn).not.toHaveBeenCalled()
    expect(childProcess.execFile).not.toHaveBeenCalled()
    expect(childProcess.exec).not.toHaveBeenCalled()
    expect(childProcess.fork).not.toHaveBeenCalled()
  })

  it('does not import child_process or the CLI runner at runtime', async () => {
    const source = await readFile(path.join(__dirname, 'sample-gateway.ts'), 'utf8')
    expect(source).not.toMatch(/(from|import|require)\s*\(?\s*['"](node:)?child_process['"]/)
    expect(source).not.toMatch(/(from|import)\s*\(?\s*['"]\.\/cli-(runner|gateway|locate)['"]/)
  })
})
