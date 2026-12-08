// Feature: local-projects-and-version-control, Property 22
// At most one active promotion per project.
// **Validates: Requirements 14.11**
//
// Random sequences of `promotions.create` and `promotions.setState` over two
// projects run against MemoryStorage and SqliteStorage(':memory:') and are
// compared with a model: a create (or a move into an active state) is rejected
// with `promotion_active` while another promotion of the same project is
// active, and succeeds otherwise. After every step each project has at most one
// promotion outside INACTIVE_PROMOTION_STATES, the stored states equal the
// model, and the other project is unaffected.
//
// This stays at the storage level on purpose: PromotionRunner.start needs a real
// git repository, which is too slow for 100+ runs. The runner's "already
// running" rejection is covered by promotion-runner.test.ts.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StorageConstraintError } from '@/lib/storage/errors'
import { MemoryStorage } from '@/lib/storage/memory'
import { SqliteStorage } from '@/lib/storage/sqlite'
import type { Storage } from '@/lib/storage/types'
import { INACTIVE_PROMOTION_STATES, PROMOTION_STATES, type PromotionState } from './types'

type Op =
  | { kind: 'create'; project: number }
  | { kind: 'setState'; project: number; pick: number; state: PromotionState }

const project = fc.integer({ min: 0, max: 1 })
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('create' as const), project }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('setState' as const),
      project,
      pick: fc.nat(20),
      state: fc.constantFrom(...PROMOTION_STATES),
    }),
  },
)
const ops = fc.array(op, { minLength: 1, maxLength: 25 })

const isActive = (s: PromotionState) => !INACTIVE_PROMOTION_STATES.includes(s)

const factories: [string, () => Storage & { close?: () => void }][] = [
  ['MemoryStorage', () => new MemoryStorage()],
  ['SqliteStorage', () => new SqliteStorage({ path: ':memory:' })],
]

async function setup(storage: Storage) {
  const ids: string[] = []
  const stages: { source: string; dest: string }[] = []
  for (const label of ['A', 'B']) {
    const p = await storage.projects.create({
      mode: 'cli',
      label,
      root: `/work/${label}`,
      defaultPackageDir: 'force-app',
    })
    const pipeline = await storage.pipelines.save({
      projectId: p.id,
      mainBranch: 'main',
      stages: [
        { environmentId: 'env-int', envBranch: 'int' },
        { environmentId: 'env-uat', envBranch: 'uat' },
      ],
    })
    ids.push(p.id)
    stages.push({ source: pipeline.stages[0].id, dest: pipeline.stages[1].id })
  }
  return { ids, stages }
}

describe('Property 22: At most one active promotion per project', () => {
  for (const [name, make] of factories) {
    it(`${name}: create and setState keep at most one active promotion per project`, async () => {
      await fc.assert(
        fc.asyncProperty(ops, async (sequence) => {
          const storage = make()
          try {
            const { ids, stages } = await setup(storage)
            // Model: promotion states per project, in creation order.
            const model: { id: string; state: PromotionState }[][] = [[], []]

            for (const step of sequence) {
              const p = step.project
              const others = (exceptId: string | null) =>
                model[p].some((m) => m.id !== exceptId && isActive(m.state))

              if (step.kind === 'create') {
                const blocked = others(null)
                const attempt = storage.promotions.create({
                  projectId: ids[p],
                  sourceStageId: stages[p].source,
                  destStageId: stages[p].dest,
                  storyIds: ['US-0001'],
                  isBackPromotion: false,
                  destEnvBranch: 'uat',
                })
                if (blocked) {
                  await expect(attempt).rejects.toMatchObject({ constraint: 'promotion_active' })
                  await expect(attempt).rejects.toBeInstanceOf(StorageConstraintError)
                } else {
                  const created = await attempt
                  model[p].push({ id: created.id, state: created.state })
                }
              } else if (model[p].length > 0) {
                const target = model[p][step.pick % model[p].length]
                const blocked = isActive(step.state) && others(target.id)
                const attempt = storage.promotions.setState(ids[p], target.id, step.state)
                if (blocked) {
                  await expect(attempt).rejects.toMatchObject({ constraint: 'promotion_active' })
                } else {
                  await attempt
                  target.state = step.state
                }
              }

              // Invariant over stored data, for both projects.
              for (let i = 0; i < 2; i++) {
                const stored = await storage.promotions.list(ids[i])
                expect(stored.filter((s) => isActive(s.state)).length).toBeLessThanOrEqual(1)
                expect(stored.map((s) => [s.id, s.state])).toEqual(model[i].map((m) => [m.id, m.state]))
              }
              const active = await storage.promotions.listActive()
              expect(active.length).toBe(model.flat().filter((m) => isActive(m.state)).length)
            }
          } finally {
            storage.close?.()
          }
        }),
        { numRuns: 100 },
      )
    }, 60_000)
  }
})
