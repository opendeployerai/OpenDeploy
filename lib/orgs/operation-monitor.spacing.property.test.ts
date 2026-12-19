/**
 * Property 14: Poll spacing.
 *
 * For all generated sequences of monitor tick times and Org_Operations of each
 * polled kind, the gateway status reads for any one operation are separated by
 * at least `POLL_MS[kind]`. This holds when ticks come from two monitor
 * instances that share storage, one after the other, and from a fresh
 * instance standing in for a restart.
 *
 * **Validates: Requirements 6.11, 9.5, 10.7, 11.3**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import type { OrgLifecycleGateway } from './gateway'
import { createOrgOperationMonitor, isDue, POLL_MS, POLLED_KINDS, type PolledKind } from './operation-monitor'

const START = Date.parse('2026-05-04T12:00:00.000Z')

const kindArb = fc.constantFrom(...POLLED_KINDS)

describe('Property 14: Poll spacing', () => {
  it('isDue is true exactly when POLL_MS has passed since lastPolledAt and any backoff has passed', () => {
    fc.assert(
      fc.property(
        kindArb,
        fc.option(fc.integer({ min: -120_000, max: 120_000 }), { nil: null }),
        fc.option(fc.integer({ min: -120_000, max: 120_000 }), { nil: null }),
        fc.integer({ min: -120_000, max: 120_000 }),
        (kind, lastOffset, nextOffset, nowOffset) => {
          const lastPolledAt = lastOffset === null ? null : START + lastOffset
          const nextAttemptAt = nextOffset === null ? null : START + nextOffset
          const now = START + nowOffset
          const due = isDue({ kind, lastPolledAt, nextAttemptAt }, now)
          const spaced = lastPolledAt === null || now - lastPolledAt >= POLL_MS[kind]
          const backedOff = nextAttemptAt === null || now >= nextAttemptAt
          expect(due).toBe(spaced && backedOff)
          // A due operation was never read, or was read at least POLL_MS ago.
          if (due && lastPolledAt !== null) expect(now - lastPolledAt).toBeGreaterThanOrEqual(POLL_MS[kind])
        },
      ),
      { numRuns: 200 },
    )
  })

  it('status reads of one operation are at least POLL_MS[kind] apart across monitor instances and restarts', async () => {
    const tickArb = fc.record({
      // Small steps hit the boundary often; large steps cross whole intervals.
      advance: fc.oneof(fc.integer({ min: 0, max: 3_000 }), fc.integer({ min: 0, max: 70_000 })),
      // 0 and 1: the two long-lived instances. 2: a fresh instance (a restart).
      instance: fc.constantFrom(0, 1, 2),
    })

    await fc.assert(
      fc.asyncProperty(
        fc.array(kindArb, { minLength: 1, maxLength: 6 }),
        fc.array(tickArb, { minLength: 1, maxLength: 40 }),
        fc.array(fc.boolean(), { maxLength: 60 }),
        fc.integer({ min: 0, max: 30_000 }),
        async (kinds, ticks, failPlan, backoff) => {
          let clock = START
          const storage = new MemoryStorage()
          const reads = new Map<string, number[]>()
          let call = 0

          // Counts status reads per jobRef; follows failPlan to throw some reads (backoff path).
          const record = (jobRef: string) => {
            const times = reads.get(jobRef) ?? []
            times.push(clock)
            reads.set(jobRef, times)
            if (failPlan[call++] === true) throw new Error('read failed')
          }
          const gateway = {
            mode: 'sample',
            async readScratchInfo(_devHub: string, jobId: string) {
              record(jobId)
              return { status: 'Creating', errorCode: null, username: null, orgId: null, expirationDate: null }
            },
            async readTestProgress(_org: string, testRunId: string) {
              record(testRunId)
              return { status: 'Processing', completed: 0, enqueued: 1, failed: 0 }
            },
            async readSandboxProcess(_productionOrg: string, name: string) {
              record(name)
              return { name, status: 'Processing', copyProgress: 10, createdDate: '2026-05-04T12:00:00.000Z' }
            },
          } as unknown as OrgLifecycleGateway

          const kindOf = new Map<string, PolledKind>()
          for (const [i, kind] of kinds.entries()) {
            const jobRef = `job-${i}`
            kindOf.set(jobRef, kind)
            const params =
              kind === 'scratch_create' ? { devHub: 'hub@example.com' }
              : kind === 'test_run' ? { org: 'org@example.com' }
              : { productionOrg: 'prod@example.com' }
            await storage.orgOperations.create({
              mode: 'sample',
              kind,
              status: 'running',
              targetKey: `target:${i}`,
              targetLabel: `target ${i}`,
              params,
              jobRef,
              actor: 'user',
            })
          }

          const make = () =>
            createOrgOperationMonitor({
              storage: () => storage,
              gateway: async () => gateway,
              service: () => ({ push: async () => { throw new Error('unused') }, invalidateQuota: () => undefined, invalidateSandboxList: () => undefined }),
              registry: () => ({ listOrgs: async () => { throw new Error('unused') }, save: async () => { throw new Error('unused') } }) as never,
              mode: () => 'sample',
              now: () => clock,
              backoffMs: () => backoff,
              isOwnerAlive: () => false,
              sweepOnStart: false,
              log: () => undefined,
            })
          const monitors = [make(), make()]

          for (const [i, { advance, instance }] of ticks.entries()) {
            if (i > 0) clock += advance
            await (instance === 2 ? make() : monitors[instance]).tick()
          }

          // The first tick reads every operation: none was read before.
          for (const jobRef of kindOf.keys()) expect(reads.get(jobRef)?.[0]).toBe(START)

          for (const [jobRef, times] of reads) {
            const kind = kindOf.get(jobRef) as PolledKind
            for (let j = 1; j < times.length; j++) {
              expect(times[j] - times[j - 1]).toBeGreaterThanOrEqual(POLL_MS[kind])
            }
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})
