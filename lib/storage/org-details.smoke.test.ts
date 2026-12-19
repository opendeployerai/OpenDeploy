// Smoke test of the org detail namespace on both stores. The full contract
// tests are in org-details.contract.test.ts (org-metadata-cache task 1.5).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { OrgDetailPut, Storage } from './types'

type Harness = { storage: Storage; dispose: () => void }

const IMPLEMENTATIONS: Array<[string, () => Harness]> = [
  ['MemoryStorage', () => ({ storage: new MemoryStorage(), dispose: () => {} })],
  [
    'SqliteStorage',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'opendeploy-orgdetails-'))
      const storage = new SqliteStorage({ path: join(dir, 'opendeploy.db') })
      return {
        storage,
        dispose: () => {
          storage.close()
          rmSync(dir, { recursive: true, force: true })
        },
      }
    },
  ],
]

const T0 = '2025-01-01T00:00:00.000Z'
const T1 = '2025-01-01T00:01:00.000Z'
const T2 = '2025-01-01T00:02:00.000Z'

function row(extra: Partial<OrgDetailPut> = {}): OrgDetailPut {
  return {
    mode: 'cli',
    kind: 'object_list',
    scope: 'a@x.com',
    key: '',
    payload: '[]',
    readAt: T0,
    staleAt: null,
    ...extra,
  }
}

describe.each(IMPLEMENTATIONS)('%s org details', (_name, make) => {
  let harness: Harness
  let store: Storage['orgDetails']
  beforeEach(() => {
    harness = make()
    store = harness.storage.orgDetails
  })
  afterEach(() => harness.dispose())

  it('puts and gets a row, and put clears the lease and error', async () => {
    await store.put(row())
    expect(await store.takeLease('cli', 'object_list', 'a@x.com', '', T2, T0)).toBe(true)
    await store.releaseLease('cli', 'object_list', 'a@x.com', '', { kind: 'timeout', message: 'slow', at: T1 })
    await store.put(row({ payload: '[1]', readAt: T1 }))
    expect(await store.get('cli', 'object_list', 'a@x.com', '')).toEqual({
      ...row({ payload: '[1]', readAt: T1 }),
      refreshingUntil: null,
      lastErrorAt: null,
      lastErrorKind: null,
      lastErrorMessage: null,
    })
  })

  it('takes a lease only when free, with or without a row', async () => {
    expect(await store.takeLease('cli', 'org_list', '', '', T1, T0)).toBe(true)
    expect(await store.takeLease('cli', 'org_list', '', '', T2, T0)).toBe(false)
    expect(await store.get('cli', 'org_list', '', '')).toBeNull()
    expect(await store.takeLease('cli', 'org_list', '', '', T2, T2)).toBe(true)
    await store.releaseLease('cli', 'org_list', '', '')
    expect(await store.get('cli', 'org_list', '', '')).toBeNull()
    expect(await store.takeLease('cli', 'org_list', '', '', T1, T0)).toBe(true)
  })

  it('release records a redacted error and keeps payload and readAt', async () => {
    await store.put(row({ payload: '["keep"]' }))
    await store.takeLease('cli', 'object_list', 'a@x.com', '', T2, T0)
    const token = `00D${'A'.repeat(15)}!${'b'.repeat(50)}`
    await store.releaseLease('cli', 'object_list', 'a@x.com', '', {
      kind: 'command_failed',
      message: `failed with ${token}`,
      at: T1,
    })
    const got = await store.get('cli', 'object_list', 'a@x.com', '')
    expect(got).toMatchObject({ payload: '["keep"]', readAt: T0, refreshingUntil: null, lastErrorAt: T1 })
    expect(got?.lastErrorMessage).toBe('failed with [redacted]')
  })

  it('marks one key or every key of a scope stale', async () => {
    await store.put(row({ kind: 'object_describe', key: 'Account' }))
    await store.put(row({ kind: 'object_describe', key: 'Contact' }))
    await store.takeLease('cli', 'object_describe', 'a@x.com', 'Lead', T2, T0)
    expect(await store.markStale('cli', 'object_describe', 'a@x.com', 'Account', T1)).toBe(1)
    expect(await store.markStale('cli', 'object_describe', 'a@x.com', null, T2)).toBe(2)
    expect((await store.get('cli', 'object_describe', 'a@x.com', 'Contact'))?.staleAt).toBe(T2)
  })

  it('deletes scopes not in the list for one mode only', async () => {
    await store.put(row({ kind: 'org_list', scope: '' }))
    await store.put(row({ scope: 'a@x.com' }))
    await store.put(row({ scope: 'b@x.com' }))
    await store.put(row({ mode: 'sample', scope: 'b@x.com' }))
    expect(await store.deleteScopesNotIn('cli', ['a@x.com'])).toBe(1)
    expect(await store.get('cli', 'org_list', '', '')).not.toBeNull()
    expect(await store.get('cli', 'object_list', 'a@x.com', '')).not.toBeNull()
    expect(await store.get('cli', 'object_list', 'b@x.com', '')).toBeNull()
    expect(await store.get('sample', 'object_list', 'b@x.com', '')).not.toBeNull()
  })
})
