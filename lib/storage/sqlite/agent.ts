// The agent namespaces of SqliteStorage (mcp-server spec, migration 4).
//
// They behave exactly as MemoryAgentStore (../memory-agent.ts); the checks
// both run before a write are in ../agent-rules.ts, and the migration 4
// CHECKs and indexes are the backstop. Notes on the SQLite side:
// - Every statement is prepared once through SqliteStorage's cache.
// - monitorLease.acquireOrRenew and projectLocks.acquire are one upsert each
//   whose `where` encodes "free, expired, or mine", judged by changes().
//   Re-acquiring by the same owner or holder keeps `acquired_at`.
// - approvals.create reads and advances `approval_counters` in the insert's
//   transaction, so a refused insert uses no number. A conflict on
//   `approvals_one_pending_per_binding` rolls the transaction back and is
//   reported as StorageConstraintError `approval_pending_exists` naming the
//   pending request, as MemoryStorage does; ApprovalService.request reads that
//   request back (R7.6). An `audit` entry is inserted in the same transaction
//   as each approval change (R23.3).
// - idempotency.begin runs under BEGIN IMMEDIATE, so two processes cannot both
//   see `new` for one key (R18).
// - agentAudit.list is newest first with a keyset cursor on `id` (R23.7).
// - change_feed is written by the migration 4 triggers only.
// - Times this store reads from the storage clock are read exactly where
//   MemoryAgentStore reads its clock, so equivalence tests see equal values.

import type { SQLInputValue } from 'node:sqlite'
import type { AgentAccessLevel } from '../../../mcp/access/levels'
import type {
  ApprovalPatch,
  ApprovalRequest,
  ApprovalStatus,
  NewApprovalRequest,
} from '../../../mcp/approvals/service'
import type { AuditEntry, AuditFilter, NewAuditEntry } from '../../../mcp/audit'
import type { IdempotencyRecord, StoredToolResult } from '../../../mcp/idempotency'
import type { AgentJobRecord } from '../../../mcp/jobs/service'
import type { ClientIdentity } from '../../../mcp/tool'
import type { MonitorLeaseRecord } from '../../deployments/monitor-lease'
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
} from '../agent-rules'
import type { AccessScope, AgentSessionRow, AgentSettings, AgentStorage } from '../types'

/** SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY. */
const UNIQUE_CODES = new Set([2067, 1555])

type Row = Record<string, SQLInputValue>

/** What the store needs from SqliteStorage: its statement cache, transaction, and clock. */
export type SqliteAgentDeps = {
  one<T>(sql: string, ...params: SQLInputValue[]): T | null
  all<T>(sql: string, ...params: SQLInputValue[]): T[]
  run(sql: string, ...params: SQLInputValue[]): number
  runNamed(sql: string, params: Row): number
  transaction<T>(fn: () => T): T
  timestamp(): string
}

function isUniqueConflict(error: unknown): boolean {
  return error instanceof Error && UNIQUE_CODES.has((error as { errcode?: number }).errcode ?? -1)
}

/**
 * Wall-clock time for `updated_at` columns MemoryAgentStore has no
 * counterpart for and never reads back, so the storage clock is read the same
 * number of times in both backends.
 */
function wallClock(): string {
  return new Date().toISOString()
}

function bool(value: boolean): number {
  return value ? 1 : 0
}

// --- Row shapes ---------------------------------------------------------------

type SettingsRow = {
  enabled: number
  http_enabled: number
  elicitation_approval: number
  audit_retention_days: number
}

type ApprovalRow = {
  id: string
  kind: ApprovalRequest['kind']
  status: ApprovalStatus
  deployment_id: string
  project_id: string | null
  promotion_id: string | null
  selection_hash: string
  validation_id: string
  target_environment_id: string
  target_label: string
  test_level: ApprovalRequest['binding']['testLevel']
  branch_commit: string | null
  binding_hash: string
  client_name: string | null
  client_version: string | null
  agent_job_id: string | null
  requested_at: string
  expires_at: string
  decided_at: string | null
  approver_channel: ApprovalRequest['approverChannel']
  failure_reasons: string
  invalidated_by: ApprovalRequest['invalidatedBy']
}

type IdempotencyRow = {
  key: string
  tool_name: string
  args_hash: string
  state: 'running' | 'done'
  result: string | null
  created_at: string
  completed_at: string | null
}

type AuditRow = {
  id: number
  kind: NewAuditEntry['kind']
  at: string
  transport: NewAuditEntry['transport']
  session_id: string | null
  client_name: string | null
  client_version: string | null
  tool_name: string | null
  category: NewAuditEntry['category']
  approval_event: NewAuditEntry['approvalEvent']
  channel: NewAuditEntry['channel']
  outcome: NewAuditEntry['outcome']
  error_code: NewAuditEntry['errorCode']
  arguments_json: string
  arguments_truncated: number
  duration_ms: number | null
  environment_ids: string
  project_id: string | null
  deployment_id: string | null
  promotion_id: string | null
  pipeline_run_id: string | null
  story_id: string | null
  approval_id: string | null
  job_id: string | null
  summary: string
}

