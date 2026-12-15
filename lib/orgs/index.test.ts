import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

async function loadIndex(orgSource: 'cli' | 'sample') {
  vi.stubEnv('OPENDEPLOY_ORG_SOURCE', orgSource)
  return import('./index')
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(async () => {
  const { resetOrgLifecycleGatewayForTests } = await import('./index')
  resetOrgLifecycleGatewayForTests()
  vi.unstubAllEnvs()
})

describe('getOrgLifecycleGateway', () => {
  it('returns a CliLifecycleGateway in cli mode', async () => {
    const { getOrgLifecycleGateway } = await loadIndex('cli')
    const gateway = await getOrgLifecycleGateway()
    const { CliLifecycleGateway } = await import('./cli-gateway')
    expect(gateway).toBeInstanceOf(CliLifecycleGateway)
    expect(gateway.mode).toBe('cli')
  })

  it('returns a SampleLifecycleGateway in sample mode', async () => {
    const { getOrgLifecycleGateway } = await loadIndex('sample')
    const gateway = await getOrgLifecycleGateway()
    const { SampleLifecycleGateway } = await import('./sample-gateway')
    expect(gateway).toBeInstanceOf(SampleLifecycleGateway)
    expect(gateway.mode).toBe('sample')
  })

  it('returns the same instance on every call, including concurrent first calls', async () => {
    const { getOrgLifecycleGateway } = await loadIndex('sample')
    const [a, b] = await Promise.all([getOrgLifecycleGateway(), getOrgLifecycleGateway()])
    expect(a).toBe(b)
    expect(await getOrgLifecycleGateway()).toBe(a)
  })

  it('lets tests inject a gateway and reset back to the configured one', async () => {
    const { getOrgLifecycleGateway, setOrgLifecycleGatewayForTests, resetOrgLifecycleGatewayForTests } =
      await loadIndex('sample')
    const injected = { mode: 'sample' } as Awaited<ReturnType<typeof getOrgLifecycleGateway>>

    setOrgLifecycleGatewayForTests(injected)
    expect(await getOrgLifecycleGateway()).toBe(injected)

    resetOrgLifecycleGatewayForTests()
    const fresh = await getOrgLifecycleGateway()
    expect(fresh).not.toBe(injected)
    expect(fresh.mode).toBe('sample')
  })
})

describe('gateway types module', () => {
  it('re-exports LOGIN_URLS from args.ts', async () => {
    const gateway = await import('./gateway')
    const args = await import('./args')
    expect(gateway.LOGIN_URLS).toBe(args.LOGIN_URLS)
  })
})
