import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FRESHNESS_MS } from '../org-details/kinds'
import { setOrgDetailServiceForTests } from '../org-details/service'
import { memoryOrgDetailService } from '../org-details/testing'
import { OrgGatewayError, setOrgGatewayForTests, type ChangeListing } from '../salesforce'
import { SampleOrgGateway } from '../salesforce/sample-gateway'
import { setStorageForTests, resetStorageForTests, type Environment } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { listChanges, resolveSelection, validateWindow } from './finder'

const LIMIT_MS = FRESHNESS_MS.change_listing

/** The sample gateway, counting `listChanges` calls and optionally adding a deleted change or failing. */
class CountingGateway extends SampleOrgGateway {
  calls = 0
  windows: number[] = []
  fail = false
  withDeleted = false

  override async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    this.calls += 1
    this.windows.push(options.windowDays)
    if (this.fail) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired' })
    }
    const listing = await super.listChanges(org, options)
    if (!this.withDeleted) return listing
    const deleted = { ...listing.changes[0], id: 'ApexClass:OldHelper', name: 'OldHelper', kind: 'deleted' as const }
    return { ...listing, changes: [...listing.changes, deleted] }
  }
}

let storage: MemoryStorage
let gateway: CountingGateway
let env: Environment
let clockMs: number
const now = () => new Date(clockMs)

beforeEach(async () => {
  setOrgDetailServiceForTests(memoryOrgDetailService({ mode: 'sample', now }))
  storage = new MemoryStorage()
  setStorageForTests(storage)
  gateway = new CountingGateway()
  setOrgGatewayForTests(gateway)
  env = await storage.environments.create({
    username: 'sample-dev@opendeploy.sample',
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
})

afterEach(() => {
  setOrgDetailServiceForTests()
  setOrgGatewayForTests(null)
  resetStorageForTests()
})

describe('validateWindow', () => {
  it('accepts whole numbers from 1 to 365', () => {
    expect(validateWindow(1)).toEqual({ ok: true, days: 1 })
    expect(validateWindow(30)).toEqual({ ok: true, days: 30 })
    expect(validateWindow(365)).toEqual({ ok: true, days: 365 })
  })

  it('rejects values outside the range and non-integers', () => {
    for (const value of [0, 366, -5, 1.5, Number.NaN, '30', null, undefined]) {
      expect(validateWindow(value)).toEqual({ ok: false })
    }
  })
})

describe('listChanges stored copy', () => {
  it('reuses a fresh listing without calling the gateway again (R2.1)', async () => {
    const first = await listChanges(env.id, { now })
    clockMs += LIMIT_MS - 1
    const second = await listChanges(env.id, { now })
    expect(gateway.calls).toBe(1)
    expect(second).toEqual(first)
    expect(first.fetchedAt).toBe('2026-05-04T12:00:00.000Z')
    expect(first.windowDays).toBe(30) // default window (Req 7.5)
    expect(gateway.windows).toEqual([30])
    expect(first.changes.length).toBeGreaterThan(0)
  })

  it('returns a stale listing at once and refreshes it in the background (R2.2)', async () => {
    const first = await listChanges(env.id, { now })
    clockMs += LIMIT_MS
    const second = await listChanges(env.id, { now })
    expect(second.fetchedAt).toBe(first.fetchedAt)
    await vi.waitFor(async () => {
      expect((await listChanges(env.id, { now })).fetchedAt).toBe(new Date(clockMs).toISOString())
    })
    expect(gateway.calls).toBe(2)
  })

  it('reads the org on refresh and stores the new listing', async () => {
    await listChanges(env.id, { now })
    clockMs += 1000
    const refreshed = await listChanges(env.id, { now, refresh: true })
    expect(gateway.calls).toBe(2)
    expect(refreshed.fetchedAt).toBe(new Date(clockMs).toISOString())
    clockMs += 1000
    expect(await listChanges(env.id, { now })).toEqual(refreshed)
    expect(gateway.calls).toBe(2)
  })

  it('keys the listing by the saved window (R1.1)', async () => {
    await listChanges(env.id, { now })
    await storage.settings.set('recentChangesWindowDays', 7)
    const listing = await listChanges(env.id, { now })
    expect(listing.windowDays).toBe(7)
    await storage.settings.set('recentChangesWindowDays', 30)
    expect((await listChanges(env.id, { now })).windowDays).toBe(30)
    expect(gateway.windows).toEqual([30, 7])
  })

  it('does not store a failed listing', async () => {
    gateway.fail = true
    await expect(listChanges(env.id, { now })).rejects.toBeInstanceOf(OrgGatewayError)
    gateway.fail = false
    await listChanges(env.id, { now })
    expect(gateway.calls).toBe(2)
  })
})

describe('resolveSelection', () => {
  it('returns the listed changes in request order without duplicates', async () => {
    const { changes } = await listChanges(env.id, { now })
    const ids = [changes[1].id, changes[0].id, changes[1].id]
    const result = await resolveSelection(env.id, ids, { now })
    expect(result).toEqual({ ok: true, changes: [changes[1], changes[0]] })
  })

  it('rejects unknown ids', async () => {
    const { changes } = await listChanges(env.id, { now })
    const result = await resolveSelection(env.id, [changes[0].id, 'ApexClass:DoesNotExist'], { now })
    expect(result).toEqual({ ok: false, reason: 'unknown_changes', ids: ['ApexClass:DoesNotExist'] })
  })

  it('rejects deleted changes (Req 7.8)', async () => {
    gateway.withDeleted = true
    const result = await resolveSelection(env.id, ['ApexClass:OldHelper'], { now })
    expect(result).toEqual({ ok: false, reason: 'deleted_changes', ids: ['ApexClass:OldHelper'] })
  })

  it('returns the CLI error when the listing fails and leaves the saved selection alone (Req 7.11)', async () => {
    const target = await storage.environments.create({
      username: 'sample-qa@opendeploy.sample',
      alias: 'sample-qa',
      label: 'QA',
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'sample',
    })
    const deployment = await storage.deployments.create({
      mode: 'sample',
      name: 'Release',
      sourceEnvId: env.id,
      targetEnvId: target.id,
      sourceUsername: env.username,
      targetUsername: target.username,
      sourceLabel: env.label,
      targetLabel: target.label,
      targetOrgType: 'sandbox',
      selectionHash: '',
    })
    const { changes } = await listChanges(env.id, { now })
    await storage.deployments.saveSelection(deployment.id, [changes[0]], 'saved-hash')
    // A fresh store: no Stored_Copy of the listing, so the next read goes to the org.
    setOrgDetailServiceForTests(memoryOrgDetailService({ mode: 'sample', now }))
    gateway.fail = true
    const result = await resolveSelection(env.id, ['ApexClass:Anything'], { now })
    expect(result).toEqual({
      ok: false,
      reason: 'listing_failed',
      message: 'Session expired',
      error: { kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired' },
    })
    const saved = await storage.deployments.get(deployment.id)
    expect(saved?.changes).toEqual([changes[0]])
    expect(saved?.selectionHash).toBe('saved-hash')
  })

  it('reports an unknown or removed environment', async () => {
    expect(await resolveSelection('missing', [], { now })).toMatchObject({ ok: false, reason: 'environment_not_found' })
    await storage.environments.remove(env.id)
    expect(await resolveSelection(env.id, [], { now })).toMatchObject({ ok: false, reason: 'environment_removed' })
    expect(gateway.calls).toBe(0)
  })
})
