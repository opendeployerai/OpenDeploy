import { beforeEach, describe, expect, it } from 'vitest'

import type { AuthorizedOrg, OrgGateway } from '../salesforce'
import { SampleOrgGateway } from '../salesforce/sample-gateway'
import type { Environment } from '../storage'
import { MemoryStorage } from '../storage/memory'
import {
  availability,
  classifyOrg,
  createOrgRegistry,
  loginCommandFor,
  validateLabel,
} from './registry'
import { FRESHNESS_MS } from '../org-details/kinds'

function org(overrides: Partial<AuthorizedOrg> = {}): AuthorizedOrg {
  return {
    username: 'dev@example.com',
    alias: 'dev',
    orgId: '00D000000000001',
    instanceUrl: 'https://dev.my.salesforce.com',
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
    ...overrides,
  }
}

function env(overrides: Partial<Environment> = {}): Environment {
  return {
    id: 'env-1',
    username: 'dev@example.com',
    alias: 'dev',
    label: 'Dev',
    orgType: 'production',
    instanceUrl: null,
    position: 0,
    mode: 'cli',
    createdAt: '2025-01-01T00:00:00.000Z',
    removedAt: null,
    ...overrides,
  }
}

/** A gateway whose org list the test controls; it counts `listOrgs` calls. */
class StubGateway {
  readonly mode = 'cli' as const
  calls = 0
  constructor(public orgs: AuthorizedOrg[]) {}
  async listOrgs(): Promise<AuthorizedOrg[]> {
    this.calls += 1
    return this.orgs.map((o) => ({ ...o }))
  }
}

describe('classifyOrg', () => {
  it('prefers scratch, then sandbox, then production', () => {
    expect(classifyOrg({ isScratch: true, isSandbox: true })).toBe('scratch')
    expect(classifyOrg({ isScratch: false, isSandbox: true })).toBe('sandbox')
    expect(classifyOrg({ isScratch: false, isSandbox: false })).toBe('production')
    expect(classifyOrg({})).toBe('production')
  })
})

describe('validateLabel', () => {
  it('trims and accepts a valid label', () => {
    expect(validateLabel('  UAT  ', ['Dev'])).toEqual({ ok: true, label: 'UAT' })
  })

  it('rejects empty, too long, and duplicate labels with a reason', () => {
    const empty = validateLabel('   ', [])
    expect(empty).toMatchObject({ ok: false, rule: 'empty' })
    const long = validateLabel('x'.repeat(41), [])
    expect(long).toMatchObject({ ok: false, rule: 'too_long' })
    expect(validateLabel('x'.repeat(40), []).ok).toBe(true)
    const dup = validateLabel('dev', ['DEV'])
    expect(dup).toMatchObject({ ok: false, rule: 'duplicate' })
    if (!dup.ok) expect(dup.message).toContain('DEV')
  })
})

describe('availability', () => {
  it('is available when the org is listed and connected', () => {
    expect(availability(env(), [org()])).toEqual({ available: true })
  })

  it('reports removed environments without a login command', () => {
    expect(availability(env({ removedAt: '2025-01-02T00:00:00.000Z' }), [org()])).toEqual({
      available: false,
      reason: 'removed',
      loginCommand: null,
    })
  })

  it('reports a missing org with the login command', () => {
    expect(availability(env(), [])).toEqual({
      available: false,
      reason: 'not_authorized',
      loginCommand: 'sf org login web --alias dev',
    })
  })

  it('reports a disconnected sandbox with the sandbox login URL, falling back to the username', () => {
    const sandbox = env({ alias: null, orgType: 'sandbox' })
    expect(availability(sandbox, [org({ alias: null, connectedStatus: 'RefreshTokenAuthError' })])).toEqual({
      available: false,
      reason: 'disconnected',
      loginCommand: 'sf org login web --alias dev@example.com --instance-url https://test.salesforce.com',
    })
  })

  it('builds production login commands without an instance URL', () => {
    expect(loginCommandFor({ alias: 'prod', username: 'p@example.com', orgType: 'production' })).toBe(
      'sf org login web --alias prod',
    )
  })
})

