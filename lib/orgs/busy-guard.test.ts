import { describe, expect, it } from 'vitest'
import { findBlocker, targetKey, type GuardDeployment, type GuardOperation } from './busy-guard'

describe('targetKey', () => {
  it('normalizes usernames, aliases, and sandbox names', () => {
    expect(targetKey({ kind: 'org', username: ' Admin@Example.COM ' })).toBe('org:admin@example.com')
    expect(targetKey({ kind: 'alias', alias: 'MyScratch' })).toBe('alias:myscratch')
    expect(targetKey({ kind: 'sandbox', productionOrgId: '00D000000000001', name: 'dev1' })).toBe(
      'sandbox:00D000000000001:DEV1',
    )
  })
})

describe('findBlocker', () => {
  const sandboxOp: GuardOperation = {
    id: 'op-1',
    kind: 'sandbox_refresh',
    targetKey: 'sandbox:00D1:DEV1',
    relatedKeys: ['org:admin@example.com.dev1'],
    targetLabel: 'DEV1',
    status: 'running',
  }
  const deployment: GuardDeployment = { id: 'dep-1', name: 'Release 1', targetUsername: 'Target@Example.com' }

  it('returns null when nothing uses the target', () => {
    expect(findBlocker({ kind: 'org', username: 'other@example.com' }, [sandboxOp], [deployment])).toBeNull()
  })

  it('blocks on a matching target key and names the operation', () => {
    expect(findBlocker({ kind: 'sandbox', productionOrgId: '00D1', name: 'Dev1' }, [sandboxOp], [])).toEqual({
      kind: 'operation',
      id: 'op-1',
      name: 'sandbox_refresh DEV1',
    })
  })

  it('blocks on a matching related key', () => {
    const blocker = findBlocker({ kind: 'org', username: 'admin@example.com.dev1' }, [sandboxOp], [])
    expect(blocker).toEqual({ kind: 'operation', id: 'op-1', name: 'sandbox_refresh DEV1' })
  })

  it('ignores operations that are no longer active', () => {
    const done: GuardOperation = { ...sandboxOp, status: 'succeeded' }
    expect(findBlocker({ kind: 'sandbox', productionOrgId: '00D1', name: 'DEV1' }, [done], [])).toBeNull()
  })

  it('blocks an org target on a running deployment to the same username', () => {
    expect(findBlocker({ kind: 'org', username: 'target@example.com' }, [], [deployment])).toEqual({
      kind: 'deployment',
      id: 'dep-1',
      name: 'Release 1',
    })
  })

  it('prefers an operation over a deployment and falls back to the kind when no label', () => {
    const op: GuardOperation = { id: 'op-2', kind: 'test_run', targetKey: 'org:target@example.com', relatedKeys: [] }
    expect(findBlocker({ kind: 'org', username: 'target@example.com' }, [op], [deployment])).toEqual({
      kind: 'operation',
      id: 'op-2',
      name: 'test_run',
    })
  })
})
