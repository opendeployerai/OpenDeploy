import { describe, expect, it } from 'vitest'
import type { AuditEntry } from './audit-map'
import { advanceSyncPoint, planSync, type SyncPoint } from './plan'
import type { TrackingSelection } from './selection'

const sel = (s: Partial<TrackingSelection>): TrackingSelection => ({ all: false, types: [], components: [], ...s })
const listing = (entries: Record<string, string>) => new Map(Object.entries(entries))
const T1 = '2026-01-01T00:00:00.000Z'
const T2 = '2026-01-02T00:00:00.000Z'

describe('planSync', () => {
  it('retrieves new and newer tracked components and deletes missing ones', () => {
    const plan = planSync({
      selection: sel({ types: ['ApexClass'] }),
      stored: new Map([
        ['ApexClass:Same', { lastModified: T2 }],
        ['ApexClass:Older', { lastModified: T1 }],
        ['ApexClass:Gone', { lastModified: T1 }],
      ]),
      listings: new Map([
        ['ApexClass', listing({ Same: T2, Older: T2, New: T1 })],
      ]),
      sourceTrackingChanged: new Set(),
      full: false,
    })
    expect(plan).toEqual({ retrieve: ['ApexClass:New', 'ApexClass:Older'], delete: ['ApexClass:Gone'] })
  })

  it('treats equal instants with different spellings as unchanged', () => {
    const plan = planSync({
      selection: sel({ types: ['ApexClass'] }),
      stored: new Map([['ApexClass:A', { lastModified: '2026-01-02T00:00:00Z' }]]),
      listings: new Map([['ApexClass', listing({ A: T2 })]]),
      sourceTrackingChanged: new Set(),
      full: false,
    })
    expect(plan.retrieve).toEqual([])
  })

  it('adds tracked Source_Tracking changes only', () => {
    const plan = planSync({
      selection: sel({ components: ['Flow:F'] }),
      stored: new Map(),
      listings: new Map(),
      sourceTrackingChanged: new Set(['Flow:F', 'Flow:Other']),
      full: false,
    })
    expect(plan.retrieve).toEqual(['Flow:F'])
  })

  it('deletes stored components removed from the selection, even of unlisted types', () => {
    const plan = planSync({
      selection: sel({ types: ['ApexClass'] }),
      stored: new Map([
        ['ApexClass:A', { lastModified: T1 }],
        ['Flow:F', { lastModified: T1 }],
      ]),
      listings: new Map([['ApexClass', listing({ A: T1 })]]),
      sourceTrackingChanged: new Set(['Flow:F']),
      full: false,
    })
    expect(plan).toEqual({ retrieve: [], delete: ['Flow:F'] })
  })

  it('keeps stored components of unlisted types', () => {
    const plan = planSync({
      selection: sel({ types: ['ApexClass', 'Flow'] }),
      stored: new Map([['Flow:F', { lastModified: T1 }]]),
      listings: new Map([['ApexClass', listing({})]]),
      sourceTrackingChanged: new Set(),
      full: false,
    })
    expect(plan).toEqual({ retrieve: [], delete: [] })
  })

  it('never retrieves a component it deletes', () => {
    const plan = planSync({
      selection: sel({ types: ['ApexClass'] }),
      stored: new Map([['ApexClass:Gone', { lastModified: T1 }]]),
      listings: new Map([['ApexClass', listing({})]]),
      sourceTrackingChanged: new Set(['ApexClass:Gone']),
      full: false,
    })
    expect(plan).toEqual({ retrieve: [], delete: ['ApexClass:Gone'] })
  })

  it('retrieves every tracked listed component with full', () => {
    const plan = planSync({
      selection: sel({ components: ['ApexClass:A', 'ApexClass:B'] }),
      stored: new Map([['ApexClass:A', { lastModified: T2 }]]),
      listings: new Map([['ApexClass', listing({ A: T1, B: T1, C: T1 })]]),
      sourceTrackingChanged: new Set(),
      full: true,
    })
    expect(plan).toEqual({ retrieve: ['ApexClass:A', 'ApexClass:B'], delete: [] })
  })
})

const audit = (id: string, date: string): AuditEntry => ({ id, date, user: 'U', action: 'a', section: 's', display: '' })

describe('advanceSyncPoint', () => {
  const prev: SyncPoint = {
    auditAt: T1,
    auditId: 'b',
    syncedAt: T1,
    lastModified: new Map([
      ['ApexClass:A', T1],
      ['ApexClass:B', T1],
    ]),
  }

  it('moves to the newest entry by CreatedDate then Id and stores only successes', () => {
    const next = advanceSyncPoint(prev, {
      entries: [audit('z', T1), audit('a', T2), audit('c', T2)],
      succeeded: new Map([['ApexClass:A', T2]]),
      syncedAt: T2,
    })
    expect(next.auditAt).toBe(T2)
    expect(next.auditId).toBe('c')
    expect(next.syncedAt).toBe(T2)
    expect(next.lastModified.get('ApexClass:A')).toBe(T2)
    expect(next.lastModified.get('ApexClass:B')).toBe(T1)
  })

  it('never moves backwards', () => {
    const next = advanceSyncPoint(prev, {
      entries: [audit('a', T1), audit('x', '2025-12-31T00:00:00.000Z')],
      succeeded: new Map(),
    })
    expect(next.auditAt).toBe(T1)
    expect(next.auditId).toBe('b')
  })

  it('starts from an empty Sync_Point', () => {
    const next = advanceSyncPoint(
      { auditAt: null, auditId: null, syncedAt: T1, lastModified: new Map() },
      { entries: [audit('a', T1)], succeeded: new Map() },
    )
    expect(next).toMatchObject({ auditAt: T1, auditId: 'a' })
  })

  it('keeps the previous Sync_Point when the Sync failed', () => {
    const next = advanceSyncPoint(prev, {
      entries: [audit('a', T2)],
      succeeded: new Map([['ApexClass:A', T2]]),
      syncedAt: T2,
      failed: true,
    })
    expect(next).toEqual(prev)
  })
})
