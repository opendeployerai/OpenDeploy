// Feature: mcp-server, Property 3: Sample job cancellation is visible to every reader and is monotone
// **Validates: Requirements 4.12**
//
// Several SampleOrgGateway instances share one cancellation store backend
// (MemoryStorage, one SqliteStorage, or two SqliteStorage connections to the
// same file, as two processes would). A random interleaving of cancel, report,
// direct store writes, and clock advances runs across the instances. Once any
// instance cancels, every instance reports Canceled with the same frozen
// counters, the stored canceled-at time is the first one written and never
// changes, and no status ever reverts.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { SqliteStorage } from '../storage/sqlite'
import type { Storage } from '../storage/types'
import type { DeployReport } from './gateway'
import {
  SAMPLE_RUN_DURATION_MS,
  SampleOrgGateway,
  createStorageCancellationStore,
  formatSampleJobId,
  type SampleJobKind,
} from './sample-gateway'

const BASE_MS = Date.parse('2026-12-06T12:00:00.000Z')
const ORGS = ['sample-dev', 'sample-qa', 'sample-uat', 'sample-prod'] as const

type Op =
  | { kind: 'cancel'; instance: number; org: number }
  | { kind: 'report'; instance: number; org: number }
  | { kind: 'store-set'; instance: number; offsetMs: number }
  | { kind: 'advance'; ms: number }

const MAX_INSTANCES = 4

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('cancel' as const), instance: fc.nat(MAX_INSTANCES - 1), org: fc.nat(ORGS.length - 1) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('report' as const), instance: fc.nat(MAX_INSTANCES - 1), org: fc.nat(ORGS.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('store-set' as const), instance: fc.nat(MAX_INSTANCES - 1), offsetMs: fc.integer({ min: 0, max: SAMPLE_RUN_DURATION_MS - 1 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: fc.integer({ min: 0, max: Math.ceil(SAMPLE_RUN_DURATION_MS / 3) }) }) },
)

const scenarioArb = fc.record({
  job: fc.record({
    kind: fc.constantFrom<SampleJobKind>('validate', 'deploy', 'quick'),
    startOffsetMs: fc.integer({ min: 0, max: 86_400_000 }),
    components: fc.integer({ min: 1, max: 50 }),
    tests: fc.integer({ min: 0, max: 40 }),
  }),
  // Where the shared clock starts relative to the job start: a little before, during, or after the run.
  clockLeadMs: fc.integer({ min: -2_000, max: SAMPLE_RUN_DURATION_MS + 2_000 }),
  instances: fc.integer({ min: 2, max: MAX_INSTANCES }),
  ops: fc.array(opArb, { minLength: 1, maxLength: 30 }),
})

type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never

type Backend = { name: string; storages: Storage[] }

let dir: string
const sqlite: SqliteStorage[] = []
let backends: Backend[]
let runCounter = 0

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sample-cancellation-'))
  const shared = new SqliteStorage({ path: join(dir, 'shared.db') })
  const twoPath = join(dir, 'two.db')
  const first = new SqliteStorage({ path: twoPath })
  const second = new SqliteStorage({ path: twoPath })
  sqlite.push(shared, first, second)
  backends = [
    { name: 'MemoryStorage', storages: [new MemoryStorage()] },
    { name: 'one SqliteStorage', storages: [shared] },
    { name: 'two SqliteStorage connections to one file', storages: [first, second] },
  ]
})

afterAll(() => {
  for (const storage of sqlite) storage.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A fresh 8-hex suffix per run, so runs against a shared database never see each other's jobs. */
function nextSuffix(): string {
  runCounter += 1
  return runCounter.toString(16).padStart(8, '0').slice(-8)
}

const progressOf = (report: DeployReport) => ({
  deployed: report.numberComponentsDeployed,
  tests: report.numberTestsCompleted,
})

async function runScenario(backend: Backend, scenario: Scenario): Promise<void> {
  const startedAt = BASE_MS + scenario.job.startOffsetMs
  const jobId = formatSampleJobId(
    { kind: scenario.job.kind, startedAt, components: scenario.job.components, tests: scenario.job.tests },
    nextSuffix(),
  )
  let clock = startedAt + scenario.clockLeadMs

  // Instance i uses connection i mod n, so with two connections the instances alternate between them.
  const stores = Array.from({ length: scenario.instances }, (_, i) => {
    const storage = backend.storages[i % backend.storages.length]
    return createStorageCancellationStore(() => storage)
  })
  const gateways = stores.map((cancellations) => new SampleOrgGateway({ now: () => clock, cancellations }))

  // The model: the first effective write fixes the canceled-at time.
  let expectedCanceledAt: number | null = null
  let canceledProgress: { deployed: number; tests: number } | null = null
  let finishedSeen = false

  for (const op of scenario.ops) {
    switch (op.kind) {
      case 'advance':
        clock += op.ms
        break
      case 'cancel': {
        const gateway = gateways[op.instance % gateways.length]
        await gateway.cancel({ targetOrg: ORGS[op.org], jobId })
        if (expectedCanceledAt === null && clock - startedAt < SAMPLE_RUN_DURATION_MS) {
          expectedCanceledAt = Math.max(clock, startedAt)
        }
        break
      }
      case 'store-set': {
        // A racing write from another process's gateway, with its own timestamp. A gateway
        // only writes while the job is running, so a finished job is left alone here too.
        if (clock - startedAt >= SAMPLE_RUN_DURATION_MS) break
        const at = startedAt + op.offsetMs
        await stores[op.instance % stores.length].set(jobId, at)
        if (expectedCanceledAt === null) expectedCanceledAt = at
        break
      }
      case 'report':
        // Checked for every instance below.
        break
    }

    // After every step, every reader agrees with the model.
    for (let i = 0; i < gateways.length; i++) {
      expect(await stores[i].get(jobId)).toBe(expectedCanceledAt)
      const org = op.kind === 'report' ? ORGS[op.org] : ORGS[i % ORGS.length]
      const report = await gateways[i].report({ targetOrg: org, jobId })
      if (expectedCanceledAt !== null) {
        expect(report.status).toBe('Canceled')
        // The canceled-at time is frozen, so the counters it implies never move.
        if (canceledProgress === null) canceledProgress = progressOf(report)
        expect(progressOf(report)).toEqual(canceledProgress)
      } else {
        expect(report.status).not.toBe('Canceled')
        if (finishedSeen) expect(report.status).toBe('Succeeded')
        if (report.status === 'Succeeded') finishedSeen = true
      }
    }
  }
}

describe('Property 3: sample job cancellation is visible to every reader and is monotone', () => {
  it('holds on MemoryStorage, one SqliteStorage, and two SqliteStorage connections to one file', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        for (const backend of backends) await runScenario(backend, scenario)
      }),
      { numRuns: 100 },
    )
  })
})
