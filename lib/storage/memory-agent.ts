// The agent namespaces of MemoryStorage (mcp-server spec, migration 4).
//
// MemoryAgentStore holds the agent rows and the change feed. MemoryStorage
// owns one and exposes its namespaces, and calls `feed.touch` from the
// methods that write deployments, promotions, pipeline runs, pipelines,
// pipeline stages, and story stage statuses, as the migration 4 triggers do.
//
// It enforces the same rules as the migration 4 schema:
// - agent_settings: one row; booleans; audit retention an integer from 1 to
//   3650 (R23.4, R23.5). A rejected `set` changes nothing.
// - agent_access_levels: one level per (scope, scope id). `fillMissing` only
//   adds `full-with-approval` where no level is stored (R6.5).
// - mcp_token: one row holding a 64-character hash (R3.2). `replace` keeps
//   `createdAt` and sets `rotatedAt` when a row already exists.
// - approvals: ids `AP0001`, ... from one counter that only advances on a
//   successful insert; at most one `pending` row per binding hash (R7.6);
//   `transition` is compare-and-set on the current status; an `audit` entry
//   passed to `create` or `transition` is appended with the change or not at
//   all (R23.3). A missing `approvalId` in that entry is filled with the
//   approval's id.
// - idempotency_keys: keys of 1 to 128 characters, 64-character argument
//   hashes, and the `begin` algorithm of the design (R18).
// - agent_audit: ids from an autoincrement that is never reused; arguments
//   are valid JSON of at most 4096 UTF-8 bytes (R23.2). Lists are newest
//   first with a keyset cursor on id. Purges delete `at < cutoff` only.
// - agent_jobs: unique ids; a result is JSON of at most 16384 bytes.
// - agent_origins: first write wins per (entity, project id, entity id).
//   Orphans (the entity is gone) older than a cutoff are purged.
// - approvals purge: final statuses only (never `pending` or `approved`),
//   `requestedAt < cutoff`.
// - change_feed: one row per (entity, entity id) holding the latest sequence
//   number, which is `max(seq) + 1` over the rows present, as the triggers
//   compute it. Every row-level write counts once, so a method that writes n
//   rows advances the sequence by n.
// - monitor_lease and project_locks: "free, expired, or mine". A row whose
//   `expiresAt <= now` is free. Time is the caller's `now`, so tests control it.
// - sample_job_cancellations: first write wins (R4.12).
//
// Every value going in or out is copied, so callers cannot change stored state.

import type { AgentAccessLevel } from '../../mcp/access/levels'
import type {
  ApprovalPatch,
  ApprovalRequest,
  ApprovalStatus,
  NewApprovalRequest,
} from '../../mcp/approvals/service'
import type { AuditEntry, AuditFilter, NewAuditEntry } from '../../mcp/audit'
import type { IdempotencyRecord } from '../../mcp/idempotency'
import type { AgentJobRecord } from '../../mcp/jobs/service'
import type { ClientIdentity } from '../../mcp/tool'
import type { MonitorLeaseRecord } from '../deployments/monitor-lease'
import {
  applySettingsPatch,
  approvalId,
  assertAuditEntry,
  assertHash,
  assertIdempotencyKey,
  assertJobResult,
  auditPageSize,
  IDEMPOTENCY_STALE_RUNNING_MS,
  IDEMPOTENCY_TTL_MS,
  jobExistsError,
  parseAuditCursor,
  pendingOnCreateError,
  pendingOnTransitionError,
  TERMINAL_APPROVAL_STATUSES,
} from './agent-rules'
import {
  DEFAULT_AGENT_SETTINGS,
  type AccessScope,
  type AgentOriginEntity,
  type AgentSessionRow,
  type AgentSettings,
  type AgentStorage,
} from './types'

/** Change feed entities written by the migration 4, 6, and 7 triggers. */
export type ChangeFeedEntity =
  | 'deployment'
  | 'approval'
  | 'job'
  | 'promotion'
  | 'pipeline_run'
  | 'project'
  | 'org_operation'
  /** Migration_Run and Run_Step writes, keyed by run id (migration 7). */
  | 'migration_run'
  | 'data_comparison'

/** The change feed id of a promotion: promotion ids are unique per project only. */
export function promotionFeedId(projectId: string, promotionId: string): string {
  return `${projectId}:${promotionId}`
}