type JobRow = {
  id: string
  kind: AgentJobRecord['kind']
  mode: AgentJobRecord['mode']
  phase: AgentJobRecord['phase']
  owner_id: string
  heartbeat_at: number
  cancel_requested: number
  deployment_id: string | null
  validation_job_id: string | null
  promotion_id: string | null
  project_id: string | null
  pipeline_run_id: string | null
  approval_id: string | null
  step: string | null
  progress_done: number | null
  progress_total: number | null
  stored_status: AgentJobRecord['storedStatus']
  result: string | null
  error_code: AgentJobRecord['errorCode']
  error_message: string | null
  client_name: string | null
  client_version: string | null
  session_id: string | null
  created_at: string
  updated_at: string
  finished_at: string | null
}

type SessionRow = {
  session_id: string
  transport: AgentSessionRow['transport']
  client_name: string | null
  client_version: string | null
  owner_id: string
  started_at: string
  heartbeat_at: number
}

type LeaseRow = {
  owner_id: string
  owner_kind: MonitorLeaseRecord['ownerKind']
  pid: number
  acquired_at: number
  renewed_at: number
  expires_at: number
}

type LockRow = { operation: string; acquired_at: number }

// --- Row mapping --------------------------------------------------------------

function toApproval(row: ApprovalRow): ApprovalRequest {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    binding: {
      deploymentId: row.deployment_id,
      selectionHash: row.selection_hash,
      validationId: row.validation_id,
      targetEnvironmentId: row.target_environment_id,
      targetLabel: row.target_label,
      testLevel: row.test_level,
      ...(row.promotion_id !== null
        ? {
            promotion: {
              projectId: row.project_id ?? '',
              promotionId: row.promotion_id,
              branchCommit: row.branch_commit ?? '',
            },
          }
        : {}),
    },
    bindingHash: row.binding_hash,
    clientIdentity:
      row.client_name === null ? null : { name: row.client_name, version: row.client_version ?? '' },
    agentJobId: row.agent_job_id,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    approverChannel: row.approver_channel,
    failureReasons: JSON.parse(row.failure_reasons) as string[],
    invalidatedBy: row.invalidated_by,
  }
}

function toIdempotency(row: IdempotencyRow): IdempotencyRecord {
  return {
    key: row.key,
    toolName: row.tool_name,
    argsHash: row.args_hash,
    state: row.state,
    result: row.result === null ? null : (JSON.parse(row.result) as StoredToolResult),
    createdAt: row.created_at,
    completedAt: row.completed_at,
  }
}

function toAudit(row: AuditRow): AuditEntry {
  return {
    id: Number(row.id),
    kind: row.kind,
    at: row.at,
    transport: row.transport,
    sessionId: row.session_id,
    clientName: row.client_name,
    clientVersion: row.client_version,
    toolName: row.tool_name,
    category: row.category,
    approvalEvent: row.approval_event,
    channel: row.channel,
    outcome: row.outcome,
    errorCode: row.error_code,
    argumentsJson: row.arguments_json,
    argumentsTruncated: Number(row.arguments_truncated) === 1,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    environmentIds: JSON.parse(row.environment_ids) as string[],
    projectId: row.project_id,
    deploymentId: row.deployment_id,
    promotionId: row.promotion_id,
    pipelineRunId: row.pipeline_run_id,
    storyId: row.story_id,
    approvalId: row.approval_id,
    jobId: row.job_id,
    summary: row.summary,
  }
}

function toJob(row: JobRow): AgentJobRecord {
  return {
    id: row.id,
    kind: row.kind,
    mode: row.mode,
    phase: row.phase,
    ownerId: row.owner_id,
    heartbeatAt: Number(row.heartbeat_at),
    cancelRequested: Number(row.cancel_requested) === 1,
    deploymentId: row.deployment_id,
    validationJobId: row.validation_job_id,
    promotionId: row.promotion_id,
    projectId: row.project_id,
    pipelineRunId: row.pipeline_run_id,
    approvalId: row.approval_id,
    step: row.step,
    progress:
      row.progress_done === null
        ? null
        : {
            done: Number(row.progress_done),
            total: row.progress_total === null ? null : Number(row.progress_total),
          },
    storedStatus: row.stored_status,
    result: row.result === null ? null : (JSON.parse(row.result) as AgentJobRecord['result']),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    clientName: row.client_name,
    clientVersion: row.client_version,
    sessionId: row.session_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  }
}

function jobParams(job: AgentJobRecord): Row {
  return {
    id: job.id,
    kind: job.kind,
    mode: job.mode,
    phase: job.phase,
    ownerId: job.ownerId,
    heartbeatAt: job.heartbeatAt,
    cancelRequested: bool(job.cancelRequested),
    deploymentId: job.deploymentId,
    validationJobId: job.validationJobId,
    promotionId: job.promotionId,
    projectId: job.projectId,
    pipelineRunId: job.pipelineRunId,
    approvalId: job.approvalId,
    step: job.step,
    progressDone: job.progress ? job.progress.done : null,
    progressTotal: job.progress ? job.progress.total : null,
    storedStatus: job.storedStatus,
    result: job.result === null ? null : JSON.stringify(job.result),
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    clientName: job.clientName,
    clientVersion: job.clientVersion,
    sessionId: job.sessionId,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
  }
}

