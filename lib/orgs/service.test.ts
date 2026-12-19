import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import { OrgGatewayError } from '../salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import type { ScratchQuota } from './gateway'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const NOT_A_HUB = 'sample-dev@opendeploy.sample'

/** The sample gateway, counting quota reads and optionally failing them. */
class CountingGateway extends SampleLifecycleGateway {
  quotaReads = 0
  openedOrgs: string[] = []
  failQuota = false

  override async readQuota(devHub: string): Promise<ScratchQuota> {
    this.quotaReads++
    if (this.failQuota) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'LimitsError', message: 'Could not read the limits.' })
    }
    return super.readQuota(devHub)
  }

  override async openOrg(org: string): Promise<void> {
    await super.openOrg(org)
    this.openedOrgs.push(org)
  }
}

let clock: number
let storage: MemoryStorage
let gateway: CountingGateway
let service: OrgLifecycleService

beforeEach(() => {
  resetSimulatedOrgsForTests()
  clock = START
  storage = new MemoryStorage()
  gateway = new CountingGateway({ now: () => clock })
  const orgGateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => orgGateway,
    mode: () => 'sample',
    now: () => clock,
  })
  service = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: () => clock,
  })
})

afterEach(() => resetSimulatedOrgsForTests())

describe('OrgLifecycleService: Dev Hub designation', () => {
  it('reports no designation and reads nothing from the Dev Hub when none is set (R3.8)', async () => {
    const view = await service.getDevHub()
    expect(view).toEqual({
      mode: 'sample',
      designation: null,
      availability: null,
      reconnect: null,
      quota: null,
      scratchOrgs: null,
    })
    expect(gateway.quotaReads).toBe(0)
  })

  it('stores a Dev_Hub by username or alias and shows its quota and scratch orgs (R3.3, R4.1, R5.1)', async () => {
    const result = await service.designateDevHub('sample-prod')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.designation).toMatchObject({ username: SAMPLE_DEV_HUB_USERNAME, alias: 'sample-prod' })
    expect(result.value.availability).toEqual({ available: true })
    expect(result.value.reconnect).toBeNull()
    expect(result.value.quota?.ok).toBe(true)
    if (result.value.quota?.ok) {
      const { active, daily, gate } = result.value.quota.value
      expect(active.used).toBe(active.max - active.remaining)
      expect(daily.used).toBe(daily.max - daily.remaining)
      expect(gate.allowed).toBe(active.remaining > 0 && daily.remaining > 0)
    }
    expect(result.value.scratchOrgs?.ok).toBe(true)
    expect((await storage.devHubs.get('sample'))?.username).toBe(SAMPLE_DEV_HUB_USERNAME)
    // The designation is per mode (R15.3).
    expect(await storage.devHubs.get('cli')).toBeNull()
  })

  it('replaces an earlier designation (R3.3)', async () => {
    const other = { ...hubOrg('second-hub@example.com'), alias: 'hub2' }
    putSimulatedOrg(other)
    await service.designateDevHub(SAMPLE_DEV_HUB_USERNAME)
    const result = await service.designateDevHub('hub2')
    expect(result.ok).toBe(true)
    expect((await storage.devHubs.get('sample'))?.username).toBe('second-hub@example.com')
  })

  it('rejects an org that is not a Dev_Hub and keeps the designation (R3.4)', async () => {
    await service.designateDevHub(SAMPLE_DEV_HUB_USERNAME)
    const result = await service.designateDevHub(NOT_A_HUB)
    expect(result).toEqual({
      ok: false,
      error: { code: 'not_dev_hub', message: 'Dev Hub is not enabled in sample-dev. Enable it in Setup → Dev Hub.' },
    })
    expect((await storage.devHubs.get('sample'))?.username).toBe(SAMPLE_DEV_HUB_USERNAME)
  })

  it('rejects an org that is not authorized', async () => {
    const result = await service.designateDevHub('nobody@example.com')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('unknown_org')
    expect(await storage.devHubs.get('sample')).toBeNull()
  })

  it('clears the designation and keeps Managed_Scratch_Org records (R3.6)', async () => {
    await service.designateDevHub(SAMPLE_DEV_HUB_USERNAME)
    await storage.managedScratchOrgs.create({
      mode: 'sample',
      username: 'scratch@example.com',
      orgId: '00D000000000001AAA',
      alias: 'feature',
      devHubUsername: SAMPLE_DEV_HUB_USERNAME,
      expirationDate: '2026-05-11',
      operationId: null,
    })
    await service.clearDevHub()
    expect(await storage.devHubs.get('sample')).toBeNull()
    expect((await service.getDevHub()).designation).toBeNull()
    expect(await storage.managedScratchOrgs.list('sample')).toHaveLength(1)
  })
})

