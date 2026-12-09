// Feature: mcp-server, Property 56: The remaining Storage_Interface namespaces
// behave identically on the memory and SQLite backends.
// **Validates: Requirements 16.7, 18.5, 23.7, 24.6, 25.5**
//
// Model-based: a generated sequence of calls to `idempotency`, `agentAudit`,
// `agentJobs`, `agentOrigins`, `agentSessions`, and `changeFeed` (plus the
// record namespaces `approvals`, `agentSettings`, and `mcpToken`, which feed
// the audit log and the change feed) is applied in the same order to a
// MemoryStorage and a SqliteStorage. Each backend has its own controlled
// clock; `advance` steps move it by the same amounts on both. Every return
// value, including a thrown error's class, constraint, and message, must be
// equal, and so must the state read back at the end.
//
// The `monitorLease`, `projectLocks`, `sampleJobs`, and `accessLevels`
// namespaces are covered by Property 24 in its own file.
//
// Pools are small so keys, ids, and binding hashes collide often, and clock
// advances match the cutoff offsets so a row's time often equals a cutoff,
// which checks that every purge is strict (`< cutoff`).
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ApprovalStatus } from '../../mcp/approvals/service'
import type { AgentJobPatch } from '../../mcp/jobs/service'
import {
  HASH_A,
  HASH_B,
  HASH_C,
  approvalAuditEntry,
  approvalInput,
  auditEntry,
  jobInput,
  runAgentSequence,
  sessionRow,
  storedResult,
  type AgentStateKeys,
  type AgentStep,
} from './agent-contract-harness'
import type { AgentOriginEntity } from './types'

// --- Pools --------------------------------------------------------------------

const HOUR_MS = 3_600_000
/** Clock advances and cutoff offsets share these values, so times line up exactly. */
const DURATIONS = [0, 1_000, 60_000, 121_000, 24 * HOUR_MS + 1] as const

const IDEMPOTENCY_KEYS = ['k1', 'k2', 'k3'] as const
/** Includes keys the schema rejects: empty and 129 characters. */
const BEGIN_KEYS = [...IDEMPOTENCY_KEYS, '', 'x'.repeat(129)] as const
const TOOL_NAMES = ['run_deployment', 'promote_stories'] as const
const ARGS_HASHES = [HASH_A, HASH_B, 'short'] as const

const JOB_IDS = ['job_aaaaaaaaaaaa', 'job_bbbbbbbbbbbb', 'job_cccccccccccc'] as const
const OWNERS = ['owner-1', 'owner-2'] as const
const DEPLOYMENT_IDS = ['dep-1', 'dep-2'] as const

const ORIGIN_ENTITIES: readonly AgentOriginEntity[] = ['deployment', 'promotion', 'story']
const ORIGIN_PROJECTS = ['', 'proj-1'] as const
const ORIGIN_IDS = ['e1', 'e2', 'e3'] as const

const SESSION_IDS = ['sess-1', 'sess-2', 'sess-3'] as const

const APPROVAL_IDS = ['AP0001', 'AP0002', 'AP0003', 'AP0009'] as const
const BINDING_HASHES = [HASH_A, HASH_B, HASH_C] as const
const STATUSES: readonly ApprovalStatus[] = [
  'pending',
  'approved',
  'consumed',
  'rejected',
  'expired',
  'invalidated',
  'canceled',
  'failed_to_start',
]

const CLIENTS = ['claude', 'cursor'] as const

// --- Generators -------------------------------------------------------------

const duration = fc.constantFrom(...DURATIONS)
const maxAge = fc.constantFrom(0, 1_000, 60_000)

