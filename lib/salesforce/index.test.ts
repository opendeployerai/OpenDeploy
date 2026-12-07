import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Record which modules get loaded. A mock factory only runs when the module is
// imported, so these flags show whether sample mode pulls in CLI code. The
// mocks are re-registered with vi.doMock before each test (after
// vi.resetModules) so every test starts from an empty module graph.
const loaded = { childProcess: false, cliRunner: false, cliGateway: false }

function registerLoadTrackers() {
  vi.doMock('node:child_process', async (importOriginal) => {
    loaded.childProcess = true
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: vi.fn(), execFile: vi.fn(), exec: vi.fn(), fork: vi.fn() }
  })
  vi.doMock('./cli-runner', async (importOriginal) => {
    loaded.cliRunner = true
    return importOriginal()
  })
  vi.doMock('./cli-gateway', async (importOriginal) => {
    loaded.cliGateway = true
    return importOriginal()
  })
}

async function loadIndex(orgSource: 'cli' | 'sample') {
  vi.stubEnv('OPENDEPLOY_ORG_SOURCE', orgSource)
  return import('./index')
}

beforeEach(() => {
  vi.resetModules()
  loaded.childProcess = false
  loaded.cliRunner = false
  loaded.cliGateway = false
  registerLoadTrackers()
})

afterEach(async () => {
  const { resetOrgGatewayForTests } = await import('./index')
  resetOrgGatewayForTests()
  vi.unstubAllEnvs()
})

describe('getOrgGateway', () => {
  it('returns a CliOrgGateway in cli mode', async () => {
    const { getOrgGateway } = await loadIndex('cli')
    const gateway = await getOrgGateway()
    const { CliOrgGateway } = await import('./cli-gateway')
    expect(gateway).toBeInstanceOf(CliOrgGateway)
    expect(gateway.mode).toBe('cli')
  })

  it('returns a SampleOrgGateway in sample mode', async () => {
    const { getOrgGateway } = await loadIndex('sample')
    const gateway = await getOrgGateway()
    const { SampleOrgGateway } = await import('./sample-gateway')
    expect(gateway).toBeInstanceOf(SampleOrgGateway)
    expect(gateway.mode).toBe('sample')
  })

  it('returns the same instance on every call, including concurrent first calls', async () => {
    const { getOrgGateway } = await loadIndex('sample')
    const [a, b] = await Promise.all([getOrgGateway(), getOrgGateway()])
    expect(a).toBe(b)
    expect(await getOrgGateway()).toBe(a)
  })

  it('keeps the singleton on globalThis across module reloads', async () => {
    const first = await (await loadIndex('sample')).getOrgGateway()
    vi.resetModules()
    const second = await (await loadIndex('sample')).getOrgGateway()
    expect(second).toBe(first)
  })

  it('lets tests inject a gateway and reset back to the configured one', async () => {
    const { getOrgGateway, setOrgGatewayForTests, resetOrgGatewayForTests } = await loadIndex('sample')
    const { SampleOrgGateway } = await import('./sample-gateway')
    const injected = new SampleOrgGateway({ now: () => 0 })

    setOrgGatewayForTests(injected)
    expect(await getOrgGateway()).toBe(injected)

    resetOrgGatewayForTests()
    const fresh = await getOrgGateway()
    expect(fresh).not.toBe(injected)
    expect(fresh).toBeInstanceOf(SampleOrgGateway)
  })
})

describe('sample mode does not load the Salesforce CLI (Req 5.2)', () => {
  it('never loads the CLI modules or child_process, and never spawns a process', async () => {
    const { getOrgGateway } = await loadIndex('sample')
    const gateway = await getOrgGateway()
    await gateway.listOrgs()
    await gateway.listChanges('sample-dev', { windowDays: 30, now: new Date('2026-12-06T12:00:00.000Z') })

    expect(loaded).toEqual({ childProcess: false, cliRunner: false, cliGateway: false })
  })

  it('does load the CLI modules in cli mode (sanity check for the flags above)', async () => {
    const { getOrgGateway } = await loadIndex('cli')
    await getOrgGateway()
    expect(loaded.cliGateway).toBe(true)
    expect(loaded.cliRunner).toBe(true)
    expect(loaded.childProcess).toBe(true)
  })
})
