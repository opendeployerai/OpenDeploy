// Property-based test for the one-running-deployment-per-target invariant.
// Feature: salesforce-cli-integration, Property 3
//
// **Validates: Requirements 2.7, 10.11**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { SourceChange } from '../deployment-types'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite/index'
import type { DeployOutcome, Deployment, Environment, Storage } from './types'

const ENV_COUNT = 3

type Op =
  | { kind: 'create'; source: number; target: number }
  | { kind: 'saveSelection'; d: number; changeCount: number }
  | { kind: 'queue'; d: number }
  | { kind: 'markRunning'; d: number }
  | { kind: 'finish'; d: number; status: DeployOutcome['status'] }

const envIndex = fc.integer({ min: 0, max: ENV_COUNT - 1 })
const deploymentIndex = fc.nat({ max: 9 })

const opArb: fc.Arbitrary<Op> = fc.oneof(
  // Source and target always differ: target is offset from source by 1 or 2.
  fc
    .tuple(envIndex, fc.integer({ min: 1, max: ENV_COUNT - 1 }))
    .map(([source, offset]) => ({
      kind: 'create' as const,
      source,
      target: (source + offset) % ENV_COUNT,
    })),
  fc.record({
    kind: fc.constant('saveSelection' as const),
    d: deploymentIndex,
    changeCount: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({ kind: fc.constant('queue' as const), d: deploymentIndex }),
  // markRunning is weighted up so targets often have competing queued deployments.
  { arbitrary: fc.record({ kind: fc.constant('markRunning' as const), d: deploymentIndex }), weight: 3 },
  fc.record({
    kind: fc.constant('finish' as const),
    d: deploymentIndex,
    status: fc.constantFrom('succeeded' as const, 'failed' as const, 'canceled' as const),
  }),
)

function change(i: number): SourceChange {
  return {
    id: `ApexClass:Class${i}`,
    type: 'ApexClass',
    name: `Class${i}`,
    modifiedBy: 'Ada',
    lastModified: '2026-01-01T00:00:00.000Z',
    kind: 'changed',
  }
}

function runningByTarget(deployments: Deployment[]): Map<string, string[]> {
  const byTarget = new Map<string, string[]>()
  for (const d of deployments) {
    if (d.status !== 'running') continue
    byTarget.set(d.targetEnvId, [...(byTarget.get(d.targetEnvId) ?? []), d.id])
  }
  return byTarget
}

async function assertAtMostOneRunning(storage: Storage): Promise<Map<string, string[]>> {
  const byTarget = runningByTarget(await storage.deployments.list({ mode: 'cli' }))
  for (const ids of byTarget.values()) expect(ids.length).toBeLessThanOrEqual(1)
  return byTarget
}

async function runSequence(storage: Storage, ops: Op[]): Promise<void> {
  const envs: Environment[] = []
  for (let i = 0; i < ENV_COUNT; i++) {
    envs.push(
      await storage.environments.create({
        username: `user${i}@example.com`,
        alias: null,
        label: `Env ${i}`,
        orgType: 'sandbox',
        instanceUrl: null,
        mode: 'cli',
      }),
    )
  }
  const deploymentIds: string[] = []
  let tick = 0
  const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString()

  for (const op of ops) {
    if (op.kind === 'create') {
      const source = envs[op.source]
      const target = envs[op.target]
      const d = await storage.deployments.create({
        mode: 'cli',
        name: `Deployment ${deploymentIds.length + 1}`,
        sourceEnvId: source.id,
        targetEnvId: target.id,
        sourceUsername: source.username,
        targetUsername: target.username,
        sourceLabel: source.label,
        targetLabel: target.label,
        targetOrgType: target.orgType,
        selectionHash: 'empty',
      })
      deploymentIds.push(d.id)
    } else if (deploymentIds.length > 0) {
      const id = deploymentIds[op.d % deploymentIds.length]
      if (op.kind === 'saveSelection') {
        const changes = Array.from({ length: op.changeCount }, (_, i) => change(i))
        await storage.deployments.saveSelection(id, changes, `hash-${op.changeCount}`)
      } else if (op.kind === 'queue') {
        await storage.deployments.queue(id)
      } else if (op.kind === 'finish') {
        await storage.deployments.finish(id, {
          status: op.status,
          finishedAt: at(),
          steps: [],
          errors: [],
          testFailures: [],
          failureMessage: null,
        })
      } else {
        const before = await storage.deployments.get(id)
        const runningBefore = runningByTarget(await storage.deployments.list({ mode: 'cli' }))
        const other = (runningBefore.get(before!.targetEnvId) ?? []).find((rid) => rid !== id)

        const result = await storage.deployments.markRunning(id, at())

        if (result.ok) {
          expect(before!.status).toBe('queued')
          expect(other).toBeUndefined()
          expect(result.deployment.status).toBe('running')
        } else if (result.reason === 'target_busy') {
          // A refusal names the deployment that is actually running on the target.
          expect(other).toBeDefined()
          expect(result.runningId).toBe(other)
        } else {
          expect(result.reason).toBe('wrong_status')
          expect(before!.status).not.toBe('queued')
        }
        // A queued deployment whose target is busy must be refused as target_busy.
        if (before!.status === 'queued' && other !== undefined) {
          expect(result).toEqual({ ok: false, reason: 'target_busy', runningId: other })
        }
      }
    }
    await assertAtMostOneRunning(storage)
  }
}

const opsArb = fc.array(opArb, { minLength: 1, maxLength: 40 })

describe('Property 3: at most one running deployment per target', () => {
  it('holds for MemoryStorage', async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        await runSequence(new MemoryStorage(), ops)
      }),
      { numRuns: 100 },
    )
  })

  it('holds for SqliteStorage', async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const storage = new SqliteStorage({ path: ':memory:' })
        try {
          await runSequence(storage, ops)
        } finally {
          storage.close()
        }
      }),
      { numRuns: 100 },
    )
  }, 60_000)
})
