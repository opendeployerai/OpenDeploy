// Property-based test: the foundation agent namespaces of the Storage_Interface
// behave the same on MemoryStorage and SqliteStorage.
// Feature: mcp-server, Property 24: Every new Storage_Interface namespace
// behaves identically on the memory and SQLite backends.
//
// Covers agentSettings, accessLevels, mcpToken, monitorLease, projectLocks, and
// sampleJobs. The approvals namespace is covered with the other record
// namespaces by the Property 56 test.
//
// **Validates: Requirements 4.3, 4.9, 4.12, 6.4**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LEVEL_ORDER, type AgentAccessLevel } from '../../mcp/access/levels'
import { HASH_A, HASH_B, HASH_C, runAgentSequence, type AgentStep } from './agent-contract-harness'
import type { AccessScope, AgentSettings } from './types'

const OWNERS = ['a', 'b', 'c'] as const
const PROJECTS = ['p1', 'p2'] as const
const HOLDERS = ['h1', 'h2', 'h3'] as const
const SAMPLE_JOBS = ['sample-1', 'sample-2', 'sample-3'] as const
const SCOPE_IDS = ['x1', 'x2', 'x3', 'x4'] as const

const scopeArb = fc.constantFrom<AccessScope>('environment', 'project')
const levelArb = fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER)
const ttlArb = fc.constantFrom(1, 1_000, 30_000, 60_000)

/** Retention values in range, at the bounds, and just outside them. */
const retentionArb = fc.oneof(
  fc.integer({ min: 1, max: 3650 }),
  fc.constantFrom(0, 1, 3650, 3651, -1),
)

const settingsPatchArb: fc.Arbitrary<Partial<AgentSettings>> = fc.record(
  {
    enabled: fc.boolean(),
    httpEnabled: fc.boolean(),
    elicitationApproval: fc.boolean(),
    auditRetentionDays: retentionArb,
  },
  { requiredKeys: [] },
)

/** Valid hashes, plus values the token store must refuse. */
const tokenHashArb = fc.constantFrom(HASH_A, HASH_B, HASH_C, 'not-a-hash', '')

/** Clock moves that hit the TTL boundaries above as well as values between them. */
const advanceArb = fc.oneof(fc.constantFrom(0, 1, 999, 1_000, 29_999, 30_000, 60_000), fc.integer({ min: 0, max: 90_000 }))

type Command = { label: string; step: AgentStep }

