import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { CurrentHashResult } from '../../lib/deployments/service'
import { MemoryStorage } from '../../lib/storage/memory'
import type { TestLevel } from '../../lib/storage/types'
import { createBindingCapture } from './binding'
import { createApprovalService } from './service'

// Feature: mcp-server, Property 16: Approval creation succeeds exactly when a
// successful Check_Only_Validation matches the current selection hash.
// **Validates: Requirements 7.1, 7.2**
//
// For a queued production deployment in any validation state (none, running,
// failed, succeeded) whose recorded hash may or may not equal the current
// selection hash, `request` creates a pending approval if and only if the
// validation succeeded on the current hash. Otherwise it answers
// validation_required with the next action "call validate_deployment" and
// writes no approval row.

const hex64 = fc.stringMatching(/^[0-9a-f]{64}$/)
const testLevel = fc.constantFrom<TestLevel>('NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg')

const stateArb = fc.record({
  validation: fc.constantFrom('absent', 'running', 'failed', 'succeeded') as fc.Arbitrary<
    'absent' | 'running' | 'failed' | 'succeeded'
  >,
  currentHash: hex64,
  /** When false, the validation recorded a hash different from the current one. */
  hashMatches: fc.boolean(),
  otherHash: hex64,
  testLevel,
})
type State = typeof stateArb extends fc.Arbitrary<infer T> ? T : never

const NOW_MS = Date.UTC(2026, 4, 4, 12, 0, 0)

async function world(state: State) {
  const storage = new MemoryStorage({ now: () => new Date(NOW_MS) })
  const env = (label: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({
      username: `admin-${orgType}@example.com`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const prod = await env('Prod', 'production')
  const dev = await env('Dev', 'sandbox')
  const created = await storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: dev.id,
    targetEnvId: prod.id,
    sourceUsername: dev.username,
    targetUsername: prod.username,
    sourceLabel: dev.label,
    targetLabel: prod.label,
    targetOrgType: prod.orgType,
    selectionHash: state.currentHash,
  })
  await storage.deployments.queue(created.id)

  // The hash the validation recorded: the current one, or a different one.
  const otherHash = state.otherHash === state.currentHash ? `${state.currentHash.slice(0, 63)}x` : state.otherHash
  const validatedHash = state.hashMatches ? state.currentHash : otherHash
  if (state.validation !== 'absent') {
    await storage.deployments.startValidation(created.id, { testLevel: state.testLevel, selectionHash: validatedHash })
    await storage.deployments.recordJob(created.id, 'validation', '0AfAAAAAAAAAAAA')
    if (state.validation !== 'running') {
      await storage.deployments.finishValidation(created.id, {
        status: state.validation,
        finishedAt: new Date(NOW_MS).toISOString(),
        quickDeployEligible: state.validation === 'succeeded',
        errors: [],
        testFailures: [],
      })
    }
  }

  const capture = createBindingCapture({
    getDeployment: (id) => storage.deployments.get(id),
    // The live selection hash, independent of what the validation recorded.
    currentSelectionHash: async (id): Promise<CurrentHashResult> =>
      (await storage.deployments.get(id))
        ? { ok: true, hash: state.currentHash }
        : { ok: false, reason: 'not_found', message: 'not found' },
    getPromotion: async () => null,
    readPromotionHead: async () => null,
  })
  const service = createApprovalService({ storage: () => storage, now: () => NOW_MS, capture })
  return { storage, service, deploymentId: created.id, validatedHash }
}

describe('Property 16: approval creation gate', () => {
  it('creates an approval iff a succeeded validation matches the current selection hash', async () => {
    await fc.assert(
      fc.asyncProperty(stateArb, async (state) => {
        const w = await world(state)
        const deployment = await w.storage.deployments.get(w.deploymentId)
        expect(deployment?.status).toBe('queued')

        const result = await w.service.request({
          kind: 'deployment',
          deploymentId: w.deploymentId,
          client: null,
          agentJobId: null,
        })
        const shouldCreate = state.validation === 'succeeded' && state.hashMatches
        const rows = await w.storage.approvals.list({})

        if (shouldCreate) {
          expect(result.ok).toBe(true)
          if (!result.ok) return
          expect(result.created).toBe(true)
          expect(result.request.status).toBe('pending')
          expect(result.request.binding.selectionHash).toBe(state.currentHash)
          expect(rows.map((row) => row.id)).toEqual([result.request.id])
        } else {
          expect(result).toEqual({ ok: false, reason: 'validation_required', nextAction: 'call validate_deployment' })
          expect(rows).toEqual([])
        }
      }),
      { numRuns: 200 },
    )
  })
})
