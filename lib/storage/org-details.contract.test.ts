// Shared contract suite for the org detail namespace (org-metadata-cache spec,
// migration 8).
//
// Every case runs against MemoryStorage and against SqliteStorage on a
// temporary database file through agent-contract-harness.ts. The store reads
// no clock, so every time is passed in. A last case reopens a SQLite file to
// check that Stored_Copies survive a restart.
//
// Requirements 1.1, 1.3, 1.4, 1.7, 1.8.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend } from './agent-contract-harness'
import { SqliteStorage } from './sqlite'
import type { OrgDetailPut, OrgDetailRow, OrgDetailStore } from './types'

const T0 = '2025-01-01T00:00:00.000Z'
const T1 = '2025-01-01T00:01:00.000Z'
const T2 = '2025-01-01T00:02:00.000Z'
const T3 = '2025-01-01T00:03:00.000Z'

const USER_A = 'a@example.com'
const USER_B = 'b@example.com'

function put(overrides: Partial<OrgDetailPut> = {}): OrgDetailPut {
  return {
    mode: 'cli',
    kind: 'object_list',
    scope: USER_A,
    key: '',
    payload: '["Account"]',
    readAt: T0,
    staleAt: null,
    ...overrides,
  }
}

/** The row `get` returns right after `put(input)`. */
function stored(input: OrgDetailPut): OrgDetailRow {
  return { ...input, refreshingUntil: null, lastErrorAt: null, lastErrorKind: null, lastErrorMessage: null }
}

