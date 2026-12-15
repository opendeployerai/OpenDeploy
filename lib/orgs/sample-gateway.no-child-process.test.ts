/**
 * Smoke test (Req 15.1): the sample Org_Lifecycle_Gateway module graph never
 * loads `node:child_process`, the CLI_Runner, or the CLI gateways.
 *
 * Follows `lib/salesforce/index.test.ts`: each tracked module is registered
 * with vi.doMock, whose factory only runs when the module is actually imported,
 * so a flag set inside the factory shows whether the module was loaded.
 * vi.resetModules() before each test gives an empty module graph.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loaded = { childProcess: false, cliRunner: false, sfCliGateway: false, lifecycleCliGateway: false }

function registerLoadTrackers() {
  vi.doMock('node:child_process', async (importOriginal) => {
    loaded.childProcess = true
    const actual = await importOriginal<typeof import('node:child_process')>()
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
  vi.doMock('./cli-gateway', async (importOriginal) => {
    loaded.lifecycleCliGateway = true
    return importOriginal()
  })
}

const noneLoaded = { childProcess: false, cliRunner: false, sfCliGateway: false, lifecycleCliGateway: false }

beforeEach(() => {
  vi.resetModules()
  Object.assign(loaded, noneLoaded)
  registerLoadTrackers()
})

afterEach(async () => {
  const { resetOrgLifecycleGatewayForTests } = await import('./index')
  resetOrgLifecycleGatewayForTests()
  vi.unstubAllEnvs()
})

describe('sample lifecycle gateway does not load child_process (Req 15.1)', () => {
  it('importing lib/orgs/sample-gateway directly loads no CLI modules', async () => {
    const { SampleLifecycleGateway } = await import('./sample-gateway')
    const { SAMPLE_DEV_HUB_USERNAME } = await import('../salesforce/sample-orgs')
    const gateway = new SampleLifecycleGateway()
    await gateway.readQuota(SAMPLE_DEV_HUB_USERNAME)
    await gateway.listSandboxes(SAMPLE_DEV_HUB_USERNAME)

    expect(loaded).toEqual(noneLoaded)
  })

  it('getOrgLifecycleGateway() in sample mode loads no CLI modules', async () => {
    vi.stubEnv('OPENDEPLOY_ORG_SOURCE', 'sample')
    const { getOrgLifecycleGateway } = await import('./index')
    const { SampleLifecycleGateway } = await import('./sample-gateway')
    const gateway = await getOrgLifecycleGateway()
    expect(gateway).toBeInstanceOf(SampleLifecycleGateway)

    const { SAMPLE_DEV_HUB_USERNAME } = await import('../salesforce/sample-orgs')
    await gateway.readQuota(SAMPLE_DEV_HUB_USERNAME)
    await gateway.listActiveScratchOrgs(SAMPLE_DEV_HUB_USERNAME)

    expect(loaded).toEqual(noneLoaded)
  })

  it('getOrgLifecycleGateway() in cli mode does load them (sanity check for the flags)', async () => {
    vi.stubEnv('OPENDEPLOY_ORG_SOURCE', 'cli')
    const { getOrgLifecycleGateway } = await import('./index')
    await getOrgLifecycleGateway()

    expect(loaded.lifecycleCliGateway).toBe(true)
    expect(loaded.cliRunner).toBe(true)
    expect(loaded.childProcess).toBe(true)
  })
})