const stepArb: fc.Arbitrary<Command> = fc.oneof(
  // Clock
  advanceArb.map((ms): Command => ({
    label: `advance(${ms})`,
    step: async (_s, c) => {
      c.advance(ms)
    },
  })),
  // agentSettings (R6.4 shares the settings row with Agent_Access)
  settingsPatchArb.map((patch): Command => ({
    label: `agentSettings.set(${JSON.stringify(patch)})`,
    step: (s) => s.agentSettings.set(patch),
  })),
  fc.constant({ label: 'agentSettings.get()', step: ((s) => s.agentSettings.get()) as AgentStep }),
  // accessLevels (R6.4)
  fc.tuple(scopeArb, fc.constantFrom(...SCOPE_IDS), levelArb).map(([scope, id, level]): Command => ({
    label: `accessLevels.set(${scope}, ${id}, ${level})`,
    step: (s) => s.accessLevels.set(scope, id, level),
  })),
  fc.tuple(scopeArb, fc.constantFrom(...SCOPE_IDS)).map(([scope, id]): Command => ({
    label: `accessLevels.get(${scope}, ${id})`,
    step: (s) => s.accessLevels.get(scope, id),
  })),
  fc.tuple(scopeArb, fc.constantFrom(...SCOPE_IDS)).map(([scope, id]): Command => ({
    label: `accessLevels.remove(${scope}, ${id})`,
    step: (s) => s.accessLevels.remove(scope, id),
  })),
  fc.tuple(scopeArb, fc.uniqueArray(fc.constantFrom(...SCOPE_IDS), { maxLength: 4 })).map(([scope, ids]): Command => ({
    label: `accessLevels.fillMissing(${scope}, [${ids.join(',')}])`,
    step: (s) => s.accessLevels.fillMissing(scope, ids),
  })),
  fc.option(scopeArb, { nil: undefined }).map((scope): Command => ({
    label: `accessLevels.list(${scope ?? ''})`,
    step: (s) => s.accessLevels.list(scope),
  })),
  // mcpToken
  tokenHashArb.map((hash): Command => ({
    label: `mcpToken.replace(${hash.slice(0, 8)})`,
    step: (s, c) => s.mcpToken.replace(hash, c.iso()),
  })),
  fc.constant({ label: 'mcpToken.get()', step: ((s) => s.mcpToken.get()) as AgentStep }),
  // monitorLease (R4.3)
  fc
    .tuple(fc.constantFrom(...OWNERS), fc.constantFrom<'web' | 'mcp-stdio'>('web', 'mcp-stdio'), fc.integer({ min: 1, max: 9 }), ttlArb)
    .map(([ownerId, ownerKind, pid, ttlMs]): Command => ({
      label: `monitorLease.acquireOrRenew(${ownerId}, ${ownerKind}, ${pid}, ttl ${ttlMs})`,
      step: (s, c) => s.monitorLease.acquireOrRenew({ ownerId, ownerKind, pid, now: c.ms(), ttlMs }),
    })),
  fc.constantFrom(...OWNERS).map((ownerId): Command => ({
    label: `monitorLease.release(${ownerId})`,
    step: (s) => s.monitorLease.release(ownerId),
  })),
  fc.constant({ label: 'monitorLease.get()', step: ((s) => s.monitorLease.get()) as AgentStep }),
  // projectLocks (R4.9)
  fc
    .tuple(fc.constantFrom(...PROJECTS), fc.constantFrom(...HOLDERS), fc.constantFrom('retrieve', 'git.commit', 'merge'), ttlArb)
    .map(([projectId, holderId, operation, ttlMs]): Command => ({
      label: `projectLocks.acquire(${projectId}, ${holderId}, ${operation}, ttl ${ttlMs})`,
      step: (s, c) => s.projectLocks.acquire({ projectId, holderId, operation, now: c.ms(), ttlMs }),
    })),
  fc.tuple(fc.constantFrom(...PROJECTS), fc.constantFrom(...HOLDERS), ttlArb).map(([projectId, holderId, ttlMs]): Command => ({
    label: `projectLocks.renew(${projectId}, ${holderId}, ttl ${ttlMs})`,
    step: (s, c) => s.projectLocks.renew(projectId, holderId, c.ms(), ttlMs),
  })),
  fc.tuple(fc.constantFrom(...PROJECTS), fc.constantFrom(...HOLDERS)).map(([projectId, holderId]): Command => ({
    label: `projectLocks.release(${projectId}, ${holderId})`,
    step: (s) => s.projectLocks.release(projectId, holderId),
  })),
  fc.constantFrom(...PROJECTS).map((projectId): Command => ({
    label: `projectLocks.holder(${projectId})`,
    step: (s, c) => s.projectLocks.holder(projectId, c.ms()),
  })),
  // sampleJobs (R4.12)
  fc.tuple(fc.constantFrom(...SAMPLE_JOBS), fc.integer({ min: -5_000, max: 5_000 })).map(([jobId, offset]): Command => ({
    label: `sampleJobs.setCanceled(${jobId}, now${offset >= 0 ? '+' : ''}${offset})`,
    step: (s, c) => s.sampleJobs.setCanceled(jobId, c.ms() + offset),
  })),
  fc.constantFrom(...SAMPLE_JOBS).map((jobId): Command => ({
    label: `sampleJobs.getCanceledAt(${jobId})`,
    step: (s) => s.sampleJobs.getCanceledAt(jobId),
  })),
)

const KEYS = { projectIds: [...PROJECTS], sampleJobIds: [...SAMPLE_JOBS] }

describe('Property 24: foundation agent namespaces behave identically on MemoryStorage and SqliteStorage', () => {
  it('gives equal outcomes after every call and equal state at the end', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 30 }), async (commands) => {
        const runs = await runAgentSequence(commands.map((c) => c.step), KEYS)
        const memory = runs.MemoryStorage
        const sqlite = runs.SqliteStorage
        for (let i = 0; i < commands.length; i++) {
          expect(sqlite.outcomes[i], `step ${i}: ${commands[i].label}`).toEqual(memory.outcomes[i])
        }
        expect(sqlite.state).toEqual(memory.state)
      }),
      { numRuns: 100 },
    )
  }, 300_000)
})