function toSession(row: SessionRow): AgentSessionRow {
  return {
    sessionId: row.session_id,
    transport: row.transport,
    clientName: row.client_name,
    clientVersion: row.client_version,
    ownerId: row.owner_id,
    startedAt: row.started_at,
    heartbeatAt: Number(row.heartbeat_at),
  }
}

function lockHolder(row: LockRow) {
  return { operation: row.operation, since: new Date(Number(row.acquired_at)).toISOString() }
}

/** Approval patch fields and their columns; `undefined` in a patch leaves the column as is. */
const APPROVAL_PATCH_COLUMNS = {
  decidedAt: 'decided_at',
  approverChannel: 'approver_channel',
  failureReasons: 'failure_reasons',
  invalidatedBy: 'invalidated_by',
  agentJobId: 'agent_job_id',
  approverClient: 'approver_client',
} as const satisfies Record<keyof ApprovalPatch, string>

// --- SQL ----------------------------------------------------------------------

const INSERT_AUDIT = `INSERT INTO agent_audit (
    kind, at, transport, session_id, client_name, client_version, tool_name, category,
    approval_event, channel, outcome, error_code, arguments_json, arguments_truncated,
    duration_ms, environment_ids, project_id, deployment_id, promotion_id, pipeline_run_id,
    story_id, approval_id, job_id, summary
  ) VALUES (
    :kind, :at, :transport, :sessionId, :clientName, :clientVersion, :toolName, :category,
    :approvalEvent, :channel, :outcome, :errorCode, :argumentsJson, :argumentsTruncated,
    :durationMs, :environmentIds, :projectId, :deploymentId, :promotionId, :pipelineRunId,
    :storyId, :approvalId, :jobId, :summary
  )`

const UPSERT_LEASE = `INSERT INTO monitor_lease (id, owner_id, owner_kind, pid, acquired_at, renewed_at, expires_at)
  VALUES (1, :owner, :kind, :pid, :now, :now, :now + :ttl)
  ON CONFLICT (id) DO UPDATE SET
    owner_id    = excluded.owner_id,
    owner_kind  = excluded.owner_kind,
    pid         = excluded.pid,
    acquired_at = CASE WHEN monitor_lease.owner_id = excluded.owner_id
                       THEN monitor_lease.acquired_at ELSE excluded.acquired_at END,
    renewed_at  = excluded.renewed_at,
    expires_at  = excluded.expires_at
  WHERE monitor_lease.owner_id = excluded.owner_id
     OR monitor_lease.expires_at <= :now`

const UPSERT_LOCK = `INSERT INTO project_locks (project_id, holder_id, operation, acquired_at, renewed_at, expires_at)
  VALUES (:project, :holder, :op, :now, :now, :now + :ttl)
  ON CONFLICT (project_id) DO UPDATE SET
    holder_id   = excluded.holder_id,
    operation   = excluded.operation,
    acquired_at = CASE WHEN project_locks.holder_id = excluded.holder_id
                       THEN project_locks.acquired_at ELSE excluded.acquired_at END,
    renewed_at  = excluded.renewed_at,
    expires_at  = excluded.expires_at
  WHERE project_locks.holder_id = excluded.holder_id
     OR project_locks.expires_at <= :now`

const UPDATE_JOB = `UPDATE agent_jobs SET
    kind = :kind, mode = :mode, phase = :phase, owner_id = :ownerId, heartbeat_at = :heartbeatAt,
    cancel_requested = :cancelRequested, deployment_id = :deploymentId,
    validation_job_id = :validationJobId, promotion_id = :promotionId, project_id = :projectId,
    pipeline_run_id = :pipelineRunId, approval_id = :approvalId, step = :step,
    progress_done = :progressDone, progress_total = :progressTotal, stored_status = :storedStatus,
    result = :result, error_code = :errorCode, error_message = :errorMessage,
    client_name = :clientName, client_version = :clientVersion, session_id = :sessionId,
    created_at = :createdAt, updated_at = :updatedAt, finished_at = :finishedAt
  WHERE id = :id`

const INSERT_JOB = `INSERT INTO agent_jobs (
    id, kind, mode, phase, owner_id, heartbeat_at, cancel_requested, deployment_id,
    validation_job_id, promotion_id, project_id, pipeline_run_id, approval_id, step,
    progress_done, progress_total, stored_status, result, error_code, error_message,
    client_name, client_version, session_id, created_at, updated_at, finished_at
  ) VALUES (
    :id, :kind, :mode, :phase, :ownerId, :heartbeatAt, :cancelRequested, :deploymentId,
    :validationJobId, :promotionId, :projectId, :pipelineRunId, :approvalId, :step,
    :progressDone, :progressTotal, :storedStatus, :result, :errorCode, :errorMessage,
    :clientName, :clientVersion, :sessionId, :createdAt, :updatedAt, :finishedAt
  )`

