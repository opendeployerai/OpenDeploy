import { describe, expect, it, vi } from 'vitest'

import { UnknownOrgError } from '../salesforce/args'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import type { OrgSourceMode } from '../storage'
import { FRESHNESS_MS } from './kinds'
import { createOrgDetailService, DetailReadError, LEASE_GRACE_MS } from './service'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const DAY = 24 * 60 * 60_000

function org(username: string, alias: string | null = null): AuthorizedOrg {
  return {
    username,
    alias,
    orgId: null,
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
  }
}

function setup(options: { sleep?: (ms: number) => Promise<void>; pollTimeoutMs?: number } = {}) {
  const store = new MemoryOrgDetailStore().orgDetails
  let nowMs = T0
  let mode: OrgSourceMode = 'cli'
  const service = createOrgDetailService({
    store,
    now: () => new Date(nowMs),
    mode: () => mode,
    sleep: options.sleep ?? (async () => undefined),
    pollTimeoutMs: options.pollTimeoutMs,
  })
  return {
    store,
    service,
    advance: (ms: number) => {
      nowMs += ms
    },
    setMode: (next: OrgSourceMode) => {
      mode = next
    },
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('OrgDetailService.get', () => {
  it('loads and stores a missing detail with its Read_Time (R1.1, R2.3, R2.4)', async () => {
    const { service, store } = setup()
    const load = vi.fn(async () => ({ supported: true }))
    const env = await service.get('tracking_support', 'a@x', '', load)
    expect(env).toEqual({ value: { supported: true }, readAt: new Date(T0).toISOString(), stale: false, refreshing: false })
    expect(load).toHaveBeenCalledTimes(1)
    const row = await store.get('cli', 'tracking_support', 'a@x', '')
    expect(JSON.parse(row!.payload)).toEqual({ supported: true })
  })

  it('returns a fresh copy without loading (R2.1)', async () => {
    const { service, advance } = setup()
    await service.get('org_list', '', '', async () => [org('a@x')])
    advance(FRESHNESS_MS.org_list - 1)
    const load = vi.fn(async () => [org('b@x')])
    const env = await service.get('org_list', '', '', load)
    expect(load).not.toHaveBeenCalled()
    expect(env.value.map((o) => o.username)).toEqual(['a@x'])
    expect(env.stale).toBe(false)
  })

  it('returns a stale copy at once and refreshes it in the background (R2.2, R2.7)', async () => {
    const { service, advance } = setup()
    await service.get('org_list', '', '', async () => [org('a@x')])
    advance(FRESHNESS_MS.org_list)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const load = vi.fn(async () => {
      await gate
      return [org('b@x')]
    })
    const env = await service.get('org_list', '', '', load)
    expect(env).toMatchObject({ stale: true, refreshing: true })
    expect(env.value[0].username).toBe('a@x')
    release()
    await flush()
    const next = await service.get('org_list', '', '', vi.fn())
    expect(next.value[0].username).toBe('b@x')
    expect(next.stale).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('awaits the loader on refresh and on a stale copy with awaitStale (R3.6, R5.4)', async () => {
    const { service, advance } = setup()
    await service.get('object_list', 'a@x', '', async () => [])
    const summary = { name: 'Account', label: 'Account', createable: true, queryable: true }
    const refreshed = await service.get('object_list', 'a@x', '', async () => [summary], { refresh: true })
    expect(refreshed.value).toEqual([summary])

    advance(DAY)
    const awaited = await service.get('object_list', 'a@x', '', async () => [], { awaitStale: true })
    expect(awaited).toMatchObject({ value: [], stale: false })
  })

  it('treats a stored payload that fails its schema as missing', async () => {
    const { service, store } = setup()
    await store.put({ mode: 'cli', kind: 'tracking_support', scope: 'a@x', key: '', payload: '{"bad":1}', readAt: new Date(T0).toISOString(), staleAt: null })
    const load = vi.fn(async () => ({ supported: false }))
    expect((await service.get('tracking_support', 'a@x', '', load)).value).toEqual({ supported: false })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('runs one load for concurrent reads of the same key (R2.6)', async () => {
    const { service } = setup()
    const load = vi.fn(async () => ({ supported: true }))
    const results = await Promise.all([
      service.get('tracking_support', 'a@x', '', load),
      service.get('tracking_support', 'a@x', '', load, { refresh: true }),
      service.get('tracking_support', 'a@x', '', load),
    ])
    expect(load).toHaveBeenCalledTimes(1)
    expect(new Set(results.map((r) => r.readAt)).size).toBe(1)
    const other = vi.fn(async () => ({ supported: false }))
    await service.get('tracking_support', 'b@x', '', other)
    expect(other).toHaveBeenCalledTimes(1)
  })

  it('keeps the copy on failure and throws DetailReadError carrying it (R1.3)', async () => {
    const { service, store, advance } = setup()
    await service.get('tracking_support', 'a@x', '', async () => ({ supported: true }))
    const before = await store.get('cli', 'tracking_support', 'a@x', '')
    advance(1000)
    const failure = Object.assign(new Error('boom'), { error: { kind: 'timeout', name: 'T', message: 'timed out' } })
    const err = await service
      .get('tracking_support', 'a@x', '', async () => Promise.reject(failure), { refresh: true })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DetailReadError)
    const readError = err as DetailReadError<{ supported: boolean }>
    expect(readError.copy.value).toEqual({ supported: true })
    expect(readError.copy.readAt).toBe(before!.readAt)
    expect(readError.refreshError).toEqual({ kind: 'timeout', message: 'timed out' })
    const after = await store.get('cli', 'tracking_support', 'a@x', '')
    expect(after).toMatchObject({ payload: before!.payload, readAt: before!.readAt, lastErrorKind: 'timeout', refreshingUntil: null })
    expect((await service.peek('tracking_support', 'a@x', ''))?.refreshError).toEqual({ kind: 'timeout', message: 'timed out' })
  })

  it('rethrows the loader error when there is no copy', async () => {
    const { service } = setup()
    const failure = new Error('no cli')
    await expect(service.get('tracking_support', 'a@x', '', async () => Promise.reject(failure))).rejects.toBe(failure)
  })

  it('records background failures without throwing them', async () => {
    const { service, store, advance } = setup()
    await service.get('org_list', '', '', async () => [org('a@x')])
    advance(FRESHNESS_MS.org_list)
    const env = await service.get('org_list', '', '', async () => Promise.reject(new Error('offline')))
    expect(env.value[0].username).toBe('a@x')
    await flush()
    const row = await store.get('cli', 'org_list', '', '')
    expect(row).toMatchObject({ lastErrorKind: 'command_failed', lastErrorMessage: 'offline', refreshingUntil: null })
  })

  it('keeps sample and cli copies apart (R1.8)', async () => {
    const { service, setMode } = setup()
    await service.get('tracking_support', 'a@x', '', async () => ({ supported: true }))
    setMode('sample')
    expect(await service.peek('tracking_support', 'a@x', '')).toBeNull()
  })

  it('rejects unknown kinds', async () => {
    const { service } = setup()
    await expect(service.get('nope' as never, '', '', async () => null as never)).rejects.toThrow(/Unknown org detail kind/)
  })
})

describe('cross-process lease', () => {
  const iso = (ms: number) => new Date(ms).toISOString()

  it('skips a background refresh while another process holds the lease', async () => {
    const { service, store, advance } = setup()
    await service.get('org_list', '', '', async () => [org('a@x')])
    advance(FRESHNESS_MS.org_list)
    const now = T0 + FRESHNESS_MS.org_list
    expect(await store.takeLease('cli', 'org_list', '', '', iso(now + 60_000), iso(now))).toBe(true)
    const load = vi.fn(async () => [org('b@x')])
    const env = await service.get('org_list', '', '', load)
    await flush()
    expect(env.refreshing).toBe(true)
    expect(load).not.toHaveBeenCalled()
  })

  it('polls while another process loads and returns its result', async () => {
    let polls = 0
    const ctx = setup({
      sleep: async () => {
        polls++
        if (polls === 3) {
          await ctx.store.put({ mode: 'cli', kind: 'tracking_support', scope: 'a@x', key: '', payload: '{"supported":true}', readAt: iso(T0 + 1), staleAt: null })
        }
      },
    })
    await ctx.store.takeLease('cli', 'tracking_support', 'a@x', '', iso(T0 + 60_000), iso(T0))
    const load = vi.fn(async () => ({ supported: false }))
    const env = await ctx.service.get('tracking_support', 'a@x', '', load)
    expect(env.value).toEqual({ supported: true })
    expect(load).not.toHaveBeenCalled()
    expect(polls).toBe(3)
  })

  it('loads itself after the poll timeout when the lease never clears', async () => {
    let polls = 0
    const { service, store } = setup({ sleep: async () => void polls++, pollTimeoutMs: 1000 })
    await store.takeLease('cli', 'tracking_support', 'a@x', '', iso(T0 + 600_000), iso(T0))
    const env = await service.get('tracking_support', 'a@x', '', async () => ({ supported: false }))
    expect(env.value).toEqual({ supported: false })
    expect(polls).toBe(4)
  })

  it('takes a lease of the loader timeout plus the grace period', async () => {
    const { service, store } = setup()
    let leaseUntil: string | null = null
    await service.get('org_list', '', '', async () => [org('a@x')])
    await service.get('org_list', '', '', async () => {
      leaseUntil = (await store.get('cli', 'org_list', '', ''))!.refreshingUntil
      return [org('a@x')]
    }, { refresh: true, timeoutMs: 10_000 })
    expect(leaseUntil).toBe(iso(T0 + 10_000 + LEASE_GRACE_MS))
  })
})

describe('Org_List purge, invalidate, mergeObjectFlags', () => {
  it('deletes rows of orgs no longer in the Org_List (R1.7)', async () => {
    const { service, store } = setup()
    await service.get('tracking_support', 'a@x', '', async () => ({ supported: true }))
    await service.get('tracking_support', 'gone@x', '', async () => ({ supported: true }))
    await service.get('org_list', '', '', async () => [org('a@x')])
    expect(await store.get('cli', 'tracking_support', 'a@x', '')).not.toBeNull()
    expect(await store.get('cli', 'tracking_support', 'gone@x', '')).toBeNull()
    expect(await store.get('cli', 'org_list', '', '')).not.toBeNull()
  })

  it('invalidate marks copies stale so the next get refreshes in the background (R9)', async () => {
    const { service } = setup()
    await service.get('object_describe', 'a@x', 'Account', async () => ({
      summary: { name: 'Account', label: 'Account', createable: true, queryable: true },
      fields: [],
    }))
    await service.invalidate('object_describe', 'a@x')
    expect((await service.peek('object_describe', 'a@x', 'Account'))?.stale).toBe(true)
  })

  it('updates flags of a listed object and adds a missing one (R4.5)', async () => {
    const { service } = setup()
    const account = { name: 'Account', label: 'Account', createable: true, queryable: true }
    const contact = { name: 'Contact', label: 'Contact', createable: true, queryable: true }
    await service.get('object_list', 'a@x', '', async () => [account, contact])
    const before = await service.peek('object_list', 'a@x', '')
    await Promise.all([
      service.mergeObjectFlags('a@x', { ...account, createable: false }),
      service.mergeObjectFlags('a@x', { name: 'Lead', label: 'Lead', createable: true, queryable: false }),
    ])
    const after = await service.peek('object_list', 'a@x', '')
    expect(after?.value).toEqual([
      { ...account, createable: false },
      contact,
      { name: 'Lead', label: 'Lead', createable: true, queryable: false },
    ])
    expect(after?.readAt).toBe(before?.readAt)
  })

  it('does not create an Object_List from one describe', async () => {
    const { service } = setup()
    await service.mergeObjectFlags('a@x', { name: 'Account', label: 'Account', createable: true, queryable: true })
    expect(await service.peek('object_list', 'a@x', '')).toBeNull()
  })
})

describe('resolveUsername (R8.4)', () => {
  it('maps a known alias without loading', async () => {
    const { service } = setup()
    await service.get('org_list', '', '', async () => [org('a@x', 'prod')])
    const load = vi.fn(async () => [org('a@x', 'prod')])
    expect(await service.resolveUsername('prod', load)).toBe('a@x')
    expect(load).not.toHaveBeenCalled()
  })

  it('refreshes once for an unknown name, then resolves or throws UnknownOrgError', async () => {
    const { service } = setup()
    await service.get('org_list', '', '', async () => [org('a@x')])
    const load = vi.fn(async () => [org('a@x'), org('b@x', 'dev')])
    expect(await service.resolveUsername('dev', load)).toBe('b@x')
    expect(load).toHaveBeenCalledTimes(1)

    const again = vi.fn(async () => [org('a@x')])
    await expect(service.resolveUsername('missing', again)).rejects.toBeInstanceOf(UnknownOrgError)
    expect(again).toHaveBeenCalledTimes(1)
  })
})