describe('OrgLifecycleService: Dev Hub availability (R3.7)', () => {
  it('marks a designated Dev Hub missing from sf org list unavailable, with a reconnect plan', async () => {
    await storage.devHubs.set('sample', 'gone-hub@example.com')
    const view = await service.getDevHub()
    expect(view.designation?.username).toBe('gone-hub@example.com')
    expect(view.availability).toMatchObject({ available: false, reason: 'not_authorized' })
    expect(view.reconnect).toEqual({
      alias: 'gone-hub@example.com',
      loginType: 'production',
      instanceUrl: 'https://login.salesforce.com',
    })
    expect(view.quota).toBeNull()
    expect(view.scratchOrgs).toBeNull()
    expect(gateway.quotaReads).toBe(0)
  })

  it('marks a disconnected Dev Hub unavailable and reconnects through its My Domain', async () => {
    putSimulatedOrg({
      ...hubOrg('expired-hub@example.com'),
      alias: 'old-hub',
      connectedStatus: 'Expired',
      instanceUrl: 'https://acme.my.salesforce.com',
    })
    await storage.devHubs.set('sample', 'expired-hub@example.com')
    const view = await service.getDevHub()
    expect(view.availability).toMatchObject({ available: false, reason: 'disconnected' })
    expect(view.reconnect).toEqual({ alias: 'old-hub', loginType: 'custom', instanceUrl: 'https://acme.my.salesforce.com' })

    const quota = await service.readQuota()
    expect(quota.ok).toBe(false)
    if (!quota.ok) {
      expect(quota.error.code).toBe('devhub_unavailable')
      expect(quota.error.reconnect?.alias).toBe('old-hub')
    }
  })
})

describe('OrgLifecycleService: quota', () => {
  it('fails with devhub_missing when no Dev Hub is designated', async () => {
    const result = await service.readQuota()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('devhub_missing')
  })

  it('stores the quota as a dev_hub_quota detail and reads again on refresh (R4.3, R4.4; org-metadata-cache R2.1, R3.6)', async () => {
    await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
    const first = await service.readQuota()
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.value.readAt).toBe(new Date(START).toISOString())
    expect((await service.readQuota()).ok).toBe(true)
    await service.getDevHub()
    expect(gateway.quotaReads).toBe(1)
    expect(await storage.orgDetails.get('sample', 'dev_hub_quota', SAMPLE_DEV_HUB_USERNAME, '')).not.toBeNull()

    clock += 60_000
    const refreshed = await service.readQuota({ refresh: true })
    expect(gateway.quotaReads).toBe(2)
    if (refreshed.ok) expect(refreshed.value.readAt).toBe(new Date(START + 60_000).toISOString())
  })

  it('returns a stale quota at once and refreshes it in the background (org-metadata-cache R2.2)', async () => {
    await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
    await service.readQuota()
    clock += 5 * 60_000
    const stale = await service.readQuota()
    expect(stale.ok).toBe(true)
    if (stale.ok) expect(stale.value.readAt).toBe(new Date(START).toISOString())
    await vi.waitFor(() => expect(gateway.quotaReads).toBe(2))
  })

  it('marks the designated Dev Hub quota stale when invalidated without a Dev Hub (R4.5)', async () => {
    await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
    await service.readQuota()
    service.invalidateQuota()
    await vi.waitFor(async () => {
      const row = await storage.orgDetails.get('sample', 'dev_hub_quota', SAMPLE_DEV_HUB_USERNAME, '')
      expect(row?.staleAt).not.toBeNull()
    })
  })

  it('returns a quota failure as its own section and still lists scratch orgs (R4.7)', async () => {
    gateway.failQuota = true
    await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
    const view = await service.getDevHub()
    expect(view.quota).toMatchObject({ ok: false, error: { code: 'cli_error', message: 'Could not read the limits.' } })
    expect(view.scratchOrgs?.ok).toBe(true)

    const quota = await service.readQuota()
    expect(quota.ok).toBe(false)
    if (!quota.ok) expect(quota.error.cliError?.kind).toBe('command_failed')
  })
})

describe('OrgLifecycleService: open org (R5.6, R5.7)', () => {
  it('opens a known org and returns no URL', async () => {
    const result = await service.openOrg('sample-qa')
    expect(result).toEqual({ ok: true, value: null })
    expect(gateway.openedOrgs).toEqual(['sample-qa'])
  })

  it('refuses an org that is not authorized', async () => {
    const result = await service.openOrg('nobody@example.com')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('unknown_org')
    expect(gateway.openedOrgs).toEqual([])
  })
})

function hubOrg(username: string) {
  return {
    username,
    alias: null,
    orgId: '00D00000000HUB2AAA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: true,
    isExpired: false,
    expirationDate: null,
  }
}
