// Property 24: Mode isolation.
// For all generated Org_Operations, Managed_Scratch_Orgs, and Dev Hub
// designations written in both `cli` and `sample` modes, every list and get
// in mode `m` returns only records written in mode `m`, and returns all of
// them, in both storage implementations.
//
// **Validates: Requirements 15.3**

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StorageConstraintError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import {
  ORG_OPERATION_KINDS,
  type OrgOperationStatus,
  type OrgSourceMode,
  type Storage,
} from './types'

type Harness = { storage: Storage; dispose: () => void }
type Options = { now: () => Date; newId: () => string }

const IMPLEMENTATIONS: Array<[string, (options: Options) => Harness]> = [
  ['MemoryStorage', (options) => ({ storage: new MemoryStorage(options), dispose: () => {} })],
  [
    'SqliteStorage',
    (options) => {
      const dir = mkdtempSync(join(tmpdir(), 'opendeploy-orglife-mode-'))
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

const BASE = Date.parse('2025-01-01T00:00:00.000Z')
const MODES: OrgSourceMode[] = ['cli', 'sample']
const STATUSES: OrgOperationStatus[] = ['pending', 'running', 'succeeded', 'failed', 'canceled']
const ACTIVE: OrgOperationStatus[] = ['pending', 'running']

// Small pools so the same username or target key is written in both modes.
const modeArb = fc.constantFrom(...MODES)
const userArb = fc.constantFrom('a@example.com', 'b@example.com', 'c@example.com')
const hubArb = fc.constantFrom('hub1@example.com', 'hub2@example.com')
const targetArb = fc.constantFrom('alias:feat', 'alias:qa', 'org:a@example.com')

type Action =
  | { type: 'hubSet'; mode: OrgSourceMode; username: string }
  | { type: 'hubClear'; mode: OrgSourceMode }
  | { type: 'scratchCreate'; mode: OrgSourceMode; username: string }
  | { type: 'scratchDelete'; mode: OrgSourceMode; username: string }
  | { type: 'opCreate'; mode: OrgSourceMode; targetKey: string; status: OrgOperationStatus; kindIndex: number }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ type: fc.constant('hubSet' as const), mode: modeArb, username: hubArb }),
  fc.record({ type: fc.constant('hubClear' as const), mode: modeArb }),
  fc.record({ type: fc.constant('scratchCreate' as const), mode: modeArb, username: userArb }),
  fc.record({ type: fc.constant('scratchDelete' as const), mode: modeArb, username: userArb }),
  fc.record({
    type: fc.constant('opCreate' as const),
    mode: modeArb,
    targetKey: targetArb,
    status: fc.constantFrom(...STATUSES),
    kindIndex: fc.nat({ max: ORG_OPERATION_KINDS.length - 1 }),
  }),
)

/** What the test expects each mode to hold. */
type ModeModel = {
  hub: string | null
  scratch: Map<string, { id: string; deletedAt: string | null }>
  ops: Map<string, { targetKey: string; status: OrgOperationStatus }>
}

function emptyModel(): Record<OrgSourceMode, ModeModel> {
  return {
    cli: { hub: null, scratch: new Map(), ops: new Map() },
    sample: { hub: null, scratch: new Map(), ops: new Map() },
  }
}

const sorted = (values: Iterable<string>) => [...values].sort()

describe.each(IMPLEMENTATIONS)('%s org lifecycle mode isolation (Property 24)', (_name, make) => {
  it('returns, per mode, exactly the records written in that mode', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 0, maxLength: 30 }), async (actions) => {
        let clock = BASE
        let n = 0
        const harness = make({
          now: () => new Date((clock += 1000)),
          newId: () => `id-${String(++n).padStart(4, '0')}`,
        })
        const { storage } = harness
        const model = emptyModel()
        try {
          for (const [index, action] of actions.entries()) {
            const m = model[action.mode]
            switch (action.type) {
              case 'hubSet':
                await storage.devHubs.set(action.mode, action.username)
                m.hub = action.username
                break
              case 'hubClear':
                await storage.devHubs.clear(action.mode)
                m.hub = null
                break
              case 'scratchCreate': {
                const write = storage.managedScratchOrgs.create({
                  mode: action.mode,
                  username: action.username,
                  orgId: `00D${String(index).padStart(15, '0')}`,
                  alias: null,
                  devHubUsername: 'hub1@example.com',
                  expirationDate: '2025-01-08',
                  operationId: null,
                })
                if (m.scratch.has(action.username)) {
                  // Duplicate in the same mode only; the other mode never conflicts.
                  const error = await write.catch((e: unknown) => e)
                  expect(error).toBeInstanceOf(StorageConstraintError)
                } else {
                  const row = await write
                  expect(row.mode).toBe(action.mode)
                  m.scratch.set(action.username, { id: row.id, deletedAt: null })
                }
                break
              }
              case 'scratchDelete': {
                const at = new Date(BASE + index * 60_000).toISOString()
                await storage.managedScratchOrgs.markDeleted(action.mode, action.username, at)
                const row = m.scratch.get(action.username)
                if (row && row.deletedAt === null) row.deletedAt = at
                break
              }
              case 'opCreate': {
                const write = storage.orgOperations.create({
                  mode: action.mode,
                  kind: ORG_OPERATION_KINDS[action.kindIndex],
                  targetKey: action.targetKey,
                  targetLabel: action.targetKey,
                  params: {},
                  actor: 'user',
                  status: action.status,
                })
                // The one-active-per-target rule applies within a mode only.
                const busy =
                  ACTIVE.includes(action.status) &&
                  [...m.ops.values()].some((op) => op.targetKey === action.targetKey && ACTIVE.includes(op.status))
                if (busy) {
                  const error = await write.catch((e: unknown) => e)
                  expect(error).toBeInstanceOf(StorageConstraintError)
                  expect((error as StorageConstraintError).constraint).toBe('org_operation_target_busy')
                } else {
                  const op = await write
                  expect(op.mode).toBe(action.mode)
                  m.ops.set(op.id, { targetKey: action.targetKey, status: action.status })
                }
                break
              }
            }
          }

          for (const mode of MODES) {
            const m = model[mode]

            expect((await storage.devHubs.get(mode))?.username ?? null).toBe(m.hub)

            const scratch = await storage.managedScratchOrgs.list(mode)
            expect(scratch.every((row) => row.mode === mode)).toBe(true)
            expect(sorted(scratch.map((row) => row.id))).toEqual(sorted([...m.scratch.values()].map((r) => r.id)))
            for (const row of scratch) {
              expect(row.deletedAt).toBe(m.scratch.get(row.username)?.deletedAt)
            }

            const ops = await storage.orgOperations.list(mode)
            expect(ops.every((op) => op.mode === mode)).toBe(true)
            expect(sorted(ops.map((op) => op.id))).toEqual(sorted(m.ops.keys()))

            const active = await storage.orgOperations.listActive(mode)
            expect(active.every((op) => op.mode === mode)).toBe(true)
            expect(sorted(active.map((op) => op.id))).toEqual(
              sorted([...m.ops].filter(([, op]) => ACTIVE.includes(op.status)).map(([id]) => id)),
            )

            for (const id of m.ops.keys()) {
              expect((await storage.orgOperations.get(id))?.mode).toBe(mode)
            }
          }
        } finally {
          harness.dispose()
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