function copy<T>(value: T): T {
  return structuredClone(value)
}

/** NUL cannot appear in an id. */
function rowKey(...parts: string[]): string {
  return parts.join('\u0000')
}

/** Binary (code unit) order, as SQLite's default collation sorts text. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** An approval row: the record plus `approver_client`, which the record does not expose. */
type ApprovalRow = { seq: number; value: ApprovalRequest; approverClient: string | null }

type OriginRow = {
  clientName: string
  clientVersion: string
  sessionId: string | null
  createdAt: string
}

type LockRow = {
  holderId: string
  operation: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
}

type FeedRow = { entity: string; entityId: string; seq: number }

export class MemoryAgentStore {
  private seq = 0
  private settingsRow: AgentSettings = { ...DEFAULT_AGENT_SETTINGS }
  private readonly levelRows = new Map<string, { scope: AccessScope; scopeId: string; level: AgentAccessLevel }>()
  private tokenRow: { hash: string; createdAt: string; rotatedAt: string | null } | null = null
  private approvalCounter = 1
  private readonly approvalRows = new Map<string, ApprovalRow>()
  private readonly idempotencyRows = new Map<string, IdempotencyRecord>()
  private auditCounter = 0
  private readonly auditRows = new Map<number, AuditEntry>()
  private readonly jobRows = new Map<string, { seq: number; value: AgentJobRecord }>()
  private readonly originRows = new Map<string, OriginRow>()
  private readonly sessionRows = new Map<string, AgentSessionRow>()
  private readonly feedRows = new Map<string, FeedRow>()
  private feedMax = 0
  private leaseRow: MonitorLeaseRecord | null = null
  private readonly lockRows = new Map<string, LockRow>()
  private readonly sampleCancellations = new Map<string, number>()

  /**
   * `timestamp` gives the ISO-8601 time for rows whose time the caller does not pass.
   * `entityExists` tells whether the deployment, story, or promotion of an
   * origin row still exists (deployments use the project id ''); it decides
   * which origins are orphans. Without it no origin counts as an orphan.
   */
  constructor(
    private readonly timestamp: () => string,
    private readonly entityExists: (entity: AgentOriginEntity, projectId: string, entityId: string) => boolean = () =>
      true,
  ) {}

  private nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  // --- Change feed --------------------------------------------------------

  readonly feed = {
    /**
     * Records `rows` row-level writes of one entity, as `rows` trigger firings
     * would: each sets the entity's seq to `max(seq) + 1`.
     */
    touch: (entity: ChangeFeedEntity, entityId: string, rows = 1): void => {
      if (rows <= 0) return
      this.feedMax += rows
      this.feedRows.set(rowKey(entity, entityId), { entity, entityId, seq: this.feedMax })
    },
  }

  readonly changeFeed: AgentStorage['changeFeed'] = {
    currentSeq: async () => this.feedMax,

    since: async (seq) =>
      [...this.feedRows.values()]
        .filter((row) => row.seq > seq)
        .sort((a, b) => a.seq - b.seq)
        .map((row) => ({ ...row })),

    purgeOlderThan: async (cutoffSeq) => {
      let removed = 0
      for (const [key, row] of this.feedRows) {
        if (row.seq < cutoffSeq) {
          this.feedRows.delete(key)
          removed += 1
        }
      }
      // The next seq is max(seq) + 1 over the rows that remain.
      this.feedMax = 0
      for (const row of this.feedRows.values()) this.feedMax = Math.max(this.feedMax, row.seq)
      return removed
    },
  }

  // --- Settings, access levels, token --------------------------------------

  readonly agentSettings: AgentStorage['agentSettings'] = {
    get: async () => ({ ...this.settingsRow }),

    set: async (patch) => {
      const next = applySettingsPatch(this.settingsRow, patch)
      this.settingsRow = next
      return { ...next }
    },
  }

