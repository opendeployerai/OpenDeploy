// Property 18: A repeated request for the same binding returns the existing
// pending request and creates no second row.
//
// **Validates: Requirements 7.6**
//
// Random sequences of repeated `request` calls for one production deployment,
// with random client identities, clock advances below and past 24 hours,
// occasional selection changes (each re-validated, so the binding changes),
// and occasional `list` re-checks that expire or invalidate stale rows. A model
// tracks which binding has a live pending row. Run on MemoryStorage and
// SqliteStorage, plus concurrent identical requests through Promise.all.

import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import type { CurrentHashResult } from '../../lib/deployments/service'
import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend, type AgentBackendName } from '../../lib/storage/agent-contract-harness'
import type { Deployment, Environment } from '../../lib/storage/types'
import type { ClientIdentity } from '../tool'
import { createBindingCapture } from './binding'
import { APPROVAL_TTL_MS, createApprovalService, type ApprovalService } from './service'

const HOUR = 60 * 60 * 1000
/** Selection hashes a deployment can move between; each has its own validation job id. */
const SELECTIONS = ['a', 'b', 'c'].map((c) => c.repeat(64))
const jobIdFor = (selection: number) => `0Af00000000000${selection}`

type World = {
  backend: AgentBackend
  service: ApprovalService
  deployment: Deployment
  onDisk: Map<string, string>
  validate: (selection: number) => Promise<void>
}

const opened: AgentBackend[] = []
afterEach(() => {
  while (opened.length) opened.pop()!.dispose()
})