const REPLACE_IDEMPOTENCY = `UPDATE idempotency_keys
  SET tool_name = ?, args_hash = ?, state = 'running', result = NULL, created_at = ?, completed_at = NULL
  WHERE key = ?`

export class SqliteAgentStore {
  constructor(private readonly db: SqliteAgentDeps) {}

  // --- Settings, access levels, token --------------------------------------

  private settingsRow(): AgentSettings {
    const row = this.db.one<SettingsRow>(
      'SELECT enabled, http_enabled, elicitation_approval, audit_retention_days FROM agent_settings WHERE id = 1',
    )
    if (!row) throw new Error('agent_settings has no row; migration 4 did not run.')
    return {
      enabled: Number(row.enabled) === 1,
      httpEnabled: Number(row.http_enabled) === 1,
      elicitationApproval: Number(row.elicitation_approval) === 1,
      auditRetentionDays: Number(row.audit_retention_days),
    }
  }

  readonly agentSettings: AgentStorage['agentSettings'] = {
    get: async () => this.settingsRow(),

    set: async (patch) =>
      this.db.transaction(() => {
        const next = applySettingsPatch(this.settingsRow(), patch)
        this.db.run(
          `UPDATE agent_settings
           SET enabled = ?, http_enabled = ?, elicitation_approval = ?, audit_retention_days = ?, updated_at = ?
           WHERE id = 1`,
          bool(next.enabled),
          bool(next.httpEnabled),
          bool(next.elicitationApproval),
          next.auditRetentionDays,
          wallClock(),
        )
        return next
      }),
  }

