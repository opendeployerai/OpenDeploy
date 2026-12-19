import { describe, expect, it } from 'vitest'
import { combineDetails, createDetailCollector, readDetail, withDetail, type DetailMeta } from './detail-meta'
import { DetailReadError, type DetailEnvelope } from './service'

const envelope = (readAt: string, over: Partial<DetailEnvelope<string[]>> = {}): DetailEnvelope<string[]> => ({
  value: ['a'],
  readAt,
  stale: false,
  refreshing: false,
  ...over,
})

class GatewayError extends Error {}

describe('combineDetails', () => {
  it('is null for no copies', () => {
    expect(combineDetails([])).toBeNull()
  })

  it('reports the older Read_Time and any stale, refreshing, or failed copy (R3.1)', () => {
    const source: DetailMeta = { readAt: '2026-01-02T00:00:00.000Z', stale: false, refreshing: true }
    const target: DetailMeta = {
      readAt: '2026-01-01T00:00:00.000Z',
      stale: true,
      refreshing: false,
      refreshError: { kind: 'timeout', message: 'timed out' },
    }
    expect(combineDetails([source, target])).toEqual({
      readAt: '2026-01-01T00:00:00.000Z',
      stale: true,
      refreshing: true,
      refreshError: { kind: 'timeout', message: 'timed out' },
    })
  })
})

describe('readDetail', () => {
  const copy = envelope('2026-01-01T00:00:00.000Z', {
    refreshError: { kind: 'command_failed', message: `failed with 00D000000000001AAA!${'secret'.repeat(8)}` },
  })
  const failing = () => Promise.reject(new DetailReadError(copy, copy.refreshError!, new GatewayError('boom')))

  it('rethrows the gateway error without a collector', async () => {
    await expect(readDetail('org_list', failing)).rejects.toBeInstanceOf(GatewayError)
  })

  it('returns the Stored_Copy and records it with a collector (R3.8, R7.1)', async () => {
    const collector = createDetailCollector()
    const result = await readDetail('org_list', failing, collector)
    expect(result.value).toEqual(['a'])
    const meta = collector.meta('org_list')
    expect(meta).toMatchObject({ readAt: copy.readAt, refreshError: { kind: 'command_failed' } })
    expect(meta?.refreshError?.message).not.toContain('secret')
  })

  it('rethrows errors that carry no copy even with a collector', async () => {
    const collector = createDetailCollector()
    await expect(readDetail('org_list', () => Promise.reject(new GatewayError('no copy')), collector)).rejects.toBeInstanceOf(
      GatewayError,
    )
    expect(collector.meta()).toBeNull()
  })

  it('filters recorded reads by kind', async () => {
    const collector = createDetailCollector()
    await readDetail('org_list', async () => envelope('2026-01-01T00:00:00.000Z'), collector)
    await readDetail('object_list', async () => envelope('2026-01-03T00:00:00.000Z', { stale: true }), collector)
    expect(collector.meta('object_list')).toEqual({ readAt: '2026-01-03T00:00:00.000Z', stale: true, refreshing: false })
    expect(collector.meta()?.readAt).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('withDetail', () => {
  it('adds detail only when a copy was read', () => {
    expect(withDetail({ a: 1 }, null)).toEqual({ a: 1 })
    const detail = { readAt: '2026-01-01T00:00:00.000Z', stale: false, refreshing: false }
    expect(withDetail({ a: 1 }, detail)).toEqual({ a: 1, detail })
  })
})