async function world(name: AgentBackendName): Promise<World> {
  const backend = openAgentBackend(name)
  opened.push(backend)
  const { storage, clock } = backend
  const env = (label: string, orgType: Environment['orgType']) =>
    storage.environments.create({
      username: `admin@${label.toLowerCase()}.example`,
      alias: null,
      label,
      orgType,
      instanceUrl: null,
      mode: 'sample',
    })
  const prod = await env('Prod', 'production')
  const dev = await env('Dev', 'sandbox')
  const deployment = await storage.deployments.create({
    mode: 'sample',
    name: 'Release',
    sourceEnvId: dev.id,
    targetEnvId: prod.id,
    sourceUsername: dev.username,
    targetUsername: prod.username,
    sourceLabel: dev.label,
    targetLabel: prod.label,
    targetOrgType: prod.orgType,
    selectionHash: SELECTIONS[0],
  })
  await storage.deployments.queue(deployment.id)

  const onDisk = new Map<string, string>()
  const capture = createBindingCapture({
    getDeployment: (id) => storage.deployments.get(id),
    currentSelectionHash: async (id): Promise<CurrentHashResult> => {
      const d = await storage.deployments.get(id)
      if (!d) return { ok: false, reason: 'not_found', message: 'not found' }
      return { ok: true, hash: onDisk.get(id) ?? d.selectionHash }
    },
    getPromotion: async () => null,
    readPromotionHead: async () => null,
  })
  const runner = {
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
  const service = createApprovalService({ storage: () => storage, now: () => clock.ms(), capture, runner })

  const validate = async (selection: number) => {
    const hash = SELECTIONS[selection]
    onDisk.set(deployment.id, hash)
    await storage.deployments.startValidation(deployment.id, { testLevel: 'RunLocalTests', selectionHash: hash })
    await storage.deployments.recordJob(deployment.id, 'validation', jobIdFor(selection))
    await storage.deployments.finishValidation(deployment.id, {
      status: 'succeeded',
      finishedAt: clock.iso(),
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
    })
  }
  await validate(0)
  return { backend, service, deployment, onDisk, validate }
}

const clientArb: fc.Arbitrary<ClientIdentity | null> = fc.option(
  fc.record({
    name: fc.constantFrom('claude-code', 'cursor', 'kiro', 'codex'),
    version: fc.constantFrom('1.0.0', '1.2.3', '2.0.0-beta'),
  }),
  { nil: null },
)
const jobArb = fc.option(fc.constantFrom('job_aaaaaaaaaaaa', 'job_bbbbbbbbbbbb'), { nil: null })

type Step =
  | { type: 'request'; client: ClientIdentity | null; agentJobId: string | null }
  | { type: 'advance'; ms: number }
  | { type: 'select'; selection: number }
  | { type: 'list' }

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ type: fc.constant('request' as const), client: clientArb, agentJobId: jobArb }) },
  // Below 24 h, and around or past it.
  { weight: 2, arbitrary: fc.record({ type: fc.constant('advance' as const), ms: fc.integer({ min: 0, max: 6 * HOUR }) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant('advance' as const),
      ms: fc.integer({ min: APPROVAL_TTL_MS - HOUR, max: APPROVAL_TTL_MS + HOUR }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('select' as const), selection: fc.integer({ min: 0, max: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('list' as const) }) },
)

async function assertAtMostOnePendingPerBinding(w: World): Promise<void> {
  const pending = await w.backend.storage.approvals.list({ status: ['pending'] })
  const hashes = pending.map((r) => r.bindingHash)
  expect(new Set(hashes).size).toBe(hashes.length)
}

async function runSequence(name: AgentBackendName, steps: Step[]): Promise<void> {
  const w = await world(name)
  try {
    const { clock, storage } = w.backend
    let current = 0
    /** Selection index -> the pending row the model expects for that binding. */
    const live = new Map<number, { id: string; expiresAt: number }>()
    let rows = 0

    for (const step of steps) {
      switch (step.type) {
        case 'request': {
          const t = clock.ms()
          const result = await w.service.request({
            kind: 'deployment',
            deploymentId: w.deployment.id,
            client: step.client,
            agentJobId: step.agentJobId,
          })
          if (!result.ok) throw new Error(`request refused: ${result.reason}`)
          expect(result.request.status).toBe('pending')
          expect(result.request.binding.selectionHash).toBe(SELECTIONS[current])
          const expected = live.get(current)
          if (expected && t < expected.expiresAt) {
            // Unchanged binding, still within 24 h: the same row comes back.
            expect(result.created).toBe(false)
            expect(result.request.id).toBe(expected.id)
          } else {
            expect(result.created).toBe(true)
            if (expected) expect(result.request.id).not.toBe(expected.id)
            live.set(current, { id: result.request.id, expiresAt: t + APPROVAL_TTL_MS })
            rows++
          }
          expect(await storage.approvals.get(result.request.id)).toEqual(result.request)
          break
        }
        case 'advance':
          clock.advance(step.ms)
          break
        case 'select':
          await w.validate(step.selection)
          current = step.selection
          break
        case 'list': {
          // Re-checks every pending row: past expiry -> expired, other binding -> invalidated.
          const t = clock.ms()
          await w.service.list()
          for (const [selection, row] of [...live]) {
            if (selection !== current || t >= row.expiresAt) live.delete(selection)
          }
          break
        }
      }
      await assertAtMostOnePendingPerBinding(w)
      // One row per distinct (binding, expiry/invalidation epoch).
      expect(await storage.approvals.list()).toHaveLength(rows)
    }
  } finally {
    opened.splice(opened.indexOf(w.backend), 1)
    w.backend.dispose()
  }
}

describe.each(AGENT_BACKEND_NAMES)('Property 18: request deduplication (%s)', (name) => {
  it('repeats with an unchanged binding return the same pending row; new rows only per binding epoch', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 25 }), (steps) => runSequence(name, steps)),
      { numRuns: 100 },
    )
  }, 120_000)

  it('concurrent identical requests create exactly one row', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ client: clientArb, agentJobId: jobArb }), { minLength: 2, maxLength: 6 }),
        async (callers) => {
          const w = await world(name)
          try {
            const results = await Promise.all(
              callers.map((c) =>
                w.service.request({ kind: 'deployment', deploymentId: w.deployment.id, client: c.client, agentJobId: c.agentJobId }),
              ),
            )
            const ok = results.map((r) => {
              if (!r.ok) throw new Error(`request refused: ${r.reason}`)
              return r
            })
            expect(ok.filter((r) => r.created)).toHaveLength(1)
            expect(new Set(ok.map((r) => r.request.id)).size).toBe(1)
            const stored = await w.backend.storage.approvals.list()
            expect(stored).toHaveLength(1)
            expect(stored[0]).toMatchObject({ id: ok[0].request.id, status: 'pending' })
            const created = (await w.backend.storage.agentAudit.list({ kind: 'approval', limit: 50 })).items
            expect(created.filter((e) => e.approvalEvent === 'created')).toHaveLength(1)
          } finally {
            opened.splice(opened.indexOf(w.backend), 1)
            w.backend.dispose()
          }
        },
      ),
      { numRuns: 100 },
    )
  }, 120_000)
})
