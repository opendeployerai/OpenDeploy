import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UnknownOrgError } from '../salesforce/args'
import { OrgGatewayError } from '../salesforce/gateway'
import { SampleOrgGateway, createMemoryCancellationStore } from '../salesforce/sample-gateway'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import { LOGIN_URLS } from './args'
import { SAMPLE_DEFAULT_QUOTA, SampleLifecycleGateway } from './sample-gateway'

const HUB = SAMPLE_DEV_HUB_USERNAME
const NOW = Date.parse('2026-03-10T12:00:00.000Z')

function gateway(options: ConstructorParameters<typeof SampleLifecycleGateway>[0] = {}) {
  return new SampleLifecycleGateway({ now: () => NOW, ...options })
}

async function sampleOrgList() {
  return new SampleOrgGateway({ cancellations: createMemoryCancellationStore() }).listOrgs()
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

async function createScratch(gw: SampleLifecycleGateway, alias = 'feature1') {
  const { jobId } = await gw.startScratchCreate({ devHub: HUB, alias, definitionFile: '/defs/scratch.json', durationDays: 7 })
  return jobId
}

beforeEach(() => resetSimulatedOrgsForTests())
afterEach(() => resetSimulatedOrgsForTests())

describe('SampleLifecycleGateway: Dev Hub and quota', () => {
  it('uses sample-prod as the Dev Hub, by username or alias', async () => {
    const gw = gateway()
    expect(gw.mode).toBe('sample')
    expect(await gw.readQuota(HUB)).toEqual(SAMPLE_DEFAULT_QUOTA)
    expect(await gw.readQuota('sample-prod')).toEqual(SAMPLE_DEFAULT_QUOTA)
  })

  it('refuses a non-Dev Hub org and an unknown org', async () => {
    const gw = gateway()
    const notHub = await errorOf(gw.readQuota('sample-qa'))
    expect(notHub).toBeInstanceOf(OrgGatewayError)
    expect((notHub as OrgGatewayError).error.name).toBe('NotADevHub')
    expect(await errorOf(gw.readQuota('nobody@example.com'))).toBeInstanceOf(UnknownOrgError)
  })

  it('lists a seeded teammate scratch org that expires within a day', async () => {
    const records = await gateway().listActiveScratchOrgs(HUB)
    expect(records).toHaveLength(1)
    expect(records[0].username).toBe('teammate-scratch@opendeploy-scratch.sample')
    expect(Date.parse(`${records[0].expirationDate}T23:59:59Z`) - NOW).toBeLessThan(2 * 24 * 60 * 60 * 1000)
  })

  it('lowers the active and daily remaining counts by one per creation', async () => {
    const gw = gateway()
    await createScratch(gw, 'a1')
    await createScratch(gw, 'a2')
    expect(await gw.readQuota(HUB)).toEqual({
      active: { max: 5, remaining: 2 },
      daily: { max: 10, remaining: 8 },
    })
  })

  it('refuses a creation when a limit is used up', async () => {
    const gw = gateway({ quota: { active: { max: 3, remaining: 3 }, daily: { max: 1, remaining: 1 } } })
    await createScratch(gw, 'a1')
    const error = await errorOf(createScratch(gw, 'a2'))
    expect((error as OrgGatewayError).error.name).toBe('quota_exhausted')
    expect((error as OrgGatewayError).message).toContain('daily')
    expect(await gw.readQuota(HUB)).toEqual({ active: { max: 3, remaining: 2 }, daily: { max: 1, remaining: 0 } })
  })

  it('checks creation inputs like the CLI command', async () => {
    const gw = gateway()
    await expect(
      gw.startScratchCreate({ devHub: HUB, alias: 'ok', definitionFile: '/d.json', durationDays: 31 }),
    ).rejects.toThrow()
    expect(await gw.readQuota(HUB)).toEqual(SAMPLE_DEFAULT_QUOTA)
  })
})

describe('SampleLifecycleGateway: scratch org creation and deletion', () => {
  it('reports New, Creating, then Active on the third read', async () => {
    const gw = gateway()
    const jobId = await createScratch(gw)
    expect(jobId).toMatch(/^[A-Za-z0-9]{18}$/)
    expect((await gw.readScratchInfo(HUB, jobId)).status).toBe('New')
    expect((await gw.readScratchInfo(HUB, jobId)).status).toBe('Creating')
    const active = await gw.readScratchInfo(HUB, jobId)
    expect(active.status).toBe('Active')
    expect(active.orgId).not.toBeNull()
    expect(active.expirationDate).toBe('2026-03-17')
    expect((await gw.listActiveScratchOrgs(HUB)).map((r) => r.username)).toContain(active.username)
  })

  it('adds the resumed scratch org to the sample org list', async () => {
    const gw = gateway()
    const jobId = await createScratch(gw, 'feature1')
    for (let i = 0; i < 3; i++) await gw.readScratchInfo(HUB, jobId)
    const ready = await gw.resumeScratch(jobId)

    const listed = (await sampleOrgList()).find((org) => org.username === ready.username)
    expect(listed).toMatchObject({ alias: 'feature1', isScratch: true, isSandbox: false, connectedStatus: 'Connected' })
    expect(listed?.expirationDate).toBe(ready.expirationDate)
  })

  it('deletes an authorized scratch org, removes it from the org list, and frees an active slot', async () => {
    const gw = gateway()
    const jobId = await createScratch(gw, 'feature1')
    const ready = await gw.resumeScratch(jobId)
    await gw.deleteScratch('feature1')

    expect((await sampleOrgList()).some((org) => org.username === ready.username)).toBe(false)
    expect((await gw.listActiveScratchOrgs(HUB)).some((r) => r.username === ready.username)).toBe(false)
    expect(await gw.readQuota(HUB)).toEqual({ active: { max: 5, remaining: 4 }, daily: { max: 10, remaining: 9 } })
    expect((await gw.readScratchInfo(HUB, jobId)).status).toBe('Deleted')
  })

  it('refuses to delete a built-in sample org as a scratch org', async () => {
    const error = await errorOf(gateway().deleteScratch('sample-dev'))
    expect((error as OrgGatewayError).error.name).toBe('NotScratchOrg')
  })

  it('deletes an ActiveScratchOrg record that is not authorized', async () => {
    const gw = gateway()
    const [record] = await gw.listActiveScratchOrgs(HUB)
    await gw.deleteActiveScratchOrgRecord(HUB, record.id)
    expect(await gw.listActiveScratchOrgs(HUB)).toEqual([])
    expect((await gw.readQuota(HUB)).active.remaining).toBe(5)
  })

  it('cleans up the local authorization of a scratch org whose record was deleted', async () => {
    const gw = gateway()
    const ready = await gw.resumeScratch(await createScratch(gw, 'feature1'))
    const record = (await gw.listActiveScratchOrgs(HUB)).find((r) => r.username === ready.username)!
    await gw.deleteActiveScratchOrgRecord(HUB, record.id)
    expect((await sampleOrgList()).find((org) => org.username === ready.username)?.isExpired).toBe(true)

    await gw.cleanExpired()
    expect((await sampleOrgList()).some((org) => org.username === ready.username)).toBe(false)
  })
})

describe('SampleLifecycleGateway: login and open', () => {
  it('adds a new org to the sample org list and returns only username, org id, and URL', async () => {
    const result = await gateway().login({ alias: 'MySandbox', instanceUrl: LOGIN_URLS.sandbox })
    expect(Object.keys(result).sort()).toEqual(['instanceUrl', 'orgId', 'username'])
    const listed = (await sampleOrgList()).find((org) => org.username === result.username)
    expect(listed).toMatchObject({ alias: 'MySandbox', isSandbox: true, isScratch: false })
  })

  it('reconnects a known sample org by alias without adding an org', async () => {
    const result = await gateway().login({ alias: 'sample-qa', instanceUrl: LOGIN_URLS.sandbox })
    expect(result.username).toBe('sample-qa@opendeploy.sample')
    expect(await sampleOrgList()).toHaveLength(5)
  })

  it('reports an aborted login as canceled', async () => {
    const controller = new AbortController()
    controller.abort()
    const error = await errorOf(
      gateway().login({ alias: 'x1', instanceUrl: LOGIN_URLS.production, signal: controller.signal }),
    )
    expect((error as OrgGatewayError).error.kind).toBe('canceled')
  })

  it('opens only known orgs', async () => {
    await expect(gateway().openOrg('sample-uat')).resolves.toBeUndefined()
    await expect(gateway().openOrg('nobody')).rejects.toBeInstanceOf(UnknownOrgError)
  })
})

describe('SampleLifecycleGateway: push, pull, and tests', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-sample-lifecycle-'))
    await mkdir(path.join(root, 'force-app/main/default/classes'), { recursive: true })
    await writeFile(path.join(root, 'force-app/main/default/classes/Foo.cls'), 'public class Foo {}')
    await writeFile(path.join(root, 'force-app/main/default/classes/Foo.cls-meta.xml'), '<ApexClass/>')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function scratchOrg(gw: SampleLifecycleGateway): Promise<string> {
    return (await gw.resumeScratch(await createScratch(gw, 'feature1'))).username
  }

  it('pushes the project components to a scratch org', async () => {
    const gw = gateway()
    const org = await scratchOrg(gw)
    expect(await gw.push({ org, projectRoot: root, ignoreConflicts: false })).toEqual({
      ok: true,
      deployed: [{ type: 'ApexClass', fullName: 'Foo', filePath: 'force-app/main/default/classes/Foo.cls-meta.xml', state: 'Created' }],
    })
    expect(await gw.pull({ org, projectRoot: root, ignoreConflicts: false })).toEqual({ ok: true, files: [] })
  })

  it('refuses push to an org that is not a scratch org', async () => {
    const error = await errorOf(gateway().push({ org: 'sample-qa', projectRoot: root, ignoreConflicts: false }))
    expect((error as OrgGatewayError).error.name).toBe('NotScratchOrg')
  })

  it('completes a Test_Run on the second progress read', async () => {
    const gw = gateway()
    const { testRunId } = await gw.startTests({ org: 'sample-qa', level: 'RunLocalTests' })
    expect((await gw.readTestProgress('sample-qa', testRunId)).status).toBe('Processing')
    expect(await gw.readTestProgress('sample-qa', testRunId)).toEqual({ status: 'Completed', completed: 4, enqueued: 4, failed: 0 })
    expect(await gw.readTestResult('sample-qa', testRunId)).toEqual({
      passed: 4,
      failed: 0,
      skipped: 0,
      coveragePercent: 82,
      failures: [],
    })
  })

  it('reports failures for test classes whose name contains "fail"', async () => {
    const gw = gateway()
    const org = await scratchOrg(gw)
    const { testRunId } = await gw.startTests({ org, classNames: ['AccountTest', 'FailingTest'] })
    const result = await gw.readTestResult(org, testRunId)
    expect(result).toMatchObject({ passed: 2, failed: 2 })
    expect(result.failures[0]).toMatchObject({ className: 'FailingTest', methodName: 'testMethod1' })
    expect(result.failures[0].stackTrace).toContain('FailingTest')
  })

  it('refuses tests in a production org', async () => {
    const error = await errorOf(gateway().startTests({ org: 'sample-prod', level: 'RunLocalTests' }))
    expect((error as OrgGatewayError).error.name).toBe('NotTestableOrg')
  })
})