  readonly accessLevels: AgentStorage['accessLevels'] = {
    get: async (scope, scopeId) => this.levelRows.get(rowKey(scope, scopeId))?.level ?? null,

    list: async (scope) =>
      [...this.levelRows.values()]
        .filter((row) => scope === undefined || row.scope === scope)
        .sort((a, b) => compareCodeUnits(a.scope, b.scope) || compareCodeUnits(a.scopeId, b.scopeId))
        .map((row) => ({ ...row })),

    set: async (scope, scopeId, level) => {
      this.levelRows.set(rowKey(scope, scopeId), { scope, scopeId, level })
    },

    fillMissing: async (scope, ids) => {
      const added: string[] = []
      for (const scopeId of ids) {
        const key = rowKey(scope, scopeId)
        if (this.levelRows.has(key)) continue
        this.levelRows.set(key, { scope, scopeId, level: 'full-with-approval' })
        added.push(scopeId)
      }
      return added
    },

    remove: async (scope, scopeId) => {
      this.levelRows.delete(rowKey(scope, scopeId))
    },
  }

  readonly mcpToken: AgentStorage['mcpToken'] = {
    get: async () => (this.tokenRow ? { ...this.tokenRow } : null),

    replace: async (hash, now) => {
      assertHash(hash, 'The token hash')
      this.tokenRow = this.tokenRow
        ? { hash, createdAt: this.tokenRow.createdAt, rotatedAt: now }
        : { hash, createdAt: now, rotatedAt: null }
    },
  }

  // --- Approvals ------------------------------------------------------------

  private pendingByBinding(bindingHash: string, exceptId: string | null): ApprovalRow | null {
    for (const row of this.approvalRows.values()) {
      if (row.value.id === exceptId) continue
      if (row.value.status === 'pending' && row.value.bindingHash === bindingHash) return row
    }
    return null
  }

  /** Appends an audit entry; the entry must already be checked. */
  private insertAudit(entry: NewAuditEntry): AuditEntry {
    this.auditCounter += 1
    const stored: AuditEntry = { ...copy(entry), id: this.auditCounter }
    this.auditRows.set(stored.id, stored)
    return copy(stored)
  }

  private withApprovalId(audit: NewAuditEntry | undefined, id: string): NewAuditEntry | undefined {
    if (!audit) return undefined
    return { ...audit, approvalId: audit.approvalId ?? id }
  }

  readonly approvals: AgentStorage['approvals'] = {
    create: async (input: NewApprovalRequest, audit) => {
      assertHash(input.bindingHash, 'The binding hash')
      if (audit) assertAuditEntry(audit)
      const existing = this.pendingByBinding(input.bindingHash, null)
      if (existing) throw pendingOnCreateError(existing.value.id)
      const id = approvalId(this.approvalCounter)
      this.approvalCounter += 1
      const request: ApprovalRequest = {
        id,
        kind: input.kind,
        status: 'pending',
        binding: copy(input.binding),
        bindingHash: input.bindingHash,
        clientIdentity: input.clientIdentity ? { ...input.clientIdentity } : null,
        agentJobId: input.agentJobId,
        requestedAt: input.requestedAt,
        expiresAt: input.expiresAt,
        decidedAt: null,
        approverChannel: null,
        failureReasons: [],
        invalidatedBy: null,
      }
      this.approvalRows.set(id, { seq: this.nextSeq(), value: request, approverClient: null })
      this.feed.touch('approval', id)
      const entry = this.withApprovalId(audit, id)
      if (entry) this.insertAudit(entry)
      return copy(request)
    },

    get: async (id) => {
      const row = this.approvalRows.get(id)
      return row ? copy(row.value) : null
    },

    findPendingByBinding: async (bindingHash) => {
      const row = this.pendingByBinding(bindingHash, null)
      return row ? copy(row.value) : null
    },

    list: async (filter = {}) => {
      const rows = [...this.approvalRows.values()]
        .filter((row) => !filter.status || filter.status.includes(row.value.status))
        .filter(
          (row) =>
            filter.deploymentId === undefined || row.value.binding.deploymentId === filter.deploymentId,
        )
        .sort(
          (a, b) =>
            compareCodeUnits(b.value.requestedAt, a.value.requestedAt) ||
            compareCodeUnits(b.value.id, a.value.id),
        )
      const kept = filter.limit === undefined ? rows : rows.slice(0, Math.max(0, filter.limit))
      return kept.map((row) => copy(row.value))
    },

    transition: async (id, from: readonly ApprovalStatus[], to, patch: ApprovalPatch = {}, audit, guard) => {
      const row = this.approvalRows.get(id)
      if (!row || !from.includes(row.value.status)) return null
      if (guard?.expiresAfter !== undefined && !(row.value.expiresAt > guard.expiresAfter)) return null
      if (audit) assertAuditEntry(audit)
      if (to === 'pending' && this.pendingByBinding(row.value.bindingHash, id)) {
        throw pendingOnTransitionError()
      }
      const { approverClient, ...fields } = patch
      const next: ApprovalRequest = { ...row.value, ...copy(fields), status: to }
      // `undefined` in the patch means "leave as is", as a SQL coalesce would.
      for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
        if (fields[key] === undefined) (next as Record<string, unknown>)[key] = row.value[key]
      }
      row.value = next
      if (approverClient !== undefined) row.approverClient = approverClient
      this.feed.touch('approval', id)
      const entry = this.withApprovalId(audit, id)
      if (entry) this.insertAudit(entry)
      return copy(next)
    },

