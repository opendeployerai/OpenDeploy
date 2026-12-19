/**
 * Smoke test (R17.1): the sample DataGateway module graph never loads
 * `child_process` (under either the `node:child_process` or the bare
 * `child_process` specifier), the CLI_Runner, or the CLI gateways, including
 * the OrgDetailService path its describes go through (org-metadata-cache R10.4).
 *
 * Follows `lib/orgs/sample-gateway.no-child-process.test.ts`: each tracked
 * module is registered with vi.doMock, whose factory only runs when the module
 * is actually imported, so a flag set inside the factory shows whether the
 * module was loaded. vi.resetModules() before each test gives an empty module
 * graph.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const noneLoaded = {
  nodeChildProcess: false,
  bareChildProcess: false,
  cliRunner: false,
  sfCliGateway: false,
  cliDataGateway: false,
}

const loaded = { ...noneLoaded }

function registerLoadTrackers() {
  vi.doMock('node:child_process', async (importOriginal) => {
    loaded.nodeChildProcess = true
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: vi.fn(), execFile: vi.fn(), exec: vi.fn(), fork: vi.fn() }
  })
  vi.doMock('child_process', async (importOriginal) => {
    loaded.bareChildProcess = true
    const actual = await importOriginal<typeof import('child_process')>()
    return { ...actual, spawn: vi.fn(), execFile: vi.fn(), exec: vi.fn(), fork: vi.fn() }
  })
  vi.doMock('../salesforce/cli-runner', async (importOriginal) => {
    loaded.cliRunner = true
    return importOriginal()
  })
  vi.doMock('../salesforce/cli-gateway', async (importOriginal) => {
    loaded.sfCliGateway = true
    return importOriginal()
  })
  vi.doMock('./cli-data-gateway', async (importOriginal) => {
    loaded.cliDataGateway = true
    return importOriginal()
  })
}

const SOURCE = 'sample-prod'
const SOURCE_USERNAME = 'sample-prod@opendeploy.sample'

let dir: string

beforeEach(async () => {
  vi.resetModules()
  Object.assign(loaded, noneLoaded)
  registerLoadTrackers()
  dir = await mkdtemp(path.join(tmpdir(), 'sample-data-no-cp-'))
})

afterEach(async () => {
  const { resetDataGatewayForTests } = await import('./index')
  resetDataGatewayForTests()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

/** Runs describe, count, and an export through the gateway so lazily loaded code paths are reached too. */
async function exercise(gateway: import('./gateway').DataGateway) {
  expect((await gateway.listObjects(SOURCE)).length).toBeGreaterThan(0)
  await gateway.describe(SOURCE, 'Account')
  await gateway.count(SOURCE, 'SELECT Id FROM Account')
  const { jobId } = await gateway.startExport({
    org: SOURCE,
    query: 'SELECT Id, Name FROM Account',
    outputFile: path.join(dir, 'Account.csv'),
  })
  let outcome = await gateway.waitExport({ org: SOURCE, jobId })
  while (!outcome.done) outcome = await gateway.waitExport({ org: SOURCE, jobId })
}

describe('sample data gateway does not load child_process (R17.1)', () => {
  it('importing lib/data-migration/sample-data-gateway directly loads no CLI modules', async () => {
    const { SampleDataGateway } = await import('./sample-data-gateway')
    await exercise(new SampleDataGateway())

    expect(loaded).toEqual(noneLoaded)
  })

  it('getDataGateway() in sample mode loads no CLI modules and stores the sample Org_Details (org-metadata-cache R10.4)', async () => {
    vi.stubEnv('OPENDEPLOY_ORG_SOURCE', 'sample')
    vi.stubEnv('OPENDEPLOY_DATA_DIR', dir)
    const { resetConfigForTests } = await import('../config')
    resetConfigForTests()
    const { MemoryStorage } = await import('../storage/memory')
    const { setStorageForTests, resetStorageForTests } = await import('../storage')
    const { setOrgDetailServiceForTests } = await import('../org-details/service')
    const { detailKeys } = await import('../org-details/kinds')
    const storage = new MemoryStorage()
    setStorageForTests(storage)
    setOrgDetailServiceForTests()
    try {
      const { getDataGateway } = await import('./index')
      const { SampleDataGateway } = await import('./sample-data-gateway')
      const gateway = await getDataGateway()
      expect(gateway).toBeInstanceOf(SampleDataGateway)
      await exercise(gateway)

      // Read through the process-wide OrgDetailService, under mode 'sample' only (R1.8).
      for (const { kind, scope, key } of [
        detailKeys.objectList(SOURCE_USERNAME),
        detailKeys.objectDescribe(SOURCE_USERNAME, 'Account'),
      ]) {
        expect(await storage.orgDetails.get('sample', kind, scope, key)).not.toBeNull()
        expect(await storage.orgDetails.get('cli', kind, scope, key)).toBeNull()
      }
    } finally {
      resetStorageForTests()
      setOrgDetailServiceForTests()
      vi.unstubAllEnvs()
      resetConfigForTests()
    }

    expect(loaded).toEqual(noneLoaded)
  })

  it('getDataGateway() in cli mode does load them (sanity check for the flags)', async () => {
    vi.stubEnv('OPENDEPLOY_ORG_SOURCE', 'cli')
    const { getDataGateway } = await import('./index')
    await getDataGateway()

    expect(loaded.cliDataGateway).toBe(true)
    expect(loaded.cliRunner).toBe(true)
    expect(loaded.nodeChildProcess || loaded.bareChildProcess).toBe(true)
  })
})