describe('SampleLifecycleGateway: sandboxes', () => {
  it('lists the built-in sample sandboxes of the production org', async () => {
    const { infos, processes } = await gateway().listSandboxes('sample-prod')
    expect(infos.map((info) => info.name)).toEqual(['Dev', 'QA', 'UAT', 'Hotfix'])
    expect(processes.every((p) => p.status === 'Completed' && p.copyProgress === 100)).toBe(true)
  })

  it('refuses sandbox listing for a sandbox org', async () => {
    const error = await errorOf(gateway().listSandboxes('sample-qa'))
    expect((error as OrgGatewayError).error.name).toBe('NotProductionOrg')
  })

  it('creates a sandbox that completes on the third read and is authorized on resume', async () => {
    const gw = gateway()
    await gw.startSandboxCreate({
      productionOrg: HUB,
      name: 'Feature1',
      licenseType: 'DEVELOPER',
      description: null,
      alias: 'feature1-sbx',
      sourceSandboxName: null,
    })
    expect((await gw.readSandboxProcess(HUB, 'Feature1'))?.status).toBe('Processing')
    expect((await gw.readSandboxProcess(HUB, 'Feature1'))?.status).toBe('Processing')
    expect(await gw.readSandboxProcess(HUB, 'Feature1')).toMatchObject({ status: 'Completed', copyProgress: 100 })

    const { username } = await gw.resumeSandbox({ productionOrg: HUB, name: 'Feature1' })
    expect(username).toBe(`${HUB}.feature1`)
    expect((await sampleOrgList()).find((org) => org.username === username)).toMatchObject({
      alias: 'feature1-sbx',
      isSandbox: true,
    })

    await gw.deleteSandbox('feature1-sbx')
    expect((await sampleOrgList()).some((org) => org.username === username)).toBe(false)
    expect((await gw.listSandboxes(HUB)).infos.some((info) => info.name === 'Feature1')).toBe(false)
  })

  it('refuses a duplicate sandbox name ignoring case', async () => {
    const error = await errorOf(
      gateway().startSandboxCreate({
        productionOrg: HUB,
        name: 'qa',
        licenseType: 'DEVELOPER',
        description: null,
        alias: null,
        sourceSandboxName: null,
      }),
    )
    expect((error as OrgGatewayError).error.name).toBe('DUPLICATE_VALUE')
  })

  it('refreshes a sandbox with a new process that completes on the third read', async () => {
    const gw = gateway()
    await gw.startSandboxRefresh({ productionOrg: HUB, name: 'QA' })
    expect((await gw.readSandboxProcess(HUB, 'QA'))?.status).toBe('Processing')
    await expect(gw.startSandboxRefresh({ productionOrg: HUB, name: 'QA' })).rejects.toBeInstanceOf(OrgGatewayError)
    await gw.readSandboxProcess(HUB, 'QA')
    expect((await gw.readSandboxProcess(HUB, 'QA'))?.status).toBe('Completed')
    expect(await gw.resumeSandbox({ productionOrg: HUB, name: 'QA' })).toEqual({ username: 'sample-qa@opendeploy.sample' })
    expect((await gw.listSandboxes(HUB)).processes.filter((p) => p.name === 'QA')).toHaveLength(2)
  })

  it('keeps the built-in sample sandboxes from being deleted', async () => {
    const error = await errorOf(gateway().deleteSandbox('sample-dev'))
    expect((error as OrgGatewayError).error.name).toBe('SampleSandboxProtected')
    expect(await gateway().readSandboxProcess(HUB, 'Nope')).toBeNull()
  })
})
