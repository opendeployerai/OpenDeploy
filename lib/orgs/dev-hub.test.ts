import { describe, expect, it } from 'vitest'
import type { AuthorizedOrg } from '../salesforce/gateway'
import type { Environment, ManagedScratchOrg } from '../storage/types'
import {
  createQuotaCache,
  creationGate,
  isExpiringSoon,
  joinScratchOrgs,
  quotaView,
  QUOTA_CACHE_TTL_MS,
} from './dev-hub'
import type { ActiveScratchOrgRecord, ScratchQuota } from './gateway'

const quota = (active: number, daily: number): ScratchQuota => ({
  active: { max: 40, remaining: active },
  daily: { max: 80, remaining: daily },
})

describe('quotaView', () => {
  it('adds the used count to each limit', () => {
    expect(quotaView(quota(15, 80))).toEqual({
      active: { max: 40, remaining: 15, used: 25 },
      daily: { max: 80, remaining: 80, used: 0 },
    })
  })
})

describe('creationGate', () => {
  it('allows creation when both limits have room', () => {
    expect(creationGate(quota(1, 1))).toEqual({ allowed: true })
  })

  it('names the exhausted limits', () => {
    expect(creationGate(quota(0, 5))).toMatchObject({ allowed: false, exhausted: ['active'] })
    expect(creationGate(quota(5, 0))).toMatchObject({ allowed: false, exhausted: ['daily'] })
    const both = creationGate(quota(0, 0))
    expect(both).toMatchObject({ allowed: false, exhausted: ['active', 'daily'] })
    if (!both.allowed) expect(both.message).toBe('The Dev Hub has reached its active scratch org limit and its daily scratch org limit.')
  })
})

describe('quota cache', () => {
  function setup() {
    let clock = 1_000_000
    const reads: string[] = []
    let next = quota(10, 20)
    const cache = createQuotaCache({
      now: () => clock,
      read: async (hub) => {
        reads.push(hub)
        return next
      },
    })
    return {
      cache,
      reads,
      advance: (ms: number) => (clock += ms),
      setNext: (q: ScratchQuota) => (next = q),
    }
  }

  it('reuses a result younger than 60 seconds without reading again (R4.3)', async () => {
    const { cache, reads, advance, setNext } = setup()
    const first = await cache.get('hub@example.com')
    setNext(quota(1, 1))
    advance(QUOTA_CACHE_TTL_MS - 1)
    const second = await cache.get('hub@example.com')
    expect(reads).toHaveLength(1)
    expect(second).toBe(first)
    expect(second.quota.active.remaining).toBe(10)
  })

  it('reads again once 60 seconds have passed', async () => {
    const { cache, reads, advance, setNext } = setup()
    await cache.get('hub@example.com')
    setNext(quota(3, 4))
    advance(QUOTA_CACHE_TTL_MS)
    const again = await cache.get('hub@example.com')
    expect(reads).toHaveLength(2)
    expect(again.quota.active.remaining).toBe(3)
  })

  it('reads again on refresh (R4.4)', async () => {
    const { cache, reads, setNext } = setup()
    await cache.get('hub@example.com')
    setNext(quota(2, 2))
    const refreshed = await cache.get('hub@example.com', { refresh: true })
    expect(reads).toHaveLength(2)
    expect(refreshed.quota.daily.remaining).toBe(2)
    await cache.get('hub@example.com')
    expect(reads).toHaveLength(2)
  })

  it('discards the stored result on invalidate (R4.5)', async () => {
    const { cache, reads } = setup()
    await cache.get('hub@example.com')
    await cache.get('other@example.com')
    cache.invalidate('HUB@example.com')
    await cache.get('hub@example.com')
    await cache.get('other@example.com')
    expect(reads).toEqual(['hub@example.com', 'other@example.com', 'hub@example.com'])
    cache.invalidate()
    await cache.get('other@example.com')
    expect(reads).toHaveLength(4)
  })

  it('does not store a read that was in flight when invalidated', async () => {
    let clock = 0
    let release: (q: ScratchQuota) => void = () => {}
    let calls = 0
    const cache = createQuotaCache({
      now: () => clock,
      read: () => {
        calls += 1
        return calls === 1 ? new Promise<ScratchQuota>((r) => (release = r)) : Promise.resolve(quota(7, 7))
      },
    })
    const pending = cache.get('hub')
    cache.invalidate('hub')
    release(quota(9, 9))
    await pending
    clock += 1
    const fresh = await cache.get('hub')
    expect(calls).toBe(2)
    expect(fresh.quota.active.remaining).toBe(7)
  })

  it('shares one read between concurrent misses and does not store failures', async () => {
    let calls = 0
    let fail = true
    const cache = createQuotaCache({
      now: () => 0,
      read: async () => {
        calls += 1
        if (fail) throw new Error('limits failed')
        return quota(5, 5)
      },
    })
    await expect(Promise.all([cache.get('hub'), cache.get('hub')])).rejects.toThrow('limits failed')
    expect(calls).toBe(1)
    fail = false
    await expect(cache.get('hub')).resolves.toMatchObject({ quota: quota(5, 5) })
    expect(calls).toBe(2)
  })
})