describe.each(AGENT_BACKEND_NAMES)('%s org detail storage contract', (name) => {
  let backend: AgentBackend
  let store: OrgDetailStore

  beforeEach(() => {
    backend = openAgentBackend(name)
    store = backend.storage.orgDetails
  })

  afterEach(() => backend.dispose())

  // --- put and get (R1.1, R1.3) ------------------------------------------------

  describe('put and get', () => {
    it('returns null for a key never stored', async () => {
      expect(await store.get('cli', 'object_list', USER_A, '')).toBeNull()
    })

    it('reads back exactly what was put, including staleAt', async () => {
      const input = put({ kind: 'object_describe', key: 'Account', payload: '{"name":"Account"}', staleAt: T1 })
      await store.put(input)
      expect(await store.get('cli', 'object_describe', USER_A, 'Account')).toEqual(stored(input))
    })

    it('replaces the row on a second put and clears the lease and last error', async () => {
      await store.put(put())
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T0)).toBe(true)
      await store.releaseLease('cli', 'object_list', USER_A, '', { kind: 'timeout', message: 'slow', at: T1 })
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T1)).toBe(true)

      const next = put({ payload: '["Account","Contact"]', readAt: T2 })
      await store.put(next)
      expect(await store.get('cli', 'object_list', USER_A, '')).toEqual(stored(next))
      // The lease ended with the put.
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T2)).toBe(true)
    })

    it('does not share state with a returned row', async () => {
      await store.put(put())
      const first = await store.get('cli', 'object_list', USER_A, '')
      first!.payload = 'changed'
      expect((await store.get('cli', 'object_list', USER_A, ''))?.payload).toBe('["Account"]')
    })

    it('a failed refresh keeps payload and readAt and records the redacted error (R1.3)', async () => {
      const input = put({ payload: '["Keep"]', staleAt: T1 })
      await store.put(input)
      await store.takeLease('cli', 'object_list', USER_A, '', T3, T0)
      const token = `00D${'A'.repeat(15)}!${'b'.repeat(50)}`
      await store.releaseLease('cli', 'object_list', USER_A, '', {
        kind: 'command_failed',
        message: `sf failed with ${token}`,
        at: T2,
      })
      expect(await store.get('cli', 'object_list', USER_A, '')).toEqual({
        ...stored(input),
        lastErrorAt: T2,
        lastErrorKind: 'command_failed',
        lastErrorMessage: 'sf failed with [redacted]',
      })
    })

    it('releasing without an error keeps a previous error', async () => {
      await store.put(put())
      await store.takeLease('cli', 'object_list', USER_A, '', T3, T0)
      await store.releaseLease('cli', 'object_list', USER_A, '', { kind: 'timeout', message: 'slow', at: T1 })
      await store.takeLease('cli', 'object_list', USER_A, '', T3, T1)
      await store.releaseLease('cli', 'object_list', USER_A, '')
      expect(await store.get('cli', 'object_list', USER_A, '')).toMatchObject({
        refreshingUntil: null,
        lastErrorKind: 'timeout',
        lastErrorAt: T1,
      })
    })
  })

  // --- Lease -----------------------------------------------------------------------

  describe('takeLease', () => {
    it('is taken once on a stored row, shows in refreshingUntil, and is free again after release', async () => {
      await store.put(put())
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T2, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T1)).toBe(false)
      expect((await store.get('cli', 'object_list', USER_A, ''))?.refreshingUntil).toBe(T2)

      await store.releaseLease('cli', 'object_list', USER_A, '')
      expect((await store.get('cli', 'object_list', USER_A, ''))?.refreshingUntil).toBeNull()
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T1)).toBe(true)
    })

    it('expires only once now is past refreshingUntil', async () => {
      await store.put(put())
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T1, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T1)).toBe(false)
      expect(await store.takeLease('cli', 'object_list', USER_A, '', T3, T2)).toBe(true)
      expect((await store.get('cli', 'object_list', USER_A, ''))?.refreshingUntil).toBe(T3)
    })

    it('works on a key with no stored copy without making it visible', async () => {
      expect(await store.takeLease('cli', 'org_list', '', '', T1, T0)).toBe(true)
      expect(await store.takeLease('cli', 'org_list', '', '', T3, T0)).toBe(false)
      expect(await store.get('cli', 'org_list', '', '')).toBeNull()

      // Expired, it can be taken again.
      expect(await store.takeLease('cli', 'org_list', '', '', T3, T2)).toBe(true)

      // Release ends it and still leaves no row.
      await store.releaseLease('cli', 'org_list', '', '', { kind: 'timeout', message: 'slow', at: T2 })
      expect(await store.get('cli', 'org_list', '', '')).toBeNull()
      expect(await store.takeLease('cli', 'org_list', '', '', T1, T0)).toBe(true)

      // A put ends it and stores the row with no lease.
      const input = put({ kind: 'org_list', scope: '', payload: '[]' })
      await store.put(input)
      expect(await store.get('cli', 'org_list', '', '')).toEqual(stored(input))
      expect(await store.takeLease('cli', 'org_list', '', '', T1, T0)).toBe(true)
    })

    it('holds per key: another key, scope, kind, or mode is not blocked', async () => {
      expect(await store.takeLease('cli', 'object_describe', USER_A, 'Account', T3, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_describe', USER_A, 'Contact', T3, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_describe', USER_B, 'Account', T3, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_list', USER_A, 'Account', T3, T0)).toBe(true)
      expect(await store.takeLease('sample', 'object_describe', USER_A, 'Account', T3, T0)).toBe(true)
      expect(await store.takeLease('cli', 'object_describe', USER_A, 'Account', T3, T0)).toBe(false)
    })

    it('releasing a key with no lease and no row does nothing', async () => {
      await store.releaseLease('cli', 'org_list', '', '')
      await store.releaseLease('cli', 'org_list', '', '', { kind: 'timeout', message: 'slow', at: T0 })
      expect(await store.get('cli', 'org_list', '', '')).toBeNull()
    })
  })

  // --- markStale -------------------------------------------------------------------

  describe('markStale', () => {
    it('marks one key, leaving the others and their payloads alone', async () => {
      const account = put({ kind: 'object_describe', key: 'Account' })
      const contact = put({ kind: 'object_describe', key: 'Contact' })
      await store.put(account)
      await store.put(contact)

      expect(await store.markStale('cli', 'object_describe', USER_A, 'Account', T1)).toBe(1)
      expect(await store.get('cli', 'object_describe', USER_A, 'Account')).toEqual({ ...stored(account), staleAt: T1 })
      expect(await store.get('cli', 'object_describe', USER_A, 'Contact')).toEqual(stored(contact))
    })

    it('with a null key marks every row of the mode, kind, and scope only', async () => {
      await store.put(put({ kind: 'object_describe', key: 'Account' }))
      await store.put(put({ kind: 'object_describe', key: 'Contact' }))
      await store.put(put({ kind: 'object_describe', scope: USER_B, key: 'Account' }))
      await store.put(put({ kind: 'object_list' }))
      await store.put(put({ mode: 'sample', kind: 'object_describe', key: 'Account' }))
      // A lease on a key with no copy is not a row to mark.
      await store.takeLease('cli', 'object_describe', USER_A, 'Lead', T3, T0)

      expect(await store.markStale('cli', 'object_describe', USER_A, null, T2)).toBe(2)
      expect((await store.get('cli', 'object_describe', USER_A, 'Account'))?.staleAt).toBe(T2)
      expect((await store.get('cli', 'object_describe', USER_A, 'Contact'))?.staleAt).toBe(T2)
      expect((await store.get('cli', 'object_describe', USER_B, 'Account'))?.staleAt).toBeNull()
      expect((await store.get('cli', 'object_list', USER_A, ''))?.staleAt).toBeNull()
      expect((await store.get('sample', 'object_describe', USER_A, 'Account'))?.staleAt).toBeNull()
      expect(await store.get('cli', 'object_describe', USER_A, 'Lead')).toBeNull()
    })

    it('returns 0 for a key with no stored copy', async () => {
      expect(await store.markStale('cli', 'object_describe', USER_A, 'Account', T1)).toBe(0)
      expect(await store.markStale('cli', 'object_describe', USER_A, null, T1)).toBe(0)
      expect(await store.get('cli', 'object_describe', USER_A, 'Account')).toBeNull()
    })

    it('a later put clears the mark when the caller passes staleAt null', async () => {
      await store.put(put())
      await store.markStale('cli', 'object_list', USER_A, '', T1)
      await store.put(put({ readAt: T2 }))
      expect((await store.get('cli', 'object_list', USER_A, ''))?.staleAt).toBeNull()
    })
  })

  // --- deleteScopesNotIn (R1.7) ------------------------------------------------------

  describe('deleteScopesNotIn', () => {
    it('deletes every kind of a removed org, keeping kept orgs and unscoped rows', async () => {
      await store.put(put({ kind: 'org_list', scope: '' }))
      await store.put(put({ scope: USER_A }))
      await store.put(put({ scope: USER_B }))
      await store.put(put({ scope: USER_B, kind: 'object_describe', key: 'Account' }))
      await store.put(put({ scope: USER_B, kind: 'change_listing', key: '7' }))

      expect(await store.deleteScopesNotIn('cli', [USER_A])).toBe(3)
      expect(await store.get('cli', 'org_list', '', '')).not.toBeNull()
      expect(await store.get('cli', 'object_list', USER_A, '')).not.toBeNull()
      expect(await store.get('cli', 'object_list', USER_B, '')).toBeNull()
      expect(await store.get('cli', 'object_describe', USER_B, 'Account')).toBeNull()
      expect(await store.get('cli', 'change_listing', USER_B, '7')).toBeNull()

      expect(await store.deleteScopesNotIn('cli', [USER_A])).toBe(0)
    })

    it('with no usernames deletes every scoped row of the mode', async () => {
      await store.put(put({ kind: 'org_list', scope: '' }))
      await store.put(put({ scope: USER_A }))
      await store.put(put({ scope: USER_B }))
      expect(await store.deleteScopesNotIn('cli', [])).toBe(2)
      expect(await store.get('cli', 'org_list', '', '')).not.toBeNull()
    })

    it('leaves the other mode untouched', async () => {
      await store.put(put({ mode: 'sample', scope: USER_B }))
      await store.put(put({ mode: 'cli', scope: USER_B }))
      expect(await store.deleteScopesNotIn('cli', [USER_A])).toBe(1)
      expect(await store.get('sample', 'object_list', USER_B, '')).not.toBeNull()
      expect(await store.deleteScopesNotIn('sample', [USER_B])).toBe(0)
    })
  })

  // --- Mode separation (R1.8) ----------------------------------------------------------

  describe('mode separation', () => {
    it('keeps sample and cli copies of the same kind, scope, and key apart', async () => {
      const cli = put({ mode: 'cli', payload: '["Cli"]' })
      const sample = put({ mode: 'sample', payload: '["Sample"]', readAt: T1 })
      await store.put(cli)
      expect(await store.get('sample', 'object_list', USER_A, '')).toBeNull()
      await store.put(sample)

      expect(await store.get('cli', 'object_list', USER_A, '')).toEqual(stored(cli))
      expect(await store.get('sample', 'object_list', USER_A, '')).toEqual(stored(sample))

      // Leases, errors, and stale marks stay in their mode.
      expect(await store.takeLease('sample', 'object_list', USER_A, '', T3, T0)).toBe(true)
      await store.releaseLease('sample', 'object_list', USER_A, '', { kind: 'timeout', message: 'slow', at: T2 })
      expect(await store.markStale('sample', 'object_list', USER_A, '', T2)).toBe(1)
      expect(await store.get('cli', 'object_list', USER_A, '')).toEqual(stored(cli))
    })
  })
})

