import { describe, expect, it } from 'vitest'
import {
  classifyDeleteResult,
  countDeleteResults,
  deferredUpdateSet,
  foldRunStatus,
  retrySet,
  retrySourceIds,
  rollbackPlan,
  runFamily,
  type RetryCandidate,
} from './status'
import type { RunRecord, StepCounts, StepStatus } from './types'

const step = (status: StepStatus, counts: StepCounts = {}) => ({ status, counts })

describe('foldRunStatus', () => {
  it('is succeeded when no row failed', () => {
    expect(foldRunStatus([step('succeeded', { succeeded: 3 }), step('skipped')])).toBe('succeeded')
    expect(foldRunStatus([])).toBe('succeeded')
  })

  it('is partially_succeeded when a step has failed or unprocessed rows', () => {
    expect(foldRunStatus([step('succeeded'), step('succeeded', { failed: 1 })])).toBe('partially_succeeded')
    expect(foldRunStatus([step('succeeded', { unprocessed: 2 })])).toBe('partially_succeeded')
  })

  it('is failed when a step could not run, even with row failures elsewhere', () => {
    expect(foldRunStatus([step('succeeded', { failed: 4 }), step('failed')])).toBe('failed')
  })
})

describe('retrySet', () => {
  const row = (object: string, sourceId: string, extra: Partial<RetryCandidate> = {}): RetryCandidate => ({
    object,
    sourceId,
    stepKind: 'load',
    outcome: 'failed',
    ...extra,
  })

  it('collects failed and unprocessed load rows per object, each once', () => {
    const set = retrySet([
      row('Account', 'a1'),
      row('Account', 'a2', { outcome: 'unprocessed' }),
      row('Account', 'a1', { outcome: 'unprocessed' }),
      row('Contact', 'c1'),
    ])
    expect([...set.keys()]).toEqual(['Account', 'Contact'])
    expect(set.get('Account')?.map((r) => r.sourceId)).toEqual(['a1', 'a2'])
    expect(retrySourceIds(set)).toEqual({ Account: ['a1', 'a2'], Contact: ['c1'] })
  })

  it('leaves out deferred update failures and other steps', () => {
    const set = retrySet([row('Account', 'a1', { stepKind: 'deferred_update' }), row('Account', 'a2', { stepKind: 'export' })])
    expect(set.size).toBe(0)
    expect(retrySourceIds(set)).toBeNull()
  })

  it('keeps extra Error_File data on the rows', () => {
    const set = retrySet([{ ...row('Contact', 'c1'), srcLookups: { AccountId: 'a1' } }])
    expect(set.get('Contact')?.[0].srcLookups).toEqual({ AccountId: 'a1' })
  })
})

describe('deferredUpdateSet', () => {
  const idMap = new Map([
    ['a1', 't1'],
    ['a2', 't2'],
    ['u1', 'tu1'],
  ])

  it('includes rows with a target id and at least one mapped deferred id, setting only mapped fields', () => {
    const updates = deferredUpdateSet(
      [
        { sourceId: 'a1', deferred: { ParentId: 'a2', Owner__c: 'missing' } },
        { sourceId: 'a2', deferred: { ParentId: null, Owner__c: '' } },
        { sourceId: 'a3', deferred: { ParentId: 'a1' } },
        { sourceId: 'a2', deferred: { ParentId: 'missing' } },
      ],
      idMap,
    )
    expect(updates).toEqual([{ sourceId: 'a1', targetId: 't1', fields: { ParentId: 't2' } }])
  })

  it('accepts a lookup function', () => {
    const updates = deferredUpdateSet([{ sourceId: 'a2', deferred: { ParentId: 'u1' } }], (id) => idMap.get(id))
    expect(updates).toEqual([{ sourceId: 'a2', targetId: 't2', fields: { ParentId: 'tu1' } }])
  })
})

describe('runFamily', () => {
  it('follows retries and copy runs transitively and ignores dry runs and rollbacks', () => {
    const family = runFamily('r', [
      { id: 'r', kind: 'run', parentRunId: null },
      { id: 'x', kind: 'retry', parentRunId: 'r' },
      { id: 'y', kind: 'retry', parentRunId: 'x' },
      { id: 'c', kind: 'copy_missing', parentRunId: 'r' },
      { id: 'b', kind: 'rollback', parentRunId: 'r' },
      { id: 'o', kind: 'retry', parentRunId: 'other' },
    ])
    expect([...family].sort()).toEqual(['c', 'r', 'x', 'y'])
  })
})

describe('rollbackPlan', () => {
  const rec = (runId: string, object: string, targetId: string, created: boolean): RunRecord => ({
    runId,
    object,
    targetId,
    created,
  })

  it('deletes inserted records in reverse Load_Order and only counts updated ones', () => {
    const plan = rollbackPlan(
      [
        rec('r', 'Account', 'acc1', true),
        rec('r', 'Account', 'acc2', false),
        rec('x', 'Contact', 'con1', true),
        rec('x', 'Contact', 'con1', true),
        rec('r', 'Opportunity', 'opp1', true),
        rec('other', 'Account', 'acc9', true),
      ],
      ['Account', 'Contact', 'Opportunity'],
      new Set(['r', 'x']),
    )
    expect(plan.objects).toEqual([
      { object: 'Opportunity', deleteIds: ['opp1'], updatedCount: 0 },
      { object: 'Contact', deleteIds: ['con1'], updatedCount: 0 },
      { object: 'Account', deleteIds: ['acc1'], updatedCount: 1 },
    ])
    expect(plan.insertedTotal).toBe(3)
    expect(plan.updatedTotal).toBe(1)
  })

  it('puts objects missing from the Load_Order first', () => {
    const plan = rollbackPlan([rec('r', 'Account', 'a', true), rec('r', 'Zeta__c', 'z', true)], ['Account'])
    expect(plan.objects.map((o) => o.object)).toEqual(['Zeta__c', 'Account'])
  })
})

describe('delete results', () => {
  it('counts ENTITY_IS_DELETED and INVALID_CROSS_REFERENCE_KEY as already deleted', () => {
    expect(classifyDeleteResult({ success: true })).toBe('deleted')
    expect(classifyDeleteResult({ success: false, error: 'ENTITY_IS_DELETED:entity is deleted:--' })).toBe('already_deleted')
    expect(classifyDeleteResult({ success: false, error: 'INVALID_CROSS_REFERENCE_KEY:invalid id:--' })).toBe(
      'already_deleted',
    )
    expect(classifyDeleteResult({ success: false, error: 'DELETE_FAILED:has children' })).toBe('failed')
    expect(classifyDeleteResult({ success: false })).toBe('failed')
    expect(
      countDeleteResults([
        { success: true },
        { success: false, error: 'ENTITY_IS_DELETED:gone' },
        { success: false, error: 'UNABLE_TO_LOCK_ROW:busy' },
      ]),
    ).toEqual({ succeeded: 1, alreadyDeleted: 1, failed: 1 })
  })
})