const command = fc.oneof(
  { arbitrary: fc.record({ op: fc.constant('advance' as const), ms: duration }), weight: 3 },

  // idempotency
  {
    arbitrary: fc.record({
      op: fc.constant('idem.begin' as const),
      key: fc.constantFrom(...BEGIN_KEYS),
      tool: fc.constantFrom(...TOOL_NAMES),
      hash: fc.constantFrom(...ARGS_HASHES),
    }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('idem.complete' as const),
      key: fc.constantFrom(...IDEMPOTENCY_KEYS),
      text: fc.constantFrom('done', 'again'),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ op: fc.constant('idem.release' as const), key: fc.constantFrom(...IDEMPOTENCY_KEYS) }), weight: 2 },
  { arbitrary: fc.record({ op: fc.constant('idem.purge' as const), offset: duration }), weight: 1 },

  // agentAudit
  {
    arbitrary: fc.record({
      op: fc.constant('audit.append' as const),
      offset: duration,
      approval: fc.boolean(),
      client: fc.constantFrom(...CLIENTS),
      tool: fc.constantFrom('list_deployments', 'run_deployment'),
      outcome: fc.constantFrom('ok' as const, 'error' as const, 'denied' as const),
      deploymentId: fc.constantFrom(null, ...DEPLOYMENT_IDS),
      args: fc.constantFrom('{}', '{"a":1}', 'not json', `"${'y'.repeat(4100)}"`),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('audit.list' as const),
      limit: fc.integer({ min: 1, max: 4 }),
      client: fc.option(fc.constantFrom(...CLIENTS), { nil: undefined }),
      tool: fc.option(fc.constantFrom('list_deployments', 'run_deployment'), { nil: undefined }),
      kind: fc.option(fc.constantFrom('tool' as const, 'approval' as const), { nil: undefined }),
      relatedId: fc.option(fc.constantFrom(...DEPLOYMENT_IDS, 'AP0001'), { nil: undefined }),
      sinceOffset: fc.option(duration, { nil: undefined }),
      cursor: fc.option(fc.constantFrom('1', '3', '6'), { nil: undefined }),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ op: fc.constant('audit.purge' as const), offset: duration }), weight: 1 },

  // agentJobs
  {
    arbitrary: fc.record({
      op: fc.constant('jobs.create' as const),
      id: fc.constantFrom(...JOB_IDS),
      owner: fc.constantFrom(...OWNERS),
      deploymentId: fc.constantFrom(null, ...DEPLOYMENT_IDS),
      finished: fc.boolean(),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('jobs.update' as const),
      id: fc.constantFrom(...JOB_IDS),
      status: fc.option(fc.constantFrom('running' as const, 'succeeded' as const, 'failed' as const), {
        nil: undefined,
      }),
      finish: fc.boolean(),
      phase: fc.option(fc.constantFrom('tracking' as const, 'done' as const), { nil: undefined }),
      cancel: fc.option(fc.boolean(), { nil: undefined }),
      progress: fc.option(
        fc.record({ done: fc.nat({ max: 9 }), total: fc.option(fc.nat({ max: 9 }), { nil: null }) }),
        { nil: undefined },
      ),
      result: fc.constantFrom(undefined, 'small' as const, 'oversized' as const),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('jobs.heartbeat' as const),
      id: fc.constantFrom(...JOB_IDS),
      owner: fc.constantFrom(...OWNERS),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ op: fc.constant('jobs.byDeployment' as const), deploymentId: fc.constantFrom(...DEPLOYMENT_IDS) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('jobs.listActive' as const) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('jobs.purge' as const), offset: duration }), weight: 1 },

  // agentOrigins
  {
    arbitrary: fc.record({
      op: fc.constant('origins.record' as const),
      entity: fc.constantFrom(...ORIGIN_ENTITIES),
      projectId: fc.constantFrom(...ORIGIN_PROJECTS),
      entityId: fc.constantFrom(...ORIGIN_IDS),
      client: fc.option(fc.constantFrom(...CLIENTS), { nil: null }),
      sessionId: fc.constantFrom(null, ...SESSION_IDS),
    }),
    weight: 3,
  },

  // agentSessions
  {
    arbitrary: fc.record({
      op: fc.constant('sessions.upsert' as const),
      id: fc.constantFrom(...SESSION_IDS),
      transport: fc.constantFrom('stdio' as const, 'http' as const),
      client: fc.option(fc.constantFrom(...CLIENTS), { nil: null }),
      owner: fc.constantFrom(...OWNERS),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ op: fc.constant('sessions.heartbeat' as const), id: fc.constantFrom(...SESSION_IDS) }), weight: 2 },
  { arbitrary: fc.record({ op: fc.constant('sessions.remove' as const), id: fc.constantFrom(...SESSION_IDS) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('sessions.listLive' as const), maxAge }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('sessions.purgeStale' as const), maxAge }), weight: 1 },

  // changeFeed
  { arbitrary: fc.record({ op: fc.constant('feed.currentSeq' as const) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('feed.since' as const), seq: fc.nat({ max: 8 }) }), weight: 1 },
  { arbitrary: fc.record({ op: fc.constant('feed.purge' as const), seq: fc.nat({ max: 8 }) }), weight: 1 },

  // approvals (writes the audit log and the change feed)
  {
    arbitrary: fc.record({
      op: fc.constant('approvals.create' as const),
      hash: fc.constantFrom(...BINDING_HASHES),
      deploymentId: fc.constantFrom(...DEPLOYMENT_IDS),
      withAudit: fc.boolean(),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('approvals.transition' as const),
      id: fc.constantFrom(...APPROVAL_IDS),
      from: fc.subarray([...STATUSES], { minLength: 1, maxLength: 3 }),
      to: fc.constantFrom(...STATUSES),
      withAudit: fc.boolean(),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ op: fc.constant('approvals.findPending' as const), hash: fc.constantFrom(...BINDING_HASHES) }), weight: 1 },
  {
    arbitrary: fc.record({
      op: fc.constant('approvals.list' as const),
      status: fc.option(fc.subarray([...STATUSES], { minLength: 1, maxLength: 2 }), { nil: undefined }),
      deploymentId: fc.option(fc.constantFrom(...DEPLOYMENT_IDS), { nil: undefined }),
      limit: fc.option(fc.nat({ max: 3 }), { nil: undefined }),
    }),
    weight: 1,
  },
  { arbitrary: fc.record({ op: fc.constant('approvals.dueForExpiry' as const) }), weight: 1 },

  // agentSettings and mcpToken
  {
    arbitrary: fc.record({
      op: fc.constant('settings.set' as const),
      enabled: fc.option(fc.boolean(), { nil: undefined }),
      days: fc.option(fc.constantFrom(0, 1, 90, 3650, 3651, 1.5), { nil: undefined }),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({ op: fc.constant('token.replace' as const), hash: fc.constantFrom(HASH_A, HASH_B, 'short') }),
    weight: 1,
  },
)

type Command = typeof command extends fc.Arbitrary<infer C> ? C : never

// --- Interpreter --------------------------------------------------------------

function isoMinus(ms: number, offset: number): string {
  return new Date(ms - offset).toISOString()
}

function toStep(cmd: Command): AgentStep {
  return async (storage, clock) => {
    switch (cmd.op) {
      case 'advance':
        clock.advance(cmd.ms)
        return clock.iso()

      case 'idem.begin':
        return storage.idempotency.begin(cmd.key, cmd.tool, cmd.hash, clock.iso())
      case 'idem.complete':
        return storage.idempotency.complete(cmd.key, storedResult(cmd.text), clock.iso())
      case 'idem.release':
        return storage.idempotency.release(cmd.key)
      case 'idem.purge':
        return storage.idempotency.purgeOlderThan(isoMinus(clock.ms(), cmd.offset))

      case 'audit.append': {
        const overrides = {
          at: isoMinus(clock.ms(), cmd.offset),
          clientName: cmd.client,
          outcome: cmd.outcome,
          deploymentId: cmd.deploymentId,
          argumentsJson: cmd.args,
        }
        return storage.agentAudit.append(
          cmd.approval ? approvalAuditEntry('created', overrides) : auditEntry({ ...overrides, toolName: cmd.tool }),
        )
      }
      case 'audit.list':
        return storage.agentAudit.list({
          limit: cmd.limit,
          client: cmd.client,
          tool: cmd.tool,
          kind: cmd.kind,
          relatedId: cmd.relatedId,
          since: cmd.sinceOffset === undefined ? undefined : isoMinus(clock.ms(), cmd.sinceOffset),
          cursor: cmd.cursor,
        })
      case 'audit.purge':
        return storage.agentAudit.purgeOlderThan(isoMinus(clock.ms(), cmd.offset))

      case 'jobs.create':
        return storage.agentJobs.create(
          jobInput({
            id: cmd.id,
            ownerId: cmd.owner,
            deploymentId: cmd.deploymentId,
            heartbeatAt: clock.ms(),
            createdAt: clock.iso(),
            storedStatus: cmd.finished ? 'succeeded' : 'running',
            phase: cmd.finished ? 'done' : 'starting',
            finishedAt: cmd.finished ? clock.iso() : null,
          }),
        )
      case 'jobs.update': {
        const patch: Partial<AgentJobPatch> = {
          storedStatus: cmd.status,
          phase: cmd.phase,
          cancelRequested: cmd.cancel,
          progress: cmd.progress,
          finishedAt: cmd.finish ? clock.iso() : undefined,
          result:
            cmd.result === 'small'
              ? { files: 2, names: ['a', 'b'] }
              : cmd.result === 'oversized'
                ? { blob: 'z'.repeat(16_400) }
                : undefined,
        }
        return storage.agentJobs.update(cmd.id, patch)
      }
      case 'jobs.heartbeat':
        return storage.agentJobs.heartbeat(cmd.id, cmd.owner, clock.ms())
      case 'jobs.byDeployment':
        return storage.agentJobs.findByDeployment(cmd.deploymentId)
      case 'jobs.listActive':
        return storage.agentJobs.listActive()
      case 'jobs.purge':
        return storage.agentJobs.purgeFinishedOlderThan(isoMinus(clock.ms(), cmd.offset))

      case 'origins.record':
        return storage.agentOrigins.record(
          cmd.entity,
          cmd.projectId,
          cmd.entityId,
          cmd.client === null ? null : { name: cmd.client, version: '1.0' },
          cmd.sessionId,
        )

      case 'sessions.upsert':
        return storage.agentSessions.upsert(
          sessionRow({
            sessionId: cmd.id,
            transport: cmd.transport,
            clientName: cmd.client,
            clientVersion: cmd.client === null ? null : '1.0',
            ownerId: cmd.owner,
            startedAt: clock.iso(),
            heartbeatAt: clock.ms(),
          }),
        )
      case 'sessions.heartbeat':
        return storage.agentSessions.heartbeat(cmd.id, clock.ms())
      case 'sessions.remove':
        return storage.agentSessions.remove(cmd.id)
      case 'sessions.listLive':
        return storage.agentSessions.listLive(clock.ms(), cmd.maxAge)
      case 'sessions.purgeStale':
        return storage.agentSessions.purgeStale(clock.ms(), cmd.maxAge)

      case 'feed.currentSeq':
        return storage.changeFeed.currentSeq()
      case 'feed.since':
        return storage.changeFeed.since(cmd.seq)
      case 'feed.purge':
        return storage.changeFeed.purgeOlderThan(cmd.seq)

      case 'approvals.create': {
        const input = approvalInput(cmd.hash, {
          requestedAt: clock.iso(),
          expiresAt: new Date(clock.ms() + 24 * HOUR_MS).toISOString(),
        })
        input.binding = { ...input.binding, deploymentId: cmd.deploymentId }
        return storage.approvals.create(
          input,
          cmd.withAudit ? approvalAuditEntry('created', { at: clock.iso(), deploymentId: cmd.deploymentId }) : undefined,
        )
      }
      case 'approvals.transition':
        return storage.approvals.transition(
          cmd.id,
          cmd.from,
          cmd.to,
          { decidedAt: clock.iso(), approverChannel: 'ui' },
          cmd.withAudit ? approvalAuditEntry('approved', { at: clock.iso(), channel: 'ui' }) : undefined,
        )
      case 'approvals.findPending':
        return storage.approvals.findPendingByBinding(cmd.hash)
      case 'approvals.list':
        return storage.approvals.list({ status: cmd.status, deploymentId: cmd.deploymentId, limit: cmd.limit })
      case 'approvals.dueForExpiry':
        return storage.approvals.dueForExpiry(clock.iso())

      case 'settings.set':
        return storage.agentSettings.set({
          ...(cmd.enabled === undefined ? {} : { enabled: cmd.enabled }),
          ...(cmd.days === undefined ? {} : { auditRetentionDays: cmd.days }),
        })
      case 'token.replace':
        return storage.mcpToken.replace(cmd.hash, clock.iso())
    }
  }
}

const STATE_KEYS: AgentStateKeys = {
  idempotencyKeys: IDEMPOTENCY_KEYS,
  jobIds: JOB_IDS,
  origins: ORIGIN_ENTITIES.flatMap((entity) =>
    ORIGIN_PROJECTS.map((projectId) => ({ entity, projectId, ids: ORIGIN_IDS })),
  ),
}

// --- Property -------------------------------------------------------------------

describe('Property 56: agent record namespaces behave identically on memory and SQLite', () => {
  it('returns equal results after each call and holds equal state at the end', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 30 }), async (commands) => {
        const runs = await runAgentSequence(commands.map(toStep), STATE_KEYS)
        const memory = runs.MemoryStorage
        const sqlite = runs.SqliteStorage
        for (let i = 0; i < commands.length; i++) {
          expect(sqlite.outcomes[i], `step ${i}: ${JSON.stringify(commands[i]).slice(0, 200)}`).toEqual(
            memory.outcomes[i],
          )
        }
        expect(sqlite.state).toEqual(memory.state)
      }),
      { numRuns: 100 },
    )
  }, 300_000)
})