describe('isExpiringSoon', () => {
  const now = Date.parse('2026-03-10T12:00:00Z')
  const hour = 60 * 60 * 1000

  it('is true only within the next 24 hours', () => {
    expect(isExpiringSoon(now + hour, now)).toBe(true)
    expect(isExpiringSoon(now + 24 * hour, now)).toBe(true)
    expect(isExpiringSoon(now + 24 * hour + 1, now)).toBe(false)
    expect(isExpiringSoon(now, now)).toBe(false)
    expect(isExpiringSoon(now - hour, now)).toBe(false)
  })

  it('parses date-only values as midnight UTC and ignores bad input', () => {
    expect(isExpiringSoon('2026-03-11', now)).toBe(true)
    expect(isExpiringSoon('2026-03-12', now)).toBe(false)
    expect(isExpiringSoon('not a date', now)).toBe(false)
    expect(isExpiringSoon(null, now)).toBe(false)
  })
})

describe('joinScratchOrgs', () => {
  const record = (username: string, id: string): ActiveScratchOrgRecord => ({
    id,
    username,
    orgId: `00D${id}`,
    edition: 'Developer',
    createdBy: 'Ada',
    createdDate: '2026-03-01T00:00:00.000Z',
    expirationDate: '2026-03-08',
  })
  const org = (username: string, extra: Partial<AuthorizedOrg> = {}): AuthorizedOrg => ({
    username,
    alias: null,
    orgId: null,
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
    ...extra,
  })
  const managed = (username: string, extra: Partial<ManagedScratchOrg> = {}): ManagedScratchOrg => ({
    id: `m-${username}`,
    mode: 'sample',
    username,
    orgId: '00Dmanaged',
    alias: 'managed-alias',
    devHubUsername: 'hub@example.com',
    expirationDate: '2026-04-01',
    operationId: null,
    createdAt: '2026-03-01T00:00:00.000Z',
    deletedAt: null,
    ...extra,
  })
  const env = (username: string, extra: Partial<Environment> = {}): Environment => ({
    id: `e-${username}`,
    username,
    alias: null,
    label: 'Scratch',
    orgType: 'scratch',
    instanceUrl: null,
    position: 0,
    mode: 'sample',
    createdAt: '2026-03-01T00:00:00.000Z',
    removedAt: null,
    ...extra,
  })

  it('flags each Dev Hub record by local membership (R5.2, R5.3)', () => {
    const rows = joinScratchOrgs({
      records: [record('a@x.com', '1'), record('b@x.com', '2')],
      orgList: [org('A@x.com', { alias: 'feature-a' })],
      managed: [managed('a@x.com'), managed('b@x.com', { deletedAt: '2026-03-05T00:00:00Z' })],
      environments: [env('a@x.com'), env('b@x.com', { removedAt: '2026-03-05T00:00:00Z' })],
    })
    expect(rows).toEqual([
      expect.objectContaining({
        username: 'a@x.com',
        recordId: '1',
        alias: 'feature-a',
        inDevHub: true,
        authorized: true,
        managed: true,
        environment: true,
        environmentId: 'e-a@x.com',
        expired: false,
      }),
      expect.objectContaining({
        username: 'b@x.com',
        recordId: '2',
        alias: null,
        authorized: false,
        managed: false,
        environment: false,
        environmentId: null,
      }),
    ])
  })

  it('adds local scratch orgs that are expired or absent from the Dev Hub (R5.5)', () => {
    const rows = joinScratchOrgs({
      records: [record('live@x.com', '1')],
      orgList: [
        org('live@x.com', { isExpired: true }),
        org('gone@x.com', { isExpired: true, expirationDate: '2026-02-01' }),
        org('orphan@x.com', { orgId: '00Dorphan' }),
        org('prod@x.com', { isScratch: false }),
      ],
      managed: [managed('orphan@x.com')],
      environments: [],
    })
    expect(rows.map((r) => [r.username, r.inDevHub, r.expired])).toEqual([
      ['live@x.com', true, true],
      ['gone@x.com', false, true],
      ['orphan@x.com', false, false],
    ])
    expect(rows[1]).toMatchObject({ recordId: null, expirationDate: '2026-02-01', authorized: true })
    expect(rows[2]).toMatchObject({ orgId: '00Dorphan', alias: 'managed-alias', managed: true, expirationDate: '2026-04-01' })
  })
})
