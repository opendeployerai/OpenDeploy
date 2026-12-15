// Property 21: Operations newest first.
// For all generated sets of Org_Operations with arbitrary start times,
// `orgOperations.list(mode)` returns them ordered by `started_at` descending,
// with ties broken by id descending, in both storage implementations.
//
// **Validates: Requirements 12.3**

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import {
  ORG_OPERATION_KINDS,
  type NewOrgOperation,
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
      const dir = mkdtempSync(join(tmpdir(), 'opendeploy-orgops-order-'))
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

type Spec = { id: string; offsetSeconds: number; mode: OrgSourceMode; status: OrgOperationStatus; kindIndex: number }

// Ids mix case and length so binary (code unit) order differs from locale
// order and prefixes of other ids occur. Start times come from a small range
// so ties on started_at are common.
const idArb = fc
  .array(fc.constantFrom('a', 'b', 'B', 'z', 'Z', '0', '9', '-'), { minLength: 1, maxLength: 4 })
  .map((chars) => `op-${chars.join('')}`)

const specsArb = fc
  .uniqueArray(idArb, { minLength: 0, maxLength: 25 })
  .chain((ids) =>
    fc.tuple(
      ...ids.map((id) =>
        fc.record({
          id: fc.constant(id),
          offsetSeconds: fc.integer({ min: 0, max: 5 }),
          mode: fc.constantFrom(...MODES),
          status: fc.constantFrom(...STATUSES),
          kindIndex: fc.nat({ max: ORG_OPERATION_KINDS.length - 1 }),
        }),
      ),
    ),
  )
  .map((specs): Spec[] => specs)

/** Independent oracle: started_at descending, then id descending, by code units. */
function expectedOrder(rows: Array<{ id: string; startedAt: string }>): string[] {
  return [...rows]
    .sort((a, b) => {
      if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? 1 : -1
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
    })
    .map((row) => row.id)
}

describe.each(IMPLEMENTATIONS)('%s orgOperations.list ordering (Property 21)', (_name, make) => {
  it('lists operations newest first, ties broken by id descending', async () => {
    await fc.assert(
      fc.asyncProperty(specsArb, async (specs) => {
        // Each create calls now() for started_at and newId() for the id; the
        // test sets both just before the call. Other internal calls fall back.
        let nextTime = BASE
        let nextId: string | null = null
        let fallback = 0
        const harness = make({
          now: () => new Date(nextTime),
          newId: () => {
            const id = nextId ?? `fallback-${++fallback}`
            nextId = null
            return id
          },
        })
        try {
          const created: Array<{ id: string; startedAt: string; mode: OrgSourceMode }> = []
          for (const [index, spec] of specs.entries()) {
            nextTime = BASE + spec.offsetSeconds * 1000
            nextId = spec.id
            const input: NewOrgOperation = {
              mode: spec.mode,
              kind: ORG_OPERATION_KINDS[spec.kindIndex],
              // Unique targets so the one-active-per-target rule never fires.
              targetKey: `alias:target-${index}`,
              targetLabel: `target-${index}`,
              params: {},
              actor: 'user',
              status: spec.status,
            }
            const op = await harness.storage.orgOperations.create(input)
            expect(op.id).toBe(spec.id)
            created.push({ id: op.id, startedAt: op.startedAt, mode: spec.mode })
          }

          for (const mode of MODES) {
            const listed = await harness.storage.orgOperations.list(mode)
            expect(listed.every((op) => op.mode === mode)).toBe(true)
            expect(listed.map((op) => op.id)).toEqual(expectedOrder(created.filter((op) => op.mode === mode)))
          }
        } finally {
          harness.dispose()
        }
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
