// Shared contract harness for the agent namespaces of the Storage_Interface
// (mcp-server spec, migration 4).
//
// The harness opens MemoryStorage and SqliteStorage (on a temporary database
// file) with a controlled clock each, runs the same call sequence against
// both, and records every return value or thrown error as an Outcome. It also
// reads the observable agent state back through the get and list methods, so
// a test can compare the two backends after a sequence.
//
// Used by agent.contract.test.ts (examples) and by the equivalence property
// tests of the agent namespaces. It is test support only: nothing in the app
// imports it.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NewApprovalRequest } from '../../mcp/approvals/service'
import type { NewAuditEntry } from '../../mcp/audit'
import type { StoredToolResult } from '../../mcp/idempotency'
import type { NewAgentJob } from '../../mcp/jobs/service'
import { StorageConstraintError, StorageNotFoundError } from './errors'
// Test support picks both implementations on purpose, as the *.test.ts files may.
// eslint-disable-next-line no-restricted-imports
import { MemoryStorage } from './memory'
// eslint-disable-next-line no-restricted-imports
import { SqliteStorage } from './sqlite'
import type { AgentOriginEntity, AgentSessionRow, Storage } from './types'

/** 2025-01-01T00:00:00.000Z. */
export const CONTRACT_START_MS = Date.parse('2025-01-01T00:00:00.000Z')

// --- Clock ---------------------------------------------------------------------

/**
 * A clock that only moves when told to. The storage reads it through `now`;
 * tests pass `ms()` or `iso()` to methods that take the time as an argument.
 */
export type ContractClock = {
  now(): Date
  ms(): number
  iso(): string
  advance(ms: number): void
  set(ms: number): void
}

export function createContractClock(startMs = CONTRACT_START_MS): ContractClock {
  let current = startMs
  return {
    now: () => new Date(current),
    ms: () => current,
    iso: () => new Date(current).toISOString(),
    advance: (ms) => {
      current += ms
    },
    set: (ms) => {
      current = ms
    },
  }
}

// --- Backends ------------------------------------------------------------------

export type AgentBackendName = 'MemoryStorage' | 'SqliteStorage'

export type AgentBackend = {
  name: AgentBackendName
  storage: Storage
  clock: ContractClock
  dispose(): void
}

function deterministicIds(): () => string {
  let n = 0
  return () => `id-${String(++n).padStart(4, '0')}`
}

/** Opens one backend with its own clock and id source. Call `dispose` when done. */
export function openAgentBackend(name: AgentBackendName, startMs = CONTRACT_START_MS): AgentBackend {
  const clock = createContractClock(startMs)
  const options = { now: () => clock.now(), newId: deterministicIds() }
  if (name === 'MemoryStorage') {
    return { name, storage: new MemoryStorage(options), clock, dispose: () => {} }
  }
  const dir = mkdtempSync(join(tmpdir(), 'opendeploy-agent-contract-'))
  const storage = new SqliteStorage({ path: join(dir, 'opendeploy.db'), ...options })
  return {
    name,
    storage,
    clock,
    dispose: () => {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const AGENT_BACKEND_NAMES: readonly AgentBackendName[] = ['MemoryStorage', 'SqliteStorage']

// --- Outcomes ------------------------------------------------------------------

/** What a call gave: its value, or the class, constraint, and message of its error. */
export type Outcome<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: { name: string; constraint: string | null; message: string } }

export async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: normalize(await fn()) as T }
  } catch (error) {
    if (error instanceof StorageConstraintError) {
      return {
        ok: false,
        error: { name: 'StorageConstraintError', constraint: error.constraint, message: error.message },
      }
    }
    if (error instanceof StorageNotFoundError) {
      return { ok: false, error: { name: 'StorageNotFoundError', constraint: null, message: error.message } }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { name: 'Error', constraint: null, message } }
  }
}

/** Maps become sorted entry arrays so outcomes compare with toEqual. */
function normalize(value: unknown): unknown {
  if (value instanceof Map) {
    return [...value.entries()].sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))
  }
  return value
}

// --- Sequences -----------------------------------------------------------------

/** One call of a sequence. It may advance the clock; its return value is recorded. */
export type AgentStep = (storage: Storage, clock: ContractClock) => Promise<unknown>

export type SequenceRun = {
  outcomes: Outcome[]
  state: AgentStateDump
}

/**
 * Runs `steps` in order against a fresh backend of each kind and returns, per
 * backend, every step's outcome and the final state. A thrown step does not
 * stop the sequence, as a failed storage call does not stop a caller.
 */
export async function runAgentSequence(
  steps: readonly AgentStep[],
  keys: AgentStateKeys = {},
  startMs = CONTRACT_START_MS,
): Promise<Record<AgentBackendName, SequenceRun>> {
  const runs = {} as Record<AgentBackendName, SequenceRun>
  for (const name of AGENT_BACKEND_NAMES) {
    const backend = openAgentBackend(name, startMs)
    try {
      const outcomes: Outcome[] = []
      for (const step of steps) outcomes.push(await outcome(() => step(backend.storage, backend.clock)))
      runs[name] = { outcomes, state: await dumpAgentState(backend.storage, backend.clock, keys) }
    } finally {
      backend.dispose()
    }
  }
  return runs
}

// --- State dump ------------------------------------------------------------------

/**
 * Ids to read back for namespaces that have no list method. Lists that exist
 * (levels, approvals, audit, active jobs, sessions, feed) are read in full.
 */