describe('createOrgRegistry', () => {
  let storage: MemoryStorage
  let gateway: StubGateway
  let clock: number

  function registry() {
    return createOrgRegistry({
      storage: () => storage,
      gateway: async () => gateway as unknown as OrgGateway,
      mode: () => 'cli',
      now: () => clock,
    })
  }

  beforeEach(() => {
    storage = new MemoryStorage()
    clock = 1_000_000
    gateway = new StubGateway([
      org(),
      org({ username: 'uat@example.com', alias: 'uat', isSandbox: true }),
      org({ username: 'scratch@example.com', alias: 'scr', isScratch: true, isSandbox: true }),
    ])
  })

  it('lists every org with its type and saved Environment', async () => {
    const reg = registry()
    const saved = await reg.save({ username: 'uat@example.com', label: 'UAT' })
    expect(saved.ok).toBe(true)

    const result = await reg.listOrgsWithStatus()
    expect(result.orgs.map((o) => [o.username, o.orgType, o.environment?.label ?? null])).toEqual([
      ['dev@example.com', 'production', null],
      ['uat@example.com', 'sandbox', 'UAT'],
      ['scratch@example.com', 'scratch', null],
    ])
    expect(result.environments).toHaveLength(1)
    expect(result.environments[0].availability).toEqual({ available: true })
  })

  it('reports the Dev Hub flag and scratch org expiry from the CLI (org-lifecycle-management R3.1, R5.5)', async () => {
    gateway.orgs = [
      org({ isDevHub: true }),
      org({ username: 'scratch@example.com', isScratch: true, isExpired: true, expirationDate: '2026-04-01' }),
    ]
    const { orgs } = await registry().listOrgsWithStatus()
    expect(orgs.map((o) => [o.username, o.isDevHub, o.isExpired, o.expirationDate])).toEqual([
      ['dev@example.com', true, false, null],
      ['scratch@example.com', false, true, '2026-04-01'],
    ])
  })

  it('reuses the stored Org_List within its Freshness_Limit unless refreshed', async () => {
    const reg = registry()
    const first = await reg.listOrgsWithStatus()
    expect(first.fetchedAt).toBe(new Date(clock).toISOString())
    clock += FRESHNESS_MS.org_list - 1
    await reg.listOrgsWithStatus()
    expect(gateway.calls).toBe(1)

    await reg.listOrgsWithStatus({ refresh: true })
    expect(gateway.calls).toBe(2)

    // A stale copy is returned at once while a Background_Refresh reads the list.
    clock += FRESHNESS_MS.org_list
    gateway.orgs = [org()]
    const stale = await reg.listOrgsWithStatus()
    expect(stale.orgs).toHaveLength(3)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gateway.calls).toBe(3)
    expect((await reg.listOrgsWithStatus()).orgs).toHaveLength(1)
  })

  it('stores the Org_List in the Detail_Store, where other registries on the same storage share it (R8.1, R8.2)', async () => {
    await registry().listOrgsWithStatus()
    const row = await storage.orgDetails.get('cli', 'org_list', '', '')
    expect(row && JSON.parse(row.payload)).toHaveLength(3)
    await registry().listOrgsWithStatus()
    expect(gateway.calls).toBe(1)
  })

  it('saves the username, label, org type, and pipeline position', async () => {
    const reg = registry()
    const dev = await reg.save({ username: 'dev@example.com', label: ' Dev ' })
    const uat = await reg.save({ username: 'uat@example.com', label: 'UAT' })
    expect(dev).toMatchObject({ ok: true, value: { username: 'dev@example.com', label: 'Dev', orgType: 'production', position: 0, mode: 'cli' } })
    expect(uat).toMatchObject({ ok: true, value: { orgType: 'sandbox', position: 1 } })
  })

  it('rejects invalid labels, unknown orgs, and orgs already saved', async () => {
    const reg = registry()
    await reg.save({ username: 'dev@example.com', label: 'Dev' })
    expect(await reg.save({ username: 'uat@example.com', label: 'DEV' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_label', rule: 'duplicate' },
    })
    expect(await reg.save({ username: 'uat@example.com', label: '' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_label', rule: 'empty' },
    })
    expect(await reg.save({ username: 'nobody@example.com', label: 'X' })).toMatchObject({
      ok: false,
      error: { code: 'org_not_authorized' },
    })
    expect(await reg.save({ username: 'dev@example.com', label: 'Other' })).toMatchObject({
      ok: false,
      error: { code: 'org_already_saved' },
    })
  })

  it('refreshes the org list once when saving an org not in the cache', async () => {
    const reg = registry()
    await reg.listOrgsWithStatus()
    gateway.orgs.push(org({ username: 'new@example.com', alias: 'new' }))
    const saved = await reg.save({ username: 'new@example.com', label: 'New' })
    expect(saved.ok).toBe(true)
    expect(gateway.calls).toBe(2)
  })

  it('renames with the label rules, allowing a case change of its own label', async () => {
    const reg = registry()
    const dev = await reg.save({ username: 'dev@example.com', label: 'Dev' })
    await reg.save({ username: 'uat@example.com', label: 'UAT' })
    if (!dev.ok) throw new Error('save failed')

    expect(await reg.rename(dev.value.id, 'uat')).toMatchObject({ ok: false, error: { rule: 'duplicate' } })
    expect(await reg.rename(dev.value.id, 'x'.repeat(41))).toMatchObject({ ok: false, error: { rule: 'too_long' } })
    expect(await reg.rename(dev.value.id, 'DEV')).toMatchObject({ ok: true, value: { label: 'DEV' } })
    expect(await reg.rename('missing', 'Y')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })

  it('saves a new pipeline order and rejects incomplete orders', async () => {
    const reg = registry()
    const ids: string[] = []
    for (const [username, label] of [
      ['dev@example.com', 'Dev'],
      ['uat@example.com', 'UAT'],
      ['scratch@example.com', 'Scratch'],
    ]) {
      const saved = await reg.save({ username, label })
      if (!saved.ok) throw new Error('save failed')
      ids.push(saved.value.id)
    }

    const reordered = await reg.reorder([ids[2], ids[0], ids[1]])
    expect(reordered.ok && reordered.value.map((e) => e.label)).toEqual(['Scratch', 'Dev', 'UAT'])
    expect(await reg.reorder([ids[0], ids[1]])).toMatchObject({ ok: false, error: { code: 'invalid_order' } })
    expect(await reg.reorder([ids[0], ids[0], ids[1]])).toMatchObject({ ok: false, error: { code: 'invalid_order' } })
  })

  it('removes an Environment but keeps its row, and frees its label', async () => {
    const reg = registry()
    const dev = await reg.save({ username: 'dev@example.com', label: 'Dev' })
    if (!dev.ok) throw new Error('save failed')

    expect(await reg.remove(dev.value.id)).toEqual({ ok: true, value: null })
    expect((await storage.environments.get(dev.value.id))?.removedAt).not.toBeNull()
    expect((await reg.listOrgsWithStatus()).environments).toEqual([])
    expect(await reg.remove(dev.value.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect((await reg.save({ username: 'dev@example.com', label: 'Dev' })).ok).toBe(true)
  })

  it('gives an Environment saved while Agent_Access is on full-with-approval (R6.5)', async () => {
    await storage.agentSettings.set({ enabled: true })
    const saved = await registry().save({ username: 'dev@example.com', label: 'Dev' })
    if (!saved.ok) throw new Error('save failed')
    expect(await storage.accessLevels.get('environment', saved.value.id)).toBe('full-with-approval')
  })

  it('stores no level for an Environment saved while Agent_Access is off', async () => {
    const saved = await registry().save({ username: 'dev@example.com', label: 'Dev' })
    if (!saved.ok) throw new Error('save failed')
    expect(await storage.accessLevels.get('environment', saved.value.id)).toBeNull()
    expect(await storage.accessLevels.list('environment')).toEqual([])
  })

  it('removes the level when the Environment is removed (R6.4)', async () => {
    await storage.agentSettings.set({ enabled: true })
    const reg = registry()
    const saved = await reg.save({ username: 'dev@example.com', label: 'Dev' })
    if (!saved.ok) throw new Error('save failed')
    await storage.accessLevels.set('environment', saved.value.id, 'read-only')

    expect(await reg.remove(saved.value.id)).toEqual({ ok: true, value: null })
    expect(await storage.accessLevels.get('environment', saved.value.id)).toBeNull()
  })

  it('marks a saved Environment unavailable when its org disappears or disconnects', async () => {
    const reg = registry()
    await reg.save({ username: 'dev@example.com', label: 'Dev' })
    await reg.save({ username: 'uat@example.com', label: 'UAT' })

    gateway.orgs = [org({ username: 'uat@example.com', alias: 'uat', isSandbox: true, connectedStatus: 'Expired' })]
    const { environments } = await reg.listOrgsWithStatus({ refresh: true })
    expect(environments.map((e) => e.availability)).toEqual([
      { available: false, reason: 'not_authorized', loginCommand: 'sf org login web --alias dev' },
      {
        available: false,
        reason: 'disconnected',
        loginCommand: 'sf org login web --alias uat --instance-url https://test.salesforce.com',
      },
    ])
  })

  it('only shows Environments of the current mode', async () => {
    await storage.environments.create({
      username: 'dev@example.com',
      alias: 'dev',
      label: 'Sample Dev',
      orgType: 'production',
      instanceUrl: null,
      mode: 'sample',
    })
    const { orgs, environments } = await registry().listOrgsWithStatus()
    expect(environments).toEqual([])
    expect(orgs[0].environment).toBeNull()
  })

  it('works with the SampleOrgGateway', async () => {
    const sample = new SampleOrgGateway()
    const reg = createOrgRegistry({
      storage: () => storage,
      gateway: async () => sample,
      mode: () => 'sample',
      now: () => clock,
    })
    const [first] = await sample.listOrgs()
    const saved = await reg.save({ username: first.username, label: 'First' })
    expect(saved).toMatchObject({ ok: true, value: { mode: 'sample', orgType: classifyOrg(first) } })
    const { environments } = await reg.listOrgsWithStatus()
    expect(environments[0].availability).toEqual({ available: true })
  })
})