// --- Restart (R1.4) ---------------------------------------------------------------

describe('SqliteStorage org details across a restart', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'opendeploy-orgdetails-reopen-'))
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('a reopened database file keeps its stored copies, marks, and errors', async () => {
    const path = join(dir, 'opendeploy.db')
    const list = put({ kind: 'org_list', scope: '', payload: '[{"username":"a@example.com"}]' })
    const account = put({ kind: 'object_describe', key: 'Account', payload: '{"name":"Account"}' })
    const sample = put({ mode: 'sample', payload: '["Sample"]' })

    const first = new SqliteStorage({ path })
    try {
      await first.orgDetails.put(list)
      await first.orgDetails.put(account)
      await first.orgDetails.put(sample)
      await first.orgDetails.markStale('cli', 'object_describe', USER_A, 'Account', T1)
      await first.orgDetails.takeLease('cli', 'object_describe', USER_A, 'Account', T3, T0)
      await first.orgDetails.releaseLease('cli', 'object_describe', USER_A, 'Account', {
        kind: 'timeout',
        message: 'slow',
        at: T2,
      })
    } finally {
      first.close()
    }

    const reopened = new SqliteStorage({ path })
    try {
      expect(await reopened.orgDetails.get('cli', 'org_list', '', '')).toEqual(stored(list))
      expect(await reopened.orgDetails.get('cli', 'object_describe', USER_A, 'Account')).toEqual({
        ...stored(account),
        staleAt: T1,
        lastErrorAt: T2,
        lastErrorKind: 'timeout',
        lastErrorMessage: 'slow',
      })
      expect(await reopened.orgDetails.get('sample', 'object_list', USER_A, '')).toEqual(stored(sample))
      expect(await reopened.orgDetails.get('cli', 'object_list', USER_A, '')).toBeNull()
    } finally {
      reopened.close()
    }
  })
})