export type AgentStateKeys = {
  idempotencyKeys?: readonly string[]
  jobIds?: readonly string[]
  projectIds?: readonly string[]
  sampleJobIds?: readonly string[]
  origins?: readonly { entity: AgentOriginEntity; projectId: string; ids: readonly string[] }[]
}

export type AgentStateDump = Awaited<ReturnType<typeof dumpAgentState>>

/** Large enough to count every session as live; an integer, so SQLite binds it exactly. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER

export async function dumpAgentState(storage: Storage, clock: ContractClock, keys: AgentStateKeys = {}) {
  const audit = []
  let cursor: string | undefined
  for (;;) {
    const page = await storage.agentAudit.list({ limit: 100, cursor })
    audit.push(...page.items)
    if (page.nextCursor === null) break
    cursor = page.nextCursor
  }
  const now = clock.ms()
  return {
    settings: await storage.agentSettings.get(),
    accessLevels: await storage.accessLevels.list(),
    token: await storage.mcpToken.get(),
    approvals: await storage.approvals.list(),
    idempotency: await Promise.all((keys.idempotencyKeys ?? []).map((key) => storage.idempotency.get(key))),
    audit,
    jobs: await Promise.all((keys.jobIds ?? []).map((id) => storage.agentJobs.get(id))),
    activeJobs: await storage.agentJobs.listActive(),
    origins: await Promise.all(
      (keys.origins ?? []).map(async ({ entity, projectId, ids }) =>
        normalize(await storage.agentOrigins.get(entity, projectId, ids)),
      ),
    ),
    sessions: await storage.agentSessions.listLive(now, ANY_AGE_MS),
    feed: await storage.changeFeed.since(0),
    feedSeq: await storage.changeFeed.currentSeq(),
    lease: await storage.monitorLease.get(),
    locks: await Promise.all((keys.projectIds ?? []).map((id) => storage.projectLocks.holder(id, now))),
    sampleCancellations: await Promise.all(
      (keys.sampleJobIds ?? []).map((id) => storage.sampleJobs.getCanceledAt(id)),
    ),
  }
}

// --- Fixtures --------------------------------------------------------------------

export const HASH_A = 'a'.repeat(64)
export const HASH_B = 'b'.repeat(64)
export const HASH_C = 'c'.repeat(64)

export function approvalInput(
  bindingHash = HASH_A,
  overrides: Partial<NewApprovalRequest> = {},
): NewApprovalRequest {
  return {
    kind: 'deployment',
    binding: {
      deploymentId: 'dep-1',
      selectionHash: 'sel',
      validationId: '0Af000000000001',
      targetEnvironmentId: 'env-prod',
      targetLabel: 'Production',
      testLevel: 'RunLocalTests',
    },
    bindingHash,
    clientIdentity: { name: 'claude', version: '1.0' },
    agentJobId: null,
    requestedAt: '2025-01-01T00:00:00.000Z',
    expiresAt: '2025-01-02T00:00:00.000Z',
    ...overrides,
  }
}

export function auditEntry(overrides: Partial<NewAuditEntry> = {}): NewAuditEntry {
  return {
    kind: 'tool',
    at: '2025-01-01T00:00:00.000Z',
    transport: 'stdio',
    sessionId: 's1',
    clientName: 'claude',
    clientVersion: '1.0',
    toolName: 'list_deployments',
    category: 'read',
    approvalEvent: null,
    channel: null,
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: 5,
    environmentIds: [],
    projectId: null,
    deploymentId: null,
    promotionId: null,
    pipelineRunId: null,
    storyId: null,
    approvalId: null,
    jobId: null,
    summary: 'ok',
    ...overrides,
  }
}

/** An approval lifecycle entry, as ApprovalService writes with each change. */
export function approvalAuditEntry(
  event: NonNullable<NewAuditEntry['approvalEvent']>,
  overrides: Partial<NewAuditEntry> = {},
): NewAuditEntry {
  return auditEntry({
    kind: 'approval',
    toolName: null,
    category: null,
    approvalEvent: event,
    channel: 'agent',
    durationMs: null,
    summary: `approval ${event}`,
    ...overrides,
  })
}

export function jobInput(overrides: Partial<NewAgentJob> = {}): NewAgentJob {
  return {
    id: 'job_aaaaaaaaaaaa',
    kind: 'retrieve',
    mode: 'sample',
    phase: 'starting',
    ownerId: 'owner-1',
    heartbeatAt: CONTRACT_START_MS,
    cancelRequested: false,
    deploymentId: null,
    validationJobId: null,
    promotionId: null,
    projectId: null,
    pipelineRunId: null,
    approvalId: null,
    step: null,
    progress: null,
    storedStatus: 'running',
    result: null,
    errorCode: null,
    errorMessage: null,
    clientName: null,
    clientVersion: null,
    sessionId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    finishedAt: null,
    ...overrides,
  }
}

export function sessionRow(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return {
    sessionId: 'sess-1',
    transport: 'stdio',
    clientName: 'claude',
    clientVersion: '1.0',
    ownerId: 'owner-1',
    startedAt: '2025-01-01T00:00:00.000Z',
    heartbeatAt: CONTRACT_START_MS,
    ...overrides,
  }
}

export function storedResult(text = 'done', structuredContent: Record<string, unknown> = { ok: true }): StoredToolResult {
  return { isError: false, text, structuredContent }
}