  readonly accessLevels: AgentStorage['accessLevels'] = {
    get: async (scope, scopeId) =>
      this.db.one<{ level: AgentAccessLevel }>(
        'SELECT level FROM agent_access_levels WHERE scope = ? AND scope_id = ?',
        scope,
        scopeId,
      )?.level ?? null,

    list: async (scope) => {
      const rows =
        scope === undefined
          ? this.db.all<{ scope: AccessScope; scope_id: string; level: AgentAccessLevel }>(
              'SELECT scope, scope_id, level FROM agent_access_levels ORDER BY scope, scope_id',
            )
          : this.db.all<{ scope: AccessScope; scope_id: string; level: AgentAccessLevel }>(
              'SELECT scope, scope_id, level FROM agent_access_levels WHERE scope = ? ORDER BY scope, scope_id',
              scope,
            )
      return rows.map((row) => ({ scope: row.scope, scopeId: row.scope_id, level: row.level }))
    },

    set: async (scope, scopeId, level) => {
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO agent_access_levels (scope, scope_id, level, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (scope, scope_id) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`,
          scope,
          scopeId,
          level,
          wallClock(),
        )
      })
    },

    fillMissing: async (scope, ids) =>
      this.db.transaction(() => {
        const added: string[] = []
        for (const scopeId of ids) {
          const inserted = this.db.run(
            `INSERT INTO agent_access_levels (scope, scope_id, level, updated_at)
             VALUES (?, ?, 'full-with-approval', ?)
             ON CONFLICT (scope, scope_id) DO NOTHING`,
            scope,
            scopeId,
            wallClock(),
          )
          if (inserted === 1) added.push(scopeId)
        }
        return added
      }),

    remove: async (scope, scopeId) => {
      this.db.transaction(() => {
        this.db.run('DELETE FROM agent_access_levels WHERE scope = ? AND scope_id = ?', scope, scopeId)
      })
    },
  }

  readonly mcpToken: AgentStorage['mcpToken'] = {
    get: async () => {
      const row = this.db.one<{ token_hash: string; created_at: string; rotated_at: string | null }>(
        'SELECT token_hash, created_at, rotated_at FROM mcp_token WHERE id = 1',
      )
      return row ? { hash: row.token_hash, createdAt: row.created_at, rotatedAt: row.rotated_at } : null
    },

    replace: async (hash, now) => {
      assertHash(hash, 'The token hash')
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO mcp_token (id, token_hash, created_at, rotated_at) VALUES (1, ?, ?, NULL)
           ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash, rotated_at = excluded.created_at`,
          hash,
          now,
        )
      })
    },
  }

  // --- Approvals ------------------------------------------------------------

  private approvalRow(id: string): ApprovalRow | null {
    return this.db.one<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id)
  }

  private pendingByBinding(bindingHash: string): ApprovalRow | null {
    return this.db.one<ApprovalRow>(
      "SELECT * FROM approvals WHERE binding_hash = ? AND status = 'pending'",
      bindingHash,
    )
  }

  /** Inserts an audit entry that has already been checked. Call inside a transaction. */
  private insertAudit(entry: NewAuditEntry): number {
    this.db.runNamed(INSERT_AUDIT, {
      kind: entry.kind,
      at: entry.at,
      transport: entry.transport,
      sessionId: entry.sessionId,
      clientName: entry.clientName,
      clientVersion: entry.clientVersion,
      toolName: entry.toolName,
      category: entry.category,
      approvalEvent: entry.approvalEvent,
      channel: entry.channel,
      outcome: entry.outcome,
      errorCode: entry.errorCode,
      argumentsJson: entry.argumentsJson,
      argumentsTruncated: bool(entry.argumentsTruncated),
      durationMs: entry.durationMs,
      environmentIds: JSON.stringify(entry.environmentIds),
      projectId: entry.projectId,
      deploymentId: entry.deploymentId,
      promotionId: entry.promotionId,
      pipelineRunId: entry.pipelineRunId,
      storyId: entry.storyId,
      approvalId: entry.approvalId,
      jobId: entry.jobId,
      summary: entry.summary,
    })
    const row = this.db.one<{ id: number }>('SELECT last_insert_rowid() AS id')
    return Number(row?.id)
  }

  private insertApprovalAudit(audit: NewAuditEntry | undefined, id: string): void {
    if (audit) this.insertAudit({ ...audit, approvalId: audit.approvalId ?? id })
  }

  readonly approvals: AgentStorage['approvals'] = {
    create: async (input: NewApprovalRequest, audit) => {
      assertHash(input.bindingHash, 'The binding hash')
      if (audit) assertAuditEntry(audit)
      return this.db.transaction(() => {
        const counter = this.db.one<{ next_value: number }>(
          'SELECT next_value FROM approval_counters WHERE id = 1',
        )
        const n = Number(counter?.next_value ?? 1)
        const id = approvalId(n)
        const { binding } = input
        try {
          this.db.runNamed(
            `INSERT INTO approvals (
               id, kind, status, deployment_id, project_id, promotion_id, selection_hash, validation_id,
               target_environment_id, target_label, test_level, branch_commit, binding_hash,
               client_name, client_version, agent_job_id, requested_at, expires_at
             ) VALUES (
               :id, :kind, 'pending', :deploymentId, :projectId, :promotionId, :selectionHash, :validationId,
               :targetEnvironmentId, :targetLabel, :testLevel, :branchCommit, :bindingHash,
               :clientName, :clientVersion, :agentJobId, :requestedAt, :expiresAt
             )`,
            {
              id,
              kind: input.kind,
              deploymentId: binding.deploymentId,
              projectId: binding.promotion?.projectId ?? null,
              promotionId: binding.promotion?.promotionId ?? null,
              selectionHash: binding.selectionHash,
              validationId: binding.validationId,
              targetEnvironmentId: binding.targetEnvironmentId,
              targetLabel: binding.targetLabel,
              testLevel: binding.testLevel,
              branchCommit: binding.promotion?.branchCommit ?? null,
              bindingHash: input.bindingHash,
              clientName: input.clientIdentity?.name ?? null,
              clientVersion: input.clientIdentity?.version ?? null,
              agentJobId: input.agentJobId,
              requestedAt: input.requestedAt,
              expiresAt: input.expiresAt,
            },
          )
        } catch (error) {
          if (!isUniqueConflict(error)) throw error
          const existing = this.pendingByBinding(input.bindingHash)
          if (!existing) throw error
          throw pendingOnCreateError(existing.id)
        }
        this.db.run('UPDATE approval_counters SET next_value = ? WHERE id = 1', n + 1)
        this.insertApprovalAudit(audit, id)
        return toApproval(this.approvalRow(id)!)
      })
    },

    get: async (id) => {
      const row = this.approvalRow(id)
      return row ? toApproval(row) : null
    },

    findPendingByBinding: async (bindingHash) => {
      const row = this.pendingByBinding(bindingHash)
      return row ? toApproval(row) : null
    },

    list: async (filter = {}) => {
      const where: string[] = []
      const params: SQLInputValue[] = []
      if (filter.status) {
        if (filter.status.length === 0) return []
        where.push(`status IN (${filter.status.map(() => '?').join(', ')})`)
        params.push(...filter.status)
      }
      if (filter.deploymentId !== undefined) {
        where.push('deployment_id = ?')
        params.push(filter.deploymentId)
      }
      let sql = 'SELECT * FROM approvals'
      if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
      sql += ' ORDER BY requested_at DESC, id DESC'
      // Array.slice(0, limit) semantics, as MemoryStorage applies the limit.
      if (filter.limit !== undefined && filter.limit !== Number.POSITIVE_INFINITY) {
        sql += ' LIMIT ?'
        params.push(Number.isNaN(filter.limit) ? 0 : Math.max(0, Math.trunc(filter.limit)))
      }
      return this.db.all<ApprovalRow>(sql, ...params).map(toApproval)
    },

    transition: async (id, from: readonly ApprovalStatus[], to, patch: ApprovalPatch = {}, audit, guard) =>
      this.db.transaction(() => {
        const row = this.approvalRow(id)
        if (!row || !from.includes(row.status)) return null
        if (guard?.expiresAfter !== undefined && !(row.expires_at > guard.expiresAfter)) return null
        if (audit) assertAuditEntry(audit)
        const sets = ['status = ?']
        const params: SQLInputValue[] = [to]
        for (const [key, column] of Object.entries(APPROVAL_PATCH_COLUMNS) as [
          keyof ApprovalPatch,
          string,
        ][]) {
          const value = patch[key]
          if (value === undefined) continue
          sets.push(`${column} = ?`)
          params.push(key === 'failureReasons' ? JSON.stringify(value) : (value as SQLInputValue))
        }
        try {
          this.db.run(`UPDATE approvals SET ${sets.join(', ')} WHERE id = ?`, ...params, id)
        } catch (error) {
          if (isUniqueConflict(error)) throw pendingOnTransitionError()
          throw error
        }
        this.insertApprovalAudit(audit, id)
        return toApproval(this.approvalRow(id)!)
      }),

    dueForExpiry: async (now) =>
      this.db
        .all<ApprovalRow>(
          "SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ? ORDER BY expires_at, id",
          now,
        )
        .map(toApproval),

    purgeTerminalOlderThan: async (cutoff) =>
      this.db.transaction(() =>
        this.db.run(
          `DELETE FROM approvals
           WHERE status IN (${TERMINAL_APPROVAL_STATUSES.map(() => '?').join(', ')}) AND requested_at < ?`,
          ...TERMINAL_APPROVAL_STATUSES,
          cutoff,
        ),
      ),
  }

  // --- Idempotency ----------------------------------------------------------

  readonly idempotency: AgentStorage['idempotency'] = {
    begin: async (key, toolName, argsHash, now) => {
      assertIdempotencyKey(key)
      assertHash(argsHash, 'The arguments hash')
      return this.db.transaction(() => {
        const inserted = this.db.run(
          `INSERT INTO idempotency_keys (key, tool_name, args_hash, state, created_at)
           VALUES (?, ?, ?, 'running', ?)
           ON CONFLICT (key) DO NOTHING`,
          key,
          toolName,
          argsHash,
          now,
        )
        if (inserted === 1) return { state: 'new' as const }
        const row = this.db.one<IdempotencyRow>('SELECT * FROM idempotency_keys WHERE key = ?', key)!
        const replace = () => {
          this.db.run(REPLACE_IDEMPOTENCY, toolName, argsHash, now, key)
          return { state: 'new' as const }
        }
        const age = Date.parse(now) - Date.parse(row.created_at)
        if (age > IDEMPOTENCY_TTL_MS) return replace()
        if (row.tool_name !== toolName || row.args_hash !== argsHash) return { state: 'conflict' as const }
        if (row.state === 'done' && row.result !== null) {
          return { state: 'replay' as const, result: JSON.parse(row.result) as StoredToolResult }
        }
        if (age > IDEMPOTENCY_STALE_RUNNING_MS) return replace()
        return { state: 'in_flight' as const }
      })
    },

    complete: async (key, result, now) => {
      this.db.transaction(() => {
        this.db.run(
          "UPDATE idempotency_keys SET state = 'done', result = ?, completed_at = ? WHERE key = ? AND state = 'running'",
          JSON.stringify(result),
          now,
          key,
        )
      })
    },

    release: async (key) => {
      this.db.transaction(() => {
        this.db.run("DELETE FROM idempotency_keys WHERE key = ? AND state = 'running'", key)
      })
    },

    get: async (key) => {
      const row = this.db.one<IdempotencyRow>('SELECT * FROM idempotency_keys WHERE key = ?', key)
      return row ? toIdempotency(row) : null
    },

    purgeOlderThan: async (cutoff) =>
      this.db.transaction(() => this.db.run('DELETE FROM idempotency_keys WHERE created_at < ?', cutoff)),
  }

  // --- Audit ----------------------------------------------------------------

  readonly agentAudit: AgentStorage['agentAudit'] = {
    append: async (entry) => {
      assertAuditEntry(entry)
      return this.db.transaction(() => {
        const id = this.insertAudit(entry)
        return toAudit(this.db.one<AuditRow>('SELECT * FROM agent_audit WHERE id = ?', id)!)
      })
    },

    list: async (filter: AuditFilter) => {
      const before = parseAuditCursor(filter.cursor)
      const limit = auditPageSize(filter.limit)
      const where: string[] = []
      const params: SQLInputValue[] = []
      const add = (clause: string, ...values: SQLInputValue[]) => {
        where.push(clause)
        params.push(...values)
      }
      if (Number.isFinite(before)) add('id < ?', before)
      if (filter.client !== undefined) add('client_name = ?', filter.client)
      if (filter.tool !== undefined) add('tool_name = ?', filter.tool)
      if (filter.outcome !== undefined) add('outcome = ?', filter.outcome)
      if (filter.kind !== undefined) add('kind = ?', filter.kind)
      if (filter.since !== undefined) add('at >= ?', filter.since)
      if (filter.until !== undefined) add('at <= ?', filter.until)
      if (filter.relatedId !== undefined) {
        const id = filter.relatedId
        add(
          '(deployment_id = ? OR promotion_id = ? OR pipeline_run_id = ? OR story_id = ? OR approval_id = ? OR job_id = ?)',
          id, id, id, id, id, id,
        )
      }
      let sql = 'SELECT * FROM agent_audit'
      if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`
      sql += ' ORDER BY id DESC'
      // One extra row tells whether another page follows.
      const finite = Number.isFinite(limit)
      if (finite) {
        sql += ' LIMIT ?'
        params.push(limit + 1)
      }
      const matches = this.db.all<AuditRow>(sql, ...params).map(toAudit)
      const items = matches.slice(0, limit)
      const nextCursor = matches.length > limit ? String(items[items.length - 1].id) : null
      return { items, nextCursor }
    },

    purgeOlderThan: async (cutoff) =>
      this.db.transaction(() => this.db.run('DELETE FROM agent_audit WHERE at < ?', cutoff)),
  }

  // --- Agent jobs -------------------------------------------------------------

  private jobRow(id: string): JobRow | null {
    return this.db.one<JobRow>('SELECT * FROM agent_jobs WHERE id = ?', id)
  }

  readonly agentJobs: AgentStorage['agentJobs'] = {
    create: async (record) =>
      this.db.transaction(() => {
        if (this.jobRow(record.id)) throw jobExistsError(record.id)
        assertJobResult(record.result)
        this.db.runNamed(INSERT_JOB, jobParams({ ...record, updatedAt: record.createdAt }))
        return toJob(this.jobRow(record.id)!)
      }),

    get: async (id) => {
      const row = this.jobRow(id)
      return row ? toJob(row) : null
    },

    update: async (id, patch) =>
      this.db.transaction(() => {
        const row = this.jobRow(id)
        if (!row) return null
        const next: AgentJobRecord = { ...toJob(row), updatedAt: this.db.timestamp() }
        for (const [key, value] of Object.entries(patch)) {
          if (value !== undefined) (next as Record<string, unknown>)[key] = value
        }
        next.id = row.id
        assertJobResult(next.result)
        this.db.runNamed(UPDATE_JOB, jobParams(next))
        return toJob(this.jobRow(id)!)
      }),

    heartbeat: async (id, ownerId, now) => {
      this.db.transaction(() => {
        this.db.run('UPDATE agent_jobs SET heartbeat_at = ? WHERE id = ? AND owner_id = ?', now, id, ownerId)
      })
    },

    findByDeployment: async (deploymentId) =>
      this.db
        .all<JobRow>('SELECT * FROM agent_jobs WHERE deployment_id = ? ORDER BY created_at, rowid', deploymentId)
        .map(toJob),

    listActive: async () =>
      this.db
        .all<JobRow>("SELECT * FROM agent_jobs WHERE stored_status = 'running' ORDER BY created_at, rowid")
        .map(toJob),

    purgeFinishedOlderThan: async (cutoff) =>
      this.db.transaction(() =>
        this.db.run(
          `DELETE FROM agent_jobs
           WHERE stored_status <> 'running' AND finished_at IS NOT NULL AND finished_at < ?`,
          cutoff,
        ),
      ),
  }

  // --- Origins and sessions ----------------------------------------------------

  readonly agentOrigins: AgentStorage['agentOrigins'] = {
    record: async (entity, projectId, entityId, client, sessionId) => {
      // client_name is not null: a call with no Client_Identity records nothing.
      if (!client) return
      this.db.transaction(() => {
        const exists = this.db.one(
          'SELECT 1 AS found FROM agent_origins WHERE entity = ? AND project_id = ? AND entity_id = ?',
          entity,
          projectId,
          entityId,
        )
        if (exists) return
        this.db.run(
          `INSERT INTO agent_origins (entity, project_id, entity_id, client_name, client_version, session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          entity,
          projectId,
          entityId,
          client.name,
          client.version,
          sessionId,
          this.db.timestamp(),
        )
      })
    },

    get: async (entity, projectId, ids) => {
      const found = new Map<string, ClientIdentity>()
      for (const id of ids) {
        const row = this.db.one<{ client_name: string; client_version: string | null }>(
          `SELECT client_name, client_version FROM agent_origins
           WHERE entity = ? AND project_id = ? AND entity_id = ?`,
          entity,
          projectId,
          id,
        )
        if (row) found.set(id, { name: row.client_name, version: row.client_version ?? '' })
      }
      return found
    },

    purgeOrphansOlderThan: async (cutoff) =>
      this.db.transaction(() =>
        this.db.run(
          `DELETE FROM agent_origins
           WHERE created_at < ?
             AND NOT (
               (entity = 'deployment' AND EXISTS (SELECT 1 FROM deployments d WHERE d.id = agent_origins.entity_id))
               OR (entity = 'story' AND EXISTS (SELECT 1 FROM user_stories s
                    WHERE s.project_id = agent_origins.project_id AND s.id = agent_origins.entity_id))
               OR (entity = 'promotion' AND EXISTS (SELECT 1 FROM promotions p
                    WHERE p.project_id = agent_origins.project_id AND p.id = agent_origins.entity_id))
             )`,
          cutoff,
        ),
      ),
  }

  readonly agentSessions: AgentStorage['agentSessions'] = {
    upsert: async (row) => {
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO agent_sessions
             (session_id, transport, client_name, client_version, owner_id, started_at, heartbeat_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET
             transport = excluded.transport, client_name = excluded.client_name,
             client_version = excluded.client_version, owner_id = excluded.owner_id,
             started_at = excluded.started_at, heartbeat_at = excluded.heartbeat_at`,
          row.sessionId,
          row.transport,
          row.clientName,
          row.clientVersion,
          row.ownerId,
          row.startedAt,
          row.heartbeatAt,
        )
      })
    },

    heartbeat: async (sessionId, now) => {
      this.db.transaction(() => {
        this.db.run('UPDATE agent_sessions SET heartbeat_at = ? WHERE session_id = ?', now, sessionId)
      })
    },

    remove: async (sessionId) => {
      this.db.transaction(() => {
        this.db.run('DELETE FROM agent_sessions WHERE session_id = ?', sessionId)
      })
    },

    listLive: async (now, maxAgeMs) =>
      this.db
        .all<SessionRow>(
          'SELECT * FROM agent_sessions WHERE ? - heartbeat_at <= ? ORDER BY started_at, session_id',
          now,
          maxAgeMs,
        )
        .map(toSession),

    purgeStale: async (now, maxAgeMs) =>
      this.db.transaction(() =>
        this.db.run('DELETE FROM agent_sessions WHERE ? - heartbeat_at > ?', now, maxAgeMs),
      ),
  }

  // --- Change feed (written by the migration 4 triggers) ---------------------

  readonly changeFeed: AgentStorage['changeFeed'] = {
    currentSeq: async () =>
      Number(this.db.one<{ seq: number }>('SELECT coalesce(max(seq), 0) AS seq FROM change_feed')?.seq ?? 0),

    since: async (seq) =>
      this.db
        .all<{ entity: string; entity_id: string; seq: number }>(
          'SELECT entity, entity_id, seq FROM change_feed WHERE seq > ? ORDER BY seq',
          seq,
        )
        .map((row) => ({ entity: row.entity, entityId: row.entity_id, seq: Number(row.seq) })),

    purgeOlderThan: async (cutoffSeq) =>
      this.db.transaction(() => this.db.run('DELETE FROM change_feed WHERE seq < ?', cutoffSeq)),
  }

  // --- Monitor lease, project locks, sample jobs -------------------------------

  readonly monitorLease: AgentStorage['monitorLease'] = {
    acquireOrRenew: async ({ ownerId, ownerKind, pid, now, ttlMs }) =>
      this.db.runNamed(UPSERT_LEASE, { owner: ownerId, kind: ownerKind, pid, now, ttl: ttlMs }) === 1,

    release: async (ownerId) => {
      this.db.run('DELETE FROM monitor_lease WHERE id = 1 AND owner_id = ?', ownerId)
    },

    get: async () => {
      const row = this.db.one<LeaseRow>('SELECT * FROM monitor_lease WHERE id = 1')
      if (!row) return null
      return {
        ownerId: row.owner_id,
        ownerKind: row.owner_kind,
        pid: Number(row.pid),
        acquiredAt: Number(row.acquired_at),
        renewedAt: Number(row.renewed_at),
        expiresAt: Number(row.expires_at),
      }
    },
  }

  readonly projectLocks: AgentStorage['projectLocks'] = {
    acquire: async ({ projectId, holderId, operation, now, ttlMs }) =>
      this.db.transaction(() => {
        const changed = this.db.runNamed(UPSERT_LOCK, {
          project: projectId,
          holder: holderId,
          op: operation,
          now,
          ttl: ttlMs,
        })
        if (changed === 1) return { ok: true as const }
        const row = this.db.one<LockRow>(
          'SELECT operation, acquired_at FROM project_locks WHERE project_id = ?',
          projectId,
        )!
        return { ok: false as const, heldBy: lockHolder(row) }
      }),

    renew: async (projectId, holderId, now, ttlMs) =>
      this.db.run(
        'UPDATE project_locks SET renewed_at = ?, expires_at = ? WHERE project_id = ? AND holder_id = ?',
        now,
        now + ttlMs,
        projectId,
        holderId,
      ) === 1,

    release: async (projectId, holderId) => {
      this.db.run('DELETE FROM project_locks WHERE project_id = ? AND holder_id = ?', projectId, holderId)
    },

    holder: async (projectId, now) => {
      const row = this.db.one<LockRow>(
        'SELECT operation, acquired_at FROM project_locks WHERE project_id = ? AND expires_at > ?',
        projectId,
        now,
      )
      return row ? lockHolder(row) : null
    },
  }

  readonly sampleJobs: AgentStorage['sampleJobs'] = {
    getCanceledAt: async (jobId) => {
      const row = this.db.one<{ canceled_at: number }>(
        'SELECT canceled_at FROM sample_job_cancellations WHERE job_id = ?',
        jobId,
      )
      return row ? Number(row.canceled_at) : null
    },

    setCanceled: async (jobId, canceledAt) => {
      this.db.run(
        `INSERT INTO sample_job_cancellations (job_id, canceled_at) VALUES (?, ?)
         ON CONFLICT (job_id) DO NOTHING`,
        jobId,
        canceledAt,
      )
    },
  }
}