    dueForExpiry: async (now) =>
      [...this.approvalRows.values()]
        .filter((row) => row.value.status === 'pending' && row.value.expiresAt <= now)
        .sort(
          (a, b) =>
            compareCodeUnits(a.value.expiresAt, b.value.expiresAt) ||
            compareCodeUnits(a.value.id, b.value.id),
        )
        .map((row) => copy(row.value)),

    purgeTerminalOlderThan: async (cutoff) => {
      let removed = 0
      for (const [id, row] of this.approvalRows) {
        if (TERMINAL_APPROVAL_STATUSES.includes(row.value.status) && row.value.requestedAt < cutoff) {
          this.approvalRows.delete(id)
          removed += 1
        }
      }
      return removed
    },
  }

  // --- Idempotency ----------------------------------------------------------

  private insertIdempotency(key: string, toolName: string, argsHash: string, now: string): void {
    this.idempotencyRows.set(key, {
      key,
      toolName,
      argsHash,
      state: 'running',
      result: null,
      createdAt: now,
      completedAt: null,
    })
  }

  readonly idempotency: AgentStorage['idempotency'] = {
    begin: async (key, toolName, argsHash, now) => {
      assertIdempotencyKey(key)
      assertHash(argsHash, 'The arguments hash')
      const row = this.idempotencyRows.get(key)
      if (!row) {
        this.insertIdempotency(key, toolName, argsHash, now)
        return { state: 'new' }
      }
      const age = Date.parse(now) - Date.parse(row.createdAt)
      if (age > IDEMPOTENCY_TTL_MS) {
        this.insertIdempotency(key, toolName, argsHash, now)
        return { state: 'new' }
      }
      if (row.toolName !== toolName || row.argsHash !== argsHash) return { state: 'conflict' }
      if (row.state === 'done' && row.result) return { state: 'replay', result: copy(row.result) }
      if (age > IDEMPOTENCY_STALE_RUNNING_MS) {
        this.insertIdempotency(key, toolName, argsHash, now)
        return { state: 'new' }
      }
      return { state: 'in_flight' }
    },

    complete: async (key, result, now) => {
      const row = this.idempotencyRows.get(key)
      if (!row || row.state !== 'running') return
      this.idempotencyRows.set(key, { ...row, state: 'done', result: copy(result), completedAt: now })
    },

    release: async (key) => {
      if (this.idempotencyRows.get(key)?.state === 'running') this.idempotencyRows.delete(key)
    },

    get: async (key) => {
      const row = this.idempotencyRows.get(key)
      return row ? copy(row) : null
    },

    purgeOlderThan: async (cutoff) => {
      let removed = 0
      for (const [key, row] of this.idempotencyRows) {
        if (row.createdAt < cutoff) {
          this.idempotencyRows.delete(key)
          removed += 1
        }
      }
      return removed
    },
  }

  // --- Audit ----------------------------------------------------------------

  readonly agentAudit: AgentStorage['agentAudit'] = {
    append: async (entry) => {
      assertAuditEntry(entry)
      return this.insertAudit(entry)
    },

    list: async (filter: AuditFilter) => {
      const before = parseAuditCursor(filter.cursor)
      const limit = auditPageSize(filter.limit)
      const matches = [...this.auditRows.values()]
        .filter((e) => e.id < before)
        .filter((e) => filter.client === undefined || e.clientName === filter.client)
        .filter((e) => filter.tool === undefined || e.toolName === filter.tool)
        .filter((e) => filter.outcome === undefined || e.outcome === filter.outcome)
        .filter((e) => filter.kind === undefined || e.kind === filter.kind)
        .filter((e) => filter.since === undefined || e.at >= filter.since)
        .filter((e) => filter.until === undefined || e.at <= filter.until)
        .filter((e) => filter.relatedId === undefined || isRelated(e, filter.relatedId))
        .sort((a, b) => b.id - a.id)
      const items = matches.slice(0, limit)
      const nextCursor = matches.length > limit ? String(items[items.length - 1].id) : null
      return { items: items.map(copy), nextCursor }
    },

    purgeOlderThan: async (cutoff) => {
      let removed = 0
      for (const [id, entry] of this.auditRows) {
        if (entry.at < cutoff) {
          this.auditRows.delete(id)
          removed += 1
        }
      }
      return removed
    },
  }

  // --- Agent jobs -------------------------------------------------------------

  private sortedJobs(filter: (job: AgentJobRecord) => boolean): AgentJobRecord[] {
    return [...this.jobRows.values()]
      .filter((row) => filter(row.value))
      .sort((a, b) => compareCodeUnits(a.value.createdAt, b.value.createdAt) || a.seq - b.seq)
      .map((row) => copy(row.value))
  }

  readonly agentJobs: AgentStorage['agentJobs'] = {
    create: async (record) => {
      if (this.jobRows.has(record.id)) throw jobExistsError(record.id)
      assertJobResult(record.result)
      const job: AgentJobRecord = { ...copy(record), updatedAt: record.createdAt }
      this.jobRows.set(job.id, { seq: this.nextSeq(), value: job })
      this.feed.touch('job', job.id)
      return copy(job)
    },

    get: async (id) => {
      const row = this.jobRows.get(id)
      return row ? copy(row.value) : null
    },

    update: async (id, patch) => {
      const row = this.jobRows.get(id)
      if (!row) return null
      const next: AgentJobRecord = { ...row.value, updatedAt: this.timestamp() }
      for (const [key, value] of Object.entries(copy(patch))) {
        if (value !== undefined) (next as Record<string, unknown>)[key] = value
      }
      next.id = row.value.id
      assertJobResult(next.result)
      row.value = next
      this.feed.touch('job', id)
      return copy(next)
    },

    heartbeat: async (id, ownerId, now) => {
      const row = this.jobRows.get(id)
      if (!row || row.value.ownerId !== ownerId) return
      row.value = { ...row.value, heartbeatAt: now }
      this.feed.touch('job', id)
    },

    findByDeployment: async (deploymentId) => this.sortedJobs((job) => job.deploymentId === deploymentId),

    listActive: async () => this.sortedJobs((job) => job.storedStatus === 'running'),

    purgeFinishedOlderThan: async (cutoff) => {
      let removed = 0
      for (const [id, row] of this.jobRows) {
        const job = row.value
        if (job.storedStatus !== 'running' && job.finishedAt !== null && job.finishedAt < cutoff) {
          this.jobRows.delete(id)
          removed += 1
        }
      }
      return removed
    },
  }

  // --- Origins and sessions ----------------------------------------------------

  readonly agentOrigins: AgentStorage['agentOrigins'] = {
    record: async (entity, projectId, entityId, client, sessionId) => {
      // client_name is not null: a call with no Client_Identity records nothing.
      if (!client) return
      const key = rowKey(entity, projectId, entityId)
      if (this.originRows.has(key)) return
      this.originRows.set(key, {
        clientName: client.name,
        clientVersion: client.version,
        sessionId,
        createdAt: this.timestamp(),
      })
    },

    get: async (entity: AgentOriginEntity, projectId, ids) => {
      const found = new Map<string, ClientIdentity>()
      for (const id of ids) {
        const row = this.originRows.get(rowKey(entity, projectId, id))
        if (row) found.set(id, { name: row.clientName, version: row.clientVersion })
      }
      return found
    },

    purgeOrphansOlderThan: async (cutoff) => {
      let removed = 0
      for (const [key, row] of this.originRows) {
        if (row.createdAt >= cutoff) continue
        const [entity, projectId, entityId] = key.split('\u0000') as [AgentOriginEntity, string, string]
        if (this.entityExists(entity, projectId, entityId)) continue
        this.originRows.delete(key)
        removed += 1
      }
      return removed
    },
  }

  readonly agentSessions: AgentStorage['agentSessions'] = {
    upsert: async (row) => {
      this.sessionRows.set(row.sessionId, { ...row })
    },

    heartbeat: async (sessionId, now) => {
      const row = this.sessionRows.get(sessionId)
      if (row) this.sessionRows.set(sessionId, { ...row, heartbeatAt: now })
    },

    remove: async (sessionId) => {
      this.sessionRows.delete(sessionId)
    },

    listLive: async (now, maxAgeMs) =>
      [...this.sessionRows.values()]
        .filter((row) => now - row.heartbeatAt <= maxAgeMs)
        .sort(
          (a, b) =>
            compareCodeUnits(a.startedAt, b.startedAt) || compareCodeUnits(a.sessionId, b.sessionId),
        )
        .map((row) => ({ ...row })),

    purgeStale: async (now, maxAgeMs) => {
      let removed = 0
      for (const [id, row] of this.sessionRows) {
        if (now - row.heartbeatAt > maxAgeMs) {
          this.sessionRows.delete(id)
          removed += 1
        }
      }
      return removed
    },
  }

  // --- Monitor lease, project locks, sample jobs -------------------------------

  readonly monitorLease: AgentStorage['monitorLease'] = {
    acquireOrRenew: async ({ ownerId, ownerKind, pid, now, ttlMs }) => {
      const current = this.leaseRow
      if (current && current.ownerId !== ownerId && current.expiresAt > now) return false
      this.leaseRow = {
        ownerId,
        ownerKind,
        pid,
        acquiredAt: current && current.ownerId === ownerId ? current.acquiredAt : now,
        renewedAt: now,
        expiresAt: now + ttlMs,
      }
      return true
    },

    release: async (ownerId) => {
      if (this.leaseRow?.ownerId === ownerId) this.leaseRow = null
    },

    get: async () => (this.leaseRow ? { ...this.leaseRow } : null),
  }

  readonly projectLocks: AgentStorage['projectLocks'] = {
    acquire: async ({ projectId, holderId, operation, now, ttlMs }) => {
      const current = this.lockRows.get(projectId)
      if (current && current.holderId !== holderId && current.expiresAt > now) {
        return {
          ok: false,
          heldBy: { operation: current.operation, since: new Date(current.acquiredAt).toISOString() },
        }
      }
      this.lockRows.set(projectId, {
        holderId,
        operation,
        acquiredAt: current && current.holderId === holderId ? current.acquiredAt : now,
        renewedAt: now,
        expiresAt: now + ttlMs,
      })
      return { ok: true }
    },

    renew: async (projectId, holderId, now, ttlMs) => {
      const current = this.lockRows.get(projectId)
      if (!current || current.holderId !== holderId) return false
      this.lockRows.set(projectId, { ...current, renewedAt: now, expiresAt: now + ttlMs })
      return true
    },

    release: async (projectId, holderId) => {
      if (this.lockRows.get(projectId)?.holderId === holderId) this.lockRows.delete(projectId)
    },

    holder: async (projectId, now) => {
      const current = this.lockRows.get(projectId)
      if (!current || current.expiresAt <= now) return null
      return { operation: current.operation, since: new Date(current.acquiredAt).toISOString() }
    },
  }

  readonly sampleJobs: AgentStorage['sampleJobs'] = {
    getCanceledAt: async (jobId) => this.sampleCancellations.get(jobId) ?? null,

    setCanceled: async (jobId, canceledAt) => {
      if (!this.sampleCancellations.has(jobId)) this.sampleCancellations.set(jobId, canceledAt)
    },
  }
}

/** True when `id` is one of the entry's related record ids (R25.7). */
function isRelated(entry: AuditEntry, id: string): boolean {
  return (
    entry.deploymentId === id ||
    entry.promotionId === id ||
    entry.pipelineRunId === id ||
    entry.storyId === id ||
    entry.approvalId === id ||
    entry.jobId === id
  )
}
