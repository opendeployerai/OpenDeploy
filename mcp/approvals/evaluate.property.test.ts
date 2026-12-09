// Property 19: `evaluate` marks a pending approval expired or invalidated
// exactly when its clock or its binding says so, and leaves it pending
// otherwise.
//
// **Validates: Requirements 7.12, 7.13**
//
// A pending request is stored directly on MemoryStorage with a random binding
// (deployment or promotion). The live binding the service re-captures comes
// from a scripted capture: any subset of the bound values changed (selection,
// validation job id or no current validation, target id or label, test level,
// Promotion_Branch head), the deployment removed, or the project or branch
// unreadable. The clock is placed below, at, and past the 24-hour boundary.
// An independent oracle gives the expected status and invalidation field; a
// second read with a different live state and a later clock must not change a
// final status or write another audit entry.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../../lib/storage/memory'
import type { TestLevel } from '../../lib/storage/types'
import {
  bindingHash,
  type ApprovalBinding,
  type ApprovalInvalidation,
  type BindingCapture,
  type CaptureBindingResult,
} from './binding'
import { APPROVAL_TTL_MS, createApprovalService, type ApprovalRunner, type ApprovalService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const HOUR = 60 * 60 * 1000
const TEST_LEVELS: TestLevel[] = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']

/** Which live values differ from the stored binding, and what cannot be read. */
type Delta = {
  selection: boolean
  validation: 'same' | 'new_job' | 'missing'
  targetId: boolean
  targetLabel: boolean
  testLevel: boolean
  branch: boolean
  gone: boolean
  projectUnreadable: boolean
  branchUnreadable: boolean
}

type Expected = { status: 'pending' | 'expired' | 'invalidated'; invalidatedBy: ApprovalInvalidation | null }

const bindingArb: fc.Arbitrary<ApprovalBinding> = fc
  .record({
    deploymentId: fc.uuid(),
    selection: fc.constantFrom('a', 'b', 'c'),
    validationId: fc.constantFrom('0Af000000000001', '0Af000000000002', '0Af0000000000AB'),
    targetEnvironmentId: fc.uuid(),
    targetLabel: fc.constantFrom('Prod', 'Production', 'Prod EU', 'prod'),
    testLevel: fc.constantFrom(...TEST_LEVELS),
    promotion: fc.option(
      fc.record({
        projectId: fc.constantFrom('proj1', 'proj2'),
        promotionId: fc.constantFrom('P0001', 'P0042'),
        branchCommit: fc.constantFrom('1', '2', '3').map((c) => c.repeat(40)),
      }),
      { nil: undefined },
    ),
  })
  .map(({ selection, promotion, ...rest }) => ({
    ...rest,
    selectionHash: selection.repeat(64),
    ...(promotion ? { promotion } : {}),
  }))

const deltaArb: fc.Arbitrary<Delta> = fc.record({
  selection: fc.boolean(),
  validation: fc.constantFrom('same' as const, 'new_job' as const, 'missing' as const),
  targetId: fc.boolean(),
  targetLabel: fc.boolean(),
  testLevel: fc.boolean(),
  branch: fc.boolean(),
  // Rarer, so the field-change cases are well covered.
  gone: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
  projectUnreadable: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
  branchUnreadable: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
})

/** An unchanged binding: the "leave it pending" case must be generated often too. */
const noDelta: Delta = {
  selection: false,
  validation: 'same',
  targetId: false,
  targetLabel: false,
  testLevel: false,
  branch: false,
  gone: false,
  projectUnreadable: false,
  branchUnreadable: false,
}
const anyDeltaArb = fc.oneof({ weight: 3, arbitrary: deltaArb }, { weight: 1, arbitrary: fc.constant(noDelta) })

/** Milliseconds after the request: well inside 24 h, around the boundary, and past it. */
const offsetArb = fc.oneof(
  fc.integer({ min: 0, max: APPROVAL_TTL_MS - 1 }),
  fc.integer({ min: APPROVAL_TTL_MS - 2 * HOUR, max: APPROVAL_TTL_MS + 2 * HOUR }),
  fc.constantFrom(APPROVAL_TTL_MS - 1, APPROVAL_TTL_MS, APPROVAL_TTL_MS + 1),
)

const otherChar = (hash: string) => (hash[0] === 'f' ? 'e' : 'f').repeat(hash.length)
const otherTestLevel = (level: TestLevel) => TEST_LEVELS[(TEST_LEVELS.indexOf(level) + 1) % TEST_LEVELS.length]

/** The capture result the service sees for `stored` under `delta`, in the real capture's read order. */
function liveCapture(stored: ApprovalBinding, delta: Delta): CaptureBindingResult {
  if (delta.gone) return { ok: false, reason: 'not_found', what: 'deployment' }
  if (delta.projectUnreadable) return { ok: false, reason: 'project_unavailable' }
  if (stored.promotion && delta.branchUnreadable) return { ok: false, reason: 'branch_unavailable' }
  const promotion = stored.promotion
    ? { ...stored.promotion, branchCommit: delta.branch ? otherChar(stored.promotion.branchCommit) : stored.promotion.branchCommit }
    : undefined
  const live = {
    deploymentId: stored.deploymentId,
    selectionHash: delta.selection ? otherChar(stored.selectionHash) : stored.selectionHash,
    targetEnvironmentId: delta.targetId ? `${stored.targetEnvironmentId}-moved` : stored.targetEnvironmentId,
    targetLabel: delta.targetLabel ? `${stored.targetLabel} 2` : stored.targetLabel,
    ...(promotion ? { promotion } : {}),
  }
  if (delta.validation === 'missing') return { ok: false, reason: 'validation_required', live }
  return {
    ok: true,
    binding: {
      ...live,
      validationId: delta.validation === 'new_job' ? `${stored.validationId}X` : stored.validationId,
      testLevel: delta.testLevel ? otherTestLevel(stored.testLevel) : stored.testLevel,
    },
  }
}

/** Independent statement of R7.12 and R7.13: expiry first, then the fixed check order. */
function oracle(stored: ApprovalBinding, delta: Delta, offsetMs: number): Expected {
  if (offsetMs >= APPROVAL_TTL_MS) return { status: 'expired', invalidatedBy: null }
  if (delta.gone) return { status: 'invalidated', invalidatedBy: 'deployment_gone' }
  const isPromotion = stored.promotion !== undefined
  // The live values cannot be read right now: nothing can be shown to differ.
  if (delta.projectUnreadable || (isPromotion && delta.branchUnreadable)) return { status: 'pending', invalidatedBy: null }
  const order: [boolean, ApprovalInvalidation][] = [
    [delta.selection, 'selection'],
    [delta.validation !== 'same', 'validation'],
    [delta.targetId || delta.targetLabel, 'target'],
    [delta.testLevel, 'test_level'],
    [isPromotion && delta.branch, 'branch_commit'],
  ]
  const first = order.find(([changed]) => changed)
  return first ? { status: 'invalidated', invalidatedBy: first[1] } : { status: 'pending', invalidatedBy: null }
}

const unusedRunner: ApprovalRunner = {
  startDeployment: async () => {
    throw new Error('not used')
  },
  confirmPromotion: async () => {
    throw new Error('not used')
  },
  failRun: async () => {
    throw new Error('not used')
  },
}

type World = {
  storage: MemoryStorage
  clock: { ms: number }
  live: { result: CaptureBindingResult }
  service: ApprovalService
}

function world(): World {
  const clock = { ms: START }
  const storage = new MemoryStorage({ now: () => new Date(clock.ms) })
  const live = { result: { ok: false, reason: 'project_unavailable' } as CaptureBindingResult }
  const capture: BindingCapture = { captureBinding: async () => live.result }
  const service = createApprovalService({ storage: () => storage, now: () => clock.ms, capture, runner: unusedRunner })
  return { storage, clock, live, service }
}

async function settledEntries(w: World, id: string) {
  const { items } = await w.storage.agentAudit.list({ kind: 'approval', limit: 50 })
  return items.filter((e) => e.approvalId === id && (e.approvalEvent === 'expired' || e.approvalEvent === 'invalidated'))
}

describe('Property 19: evaluate expires and invalidates exactly when the clock or binding says so', () => {
  it('matches the oracle, keeps final statuses, and writes each final entry once', async () => {
    await fc.assert(
      fc.asyncProperty(
        bindingArb,
        anyDeltaArb,
        offsetArb,
        fc.constantFrom('get' as const, 'list' as const),
        anyDeltaArb,
        fc.integer({ min: 0, max: 2 * APPROVAL_TTL_MS }),
        async (binding, delta, offsetMs, read, laterDelta, laterMs) => {
          const w = world()
          const stored = await w.storage.approvals.create({
            kind: binding.promotion ? 'promotion' : 'deployment',
            binding,
            bindingHash: bindingHash(binding),
            clientIdentity: null,
            agentJobId: null,
            requestedAt: new Date(START).toISOString(),
            expiresAt: new Date(START + APPROVAL_TTL_MS).toISOString(),
          })

          w.clock.ms = START + offsetMs
          w.live.result = liveCapture(binding, delta)
          const evaluated =
            read === 'get' ? await w.service.get(stored.id) : (await w.service.list()).find((r) => r.id === stored.id)

          const expected = oracle(binding, delta, offsetMs)
          expect(evaluated).toMatchObject(expected)
          // The returned value is what is stored.
          expect(await w.storage.approvals.get(stored.id)).toEqual(evaluated)

          const entries = await settledEntries(w, stored.id)
          if (expected.status === 'pending') {
            expect(entries).toEqual([])
          } else {
            expect(entries).toHaveLength(1)
            expect(entries[0]).toMatchObject({ approvalEvent: expected.status, channel: 'system' })
          }

          // Re-evaluate with another live state and a later clock.
          w.clock.ms += laterMs
          w.live.result = liveCapture(binding, laterDelta)
          const again = await w.service.get(stored.id)
          if (expected.status !== 'pending') {
            expect(again).toEqual(evaluated)
            expect(await settledEntries(w, stored.id)).toHaveLength(1)
          } else {
            expect(again).toMatchObject(oracle(binding, laterDelta, w.clock.ms - START))
            expect(await settledEntries(w, stored.id)).toHaveLength(again!.status === 'pending' ? 0 : 1)
          }
        },
      ),
      { numRuns: 200 },
    )
  }, 120_000)
})
