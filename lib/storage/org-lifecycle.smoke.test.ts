// Smoke tests for the org lifecycle namespaces (migration 6) on both
// backends. The full contract suite lives in storage.contract.test.ts.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StorageConstraintError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { NewOrgOperation, Storage } from './types'

type Harness = { storage: Storage; dispose: () => void }
type Options = { now: () => Date; newId: () => string }

const IMPLEMENTATIONS: Array<[string, (options: Options) => Harness]> = [
  ['MemoryStorage', (options) => ({ storage: new MemoryStorage(options), dispose: () => {} })],
  [
    'SqliteStorage',
    (options) => {
      const dir = mkdtempSync(join(tmpdir(), 'opendeploy-orglife-'))
      const storage = new SqliteStorage({ path: join(dir, 'opendeploy.db'), ...options })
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

const START = Date.parse('2025-01-01T00:00:00.000Z')

function op(targetKey: string, extra: Partial<NewOrgOperation> = {}): NewOrgOperation {
  return {
    mode: 'cli',
    kind: 'scratch_create',
    targetKey,
    targetLabel: targetKey,
    params: { durationDays: 7 },
    actor: 'user',
    ...extra,
  }
}

describe.each(IMPLEMENTATIONS)('%s org lifecycle', (_name, make) => {
  let harness: Harness
  let storage: Storage
  let clock: number

  beforeEach(() => {
    clock = START
    let n = 0
    harness = make({
      now: () => new Date((clock += 1000)),
      newId: () => `id-${String(++n).padStart(4, '0')}`,
    })
    storage = harness.storage
  })

  afterEach(() => harness.dispose())

  it('keeps one Dev Hub designation per mode and clears it without touching scratch orgs', async () => {
    await storage.devHubs.set('cli', 'hub@cli.example')
    await storage.devHubs.set('sample', 'hub@sample.example')
    await storage.managedScratchOrgs.create({
      mode: 'cli',
      username: 'test-1@example.com',
      orgId: '00D000000000001AAA',
      alias: 'feat',
      devHubUsername: 'hub@cli.example',
      expirationDate: '2025-01-08',
      operationId: null,
    })
    await storage.devHubs.clear('cli')
    expect(await storage.devHubs.get('cli')).toBeNull()
    expect((await storage.devHubs.get('sample'))?.username).toBe('hub@sample.example')
    expect(await storage.managedScratchOrgs.list('cli')).toHaveLength(1)
    await storage.managedScratchOrgs.markDeleted('cli', 'test-1@example.com', '2025-01-02T00:00:00.000Z')
    expect((await storage.managedScratchOrgs.list('cli'))[0].deletedAt).toBe('2025-01-02T00:00:00.000Z')
  })

  it('allows one active operation per target and sets finishedAt on a final status', async () => {
    const first = await storage.orgOperations.create(op('alias:feat'))
    expect(first).toMatchObject({ status: 'pending', finishedAt: null, pollFailures: 0, relatedKeys: [] })

    const busy = await storage.orgOperations.create(op('alias:feat')).catch((e: unknown) => e)
    expect(busy).toBeInstanceOf(StorageConstraintError)
    expect((busy as StorageConstraintError).constraint).toBe('org_operation_target_busy')

    // Another mode does not conflict.
    await storage.orgOperations.create(op('alias:feat', { mode: 'sample' }))

    const running = await storage.orgOperations.update(first.id, { status: 'running', jobRef: '2SR000000000001' })
    expect(running.finishedAt).toBeNull()
    const done = await storage.orgOperations.update(first.id, { status: 'succeeded', result: { ok: true } })
    expect(done.finishedAt).not.toBeNull()
    expect(done.result).toEqual({ ok: true })

    const second = await storage.orgOperations.create(op('alias:feat'))
    expect((await storage.orgOperations.list('cli')).map((o) => o.id)).toEqual([second.id, first.id])
    expect((await storage.orgOperations.listActive('cli')).map((o) => o.id)).toEqual([second.id])
    expect(await storage.orgOperations.listActive()).toHaveLength(2)
  })

  it('publishes org_operation changes on the change feed', async () => {
    const before = await storage.changeFeed.currentSeq()
    const created = await storage.orgOperations.create(op('org:a@example.com', { kind: 'test_run' }))
    await storage.orgOperations.update(created.id, { status: 'running' })
    const changes = await storage.changeFeed.since(before)
    expect(changes).toEqual([{ entity: 'org_operation', entityId: created.id, seq: before + 2 }])
  })
})
