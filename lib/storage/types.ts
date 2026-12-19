// Storage_Interface and the domain types it reads and writes.
//
// Everything here is expressed in OpenDeployer domain types. No SQL strings,
// connections, or SQLite types appear in this module (Requirement 3.3), so a
// remote implementation can satisfy the same interface later.

import type { AgentAccessLevel } from '../../mcp/access/levels'
import type {
  DataComparison,
  IdMapEntry,
  MigrationPlan,
  MigrationRun,
  RunRecord,
  RunStep,
} from '../data-migration/types'
import type {
  ApprovalPatch,
  ApprovalRequest,
  ApprovalStatus,
  ApprovalTransitionGuard,
  NewApprovalRequest,
} from '../../mcp/approvals/service'
import type { AuditEntry, AuditFilter, NewAuditEntry } from '../../mcp/audit'
import type { IdempotencyBegin, IdempotencyRecord, StoredToolResult } from '../../mcp/idempotency'
import type { AgentJobPatch, AgentJobRecord, NewAgentJob } from '../../mcp/jobs/service'
import type { ClientIdentity } from '../../mcp/tool'
import type { ChatConversation, ChatMessageRecord } from '../chat-types'
import type { DetailKind } from '../org-details/kinds'
import type { SyncPoint } from '../org-history/plan'
import type { TrackingSelection } from '../org-history/selection'
import type { MonitorLeaseRecord } from '../deployments/monitor-lease'
import type { ProjectLockHolder } from '../projects/lock'
import type { DeploymentStatus, SourceChange, StepView } from '../deployment-types'
import type {
  DeploymentSource,
  LocalProject,
  NewLocalProject,
  RetrieveSnapshot,
} from '../projects/types'

import type {
  NewPipelineRun,
  NewPromotion,
  NewStage,
  NewUserStory,
  Pipeline,
  PipelineRun,
  PipelineRunLog,
  Promotion,
  PromotionState,
  StoryStageStatus,
  UserStory,
} from '../pipeline/types'

export type { DeploymentSource, LocalProject, NewLocalProject, RetrieveSnapshot }
export type { DataComparison, IdMapEntry, MigrationPlan, MigrationRun, RunRecord, RunStep }
export type {
  NewPipelineRun,
  NewPromotion,
  NewStage,
  NewUserStory,
  Pipeline,
  PipelineRun,
  PipelineRunLog,
  Promotion,
  PromotionState,
  StoryStageStatus,
  UserStory,
}

/** Which org data source a record belongs to (`OPENDEPLOY_ORG_SOURCE`). */
export type OrgSourceMode = 'cli' | 'sample'

/** Org type as reported by the Salesforce CLI's sandbox and scratch flags. */
export type OrgType = 'production' | 'sandbox' | 'scratch'

/** Apex test levels OpenDeployer offers for validations and deployments. */
export type TestLevel = 'NoTestRun' | 'RunLocalTests' | 'RunAllTestsInOrg'

/** An Authorized_Org the Local_User saved with a label. */
export type Environment = {
  id: string
  username: string
  alias: string | null
  label: string
  orgType: OrgType
  instanceUrl: string | null
  /** Position in the pipeline, starting at 0. */
  position: number
  mode: OrgSourceMode
  createdAt: string
  /** Set when the Local_User removes the Environment. The row is kept. */
  removedAt: string | null
}

/** Fields the caller supplies; storage assigns id, position, and timestamps. */
export type NewEnvironment = Pick<
  Environment,
  'username' | 'alias' | 'label' | 'orgType' | 'instanceUrl' | 'mode'
>

/**
 * A selected Change, stored with its `Type:FullName` id and the details shown
 * when it was selected (Requirement 14.2).
 */
export type SelectedChange = SourceChange

/** One component error reported by a validation or deployment. */
export type ComponentError = {
  component: string
  type: string
  fileName: string
  line: number | null
  column: number | null
  problem: string
}

/** One Apex test failure reported by a validation or deployment. */
export type TestFailure = {
  className: string
  methodName: string
  message: string
  stackTrace: string | null
}

/** Latest progress of a running job, written by the Job_Monitor. */
export type JobProgress = {
  steps: StepView[]
  /** When the report this progress came from was read. */
  polledAt: string
}

export type ValidationStatus = 'none' | 'running' | 'succeeded' | 'failed'

/** The latest Check_Only_Validation of a deployment's selection. */
export type DeploymentValidation = {
  status: ValidationStatus
  jobId: string | null
  testLevel: TestLevel | null
  /** Selection hash at the time the validation started. */
  selectionHash: string | null
  quickDeployEligible: boolean
  errors: ComponentError[]
  testFailures: TestFailure[]
  finishedAt: string | null
}

export type Deployment = {
  id: string
  mode: OrgSourceMode
  name: string
  /**
   * Where the files come from (R6.1, R12.5). For `org`, the source fields below
   * are authoritative; for `project`, `sourceEnvId` only records the project's
   * last retrieve Environment for display.
   */
  source: DeploymentSource
  sourceEnvId: string
  targetEnvId: string
  // Snapshot taken when the deployment was created (Requirement 14.1).
  sourceUsername: string
  targetUsername: string
  sourceLabel: string
  targetLabel: string
  targetOrgType: OrgType
  status: DeploymentStatus
  changes: SelectedChange[]
  selectionHash: string
  deployJobId: string | null
  /** Stored step progress; null until the Job_Monitor first records progress. */
  progress: StepView[] | null
  errors: ComponentError[]
  testFailures: TestFailure[]
  failureMessage: string | null
  validation: DeploymentValidation
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  lastPolledAt: string | null
}

/** Fields the caller supplies; storage assigns id, status `draft`, and timestamps. */
export type NewDeploymentRecord = Pick<
  Deployment,
  | 'mode'
  | 'name'
  | 'sourceEnvId'
  | 'targetEnvId'
  | 'sourceUsername'
  | 'targetUsername'
  | 'sourceLabel'
  | 'targetLabel'
  | 'targetOrgType'
  | 'selectionHash'
> & {
  /** Defaults to `{ kind: 'org' }` when omitted, so org-to-org callers are unchanged. */
  source?: DeploymentSource
}

/** Final result of a Deploy_Job, written by `finish`. */
export type DeployOutcome = {
  status: Extract<DeploymentStatus, 'succeeded' | 'failed' | 'canceled'>
  finishedAt: string
  steps: StepView[]
  errors: ComponentError[]
  testFailures: TestFailure[]
  failureMessage: string | null
}

/** Final result of a Check_Only_Validation, written by `finishValidation`. */
export type ValidationOutcome = {
  status: Extract<ValidationStatus, 'succeeded' | 'failed'>
  finishedAt: string
  quickDeployEligible: boolean
  errors: ComponentError[]
  testFailures: TestFailure[]
}

export type MutationResult =
  | { ok: true; deployment: Deployment }
  | { ok: false; reason: 'not_found' | 'wrong_status' }

export type MarkRunningResult =
  | MutationResult
  | { ok: false; reason: 'target_busy'; runningId: string }

export type NewChatMessage = {
  conversationId: string
  clientMessageId: string
  role: ChatMessageRecord['role']
  content: string
  parts: unknown[]
}

/** Local_User settings stored in the database. */
export type Settings = {
  /** Recent_Changes_Window in days, 1 to 365 (Requirements 7.5, 7.6). */
  recentChangesWindowDays: number
  /** "Show managed package components" in change lists (Requirement 7.6 of pipeline-project-ux-and-org-tracking). */
  showManagedComponents: boolean
}

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  recentChangesWindowDays: 30,
  showManagedComponents: false,
}

/** Per-project Git settings, cached so the UI need not run Git on every render. */
export type ProjectGitSettings = {
  projectId: string
  /** e.g. 'origin'; null when the project has no Remote (R11.6). */
  remoteName: string | null
  /** Stored redacted (R8.7); null when the project has no Remote. */
  remoteUrl: string | null
  /** Main_Branch name; 'main' by default (R13.2). */
  mainBranch: string
  /** A local Git identity has been written for the project (R24.3). */
  identitySet: boolean
  updatedAt: string
}

/** The namespaces that existed before the MCP server. `Storage` adds `AgentStorage`. */
export interface CoreStorage {
  environments: {
    /** Every Environment, including removed ones, ordered by position. */
    list(): Promise<Environment[]>
    get(id: string): Promise<Environment | null>
    create(input: NewEnvironment): Promise<Environment>
    update(id: string, patch: { label?: string }): Promise<Environment>
    reorder(idsInOrder: string[]): Promise<void>
    /** Sets `removedAt` and keeps the row so deployments can still reference it. */
    remove(id: string): Promise<void>
  }
  projects: {
    /** Projects of one mode, oldest first. */
    list(filter: { mode: OrgSourceMode }): Promise<LocalProject[]>
    get(id: string): Promise<LocalProject | null>
    /** Throws StorageConstraintError on a duplicate label or root within the mode. */
    create(input: NewLocalProject): Promise<LocalProject>
    /** Stored in Part 1, driven by Part 2a (R7.1). */
    setVersionControl(id: string, on: boolean): Promise<void>
    /**
     * Deletes the registration with its Retrieve_Snapshot and Git settings,
     * never files on disk (R1.8, R7.5).
     */
    remove(id: string): Promise<void>
  }
  projectGit: {
    get(projectId: string): Promise<ProjectGitSettings | null>
    /**
     * Upsert. `remoteUrl` is passed through `redactRemoteUrl` before it is
     * stored, so a credential never reaches the database (R8.7). Throws
     * StorageConstraintError `project_unknown` for an unknown project.
     */
    save(settings: ProjectGitSettings): Promise<void>
    /** Clears cached Git settings without touching version_control or pipeline data. */
    remove(projectId: string): Promise<void>
  }
  retrieveSnapshots: {
    get(projectId: string): Promise<RetrieveSnapshot | null>
    /** Upsert: replaces the project's baseline (R3.4). */
    save(snapshot: RetrieveSnapshot): Promise<void>
  }
  // --- Part 2b: pipelines (R2.5) ------------------------------------------
  userStories: {
    /** A project's stories in id order. */
    list(projectId: string): Promise<UserStory[]>
    get(projectId: string, id: string): Promise<UserStory | null>
    /** Allocates the next `US-NNNN` for the project atomically and inserts the row (R19.1). */
    create(input: NewUserStory): Promise<UserStory>
    /** Unions componentIds into the change list and records them in story_changes (R19.8). */
    addChanges(projectId: string, id: string, componentIds: string[]): Promise<UserStory>
  }
  pipelines: {
    get(projectId: string): Promise<Pipeline | null>
    /** Replaces the project's pipeline stages. Throws StorageConstraintError on a duplicate env or branch. */
    save(input: { projectId: string; mainBranch: string; stages: NewStage[] }): Promise<Pipeline>
    /** Sets the pipeline-level flag, or one stage's flag when `stageId` is given (R18.2). */
    setAutoValidate(pipelineId: string, on: boolean, stageId?: string): Promise<void>
    reorder(pipelineId: string, orderedStageIds: string[]): Promise<Pipeline>
  }
  promotions: {
    list(projectId: string): Promise<Promotion[]>
    get(projectId: string, id: string): Promise<Promotion | null>
    /** Allocates `P-NNNN`; throws StorageConstraintError when a promotion is already active (R14.11). */
    create(input: NewPromotion): Promise<Promotion>
    /** Advances the persisted state machine; only the Promotion_Runner calls this. */
    setState(
      projectId: string,
      id: string,
      state: PromotionState,
      patch?: Partial<Promotion>,
    ): Promise<Promotion>
    /** Promotions not in a final state, for resume at startup. */
    listActive(): Promise<Promotion[]>
  }
  storyStageStatuses: {
    forProject(projectId: string): Promise<StoryStageStatus[]>
    /** Upsert keyed by (project, story, stage) (R23.2–R23.4). */
    set(projectId: string, status: StoryStageStatus): Promise<void>
  }
  pipelineRuns: {
    create(input: NewPipelineRun): Promise<PipelineRun>
    get(id: string): Promise<PipelineRun | null>
    /**
     * A promotion's runs, latest first (R15.4). Promotion ids are unique per
     * project only, so the lookup takes the project id as well.
     */
    listForPromotion(projectId: string, promotionId: string): Promise<PipelineRun[]>
    update(id: string, patch: Partial<PipelineRun>): Promise<PipelineRun>
    /** Appends one redacted, length-capped log line; drops the oldest beyond the per-run cap (R15). */
    appendLog(runId: string, line: Omit<PipelineRunLog, 'runId' | 'seq'>): Promise<void>
    /** In append order. */
    logs(runId: string): Promise<PipelineRunLog[]>
  }
  deployments: {
    list(filter: { mode: OrgSourceMode }): Promise<Deployment[]>
    /** Deployments with status `running` or a running validation. */
    listRunning(): Promise<Deployment[]>
    get(id: string): Promise<Deployment | null>
    create(input: NewDeploymentRecord): Promise<Deployment>
    // Each mutation is one transaction and checks the expected status (compare-and-set).
    /** Replaces the selection and clears the stored validation (Requirement 9.8). */
    saveSelection(
      id: string,
      changes: SelectedChange[],
      selectionHash: string,
    ): Promise<MutationResult>
    queue(id: string): Promise<MutationResult>
    markRunning(id: string, startedAt: string): Promise<MarkRunningResult>
    recordJob(id: string, kind: 'deploy' | 'validation', jobId: string): Promise<void>
    recordProgress(id: string, progress: JobProgress): Promise<void>
    finish(id: string, result: DeployOutcome): Promise<void>
    startValidation(
      id: string,
      input: { testLevel: TestLevel; selectionHash: string },
    ): Promise<MutationResult>
    finishValidation(id: string, result: ValidationOutcome): Promise<void>
  }
  conversations: {
    list(): Promise<ChatConversation[]>
    get(id: string): Promise<ChatConversation | null>
    create(): Promise<ChatConversation>
    touch(id: string, title?: string): Promise<void>
    /** Deletes the conversation and its messages. Returns false when it did not exist. */
    remove(id: string): Promise<boolean>
  }
  messages: {
    list(conversationId: string, limit?: number): Promise<ChatMessageRecord[]>
    /** Returns 'duplicate' rather than overwriting an existing client message id. */
    insert(input: NewChatMessage): Promise<'inserted' | 'duplicate'>
  }
  settings: {
    get<K extends keyof Settings>(key: K): Promise<Settings[K]>
    set<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>
  }
}

// --- MCP server: agent storage (mcp-server spec) ---------------------------

export type { AgentAccessLevel }

/** What an Agent_Access_Level is attached to. Scope ids are polymorphic, so there is no foreign key. */
export type AccessScope = 'environment' | 'project'

/** Global agent settings, one row (R6.1, R2.1, R8.1, R23.4). */
export type AgentSettings = {
  /** Agent_Access, default false. */
  enabled: boolean
  /** HTTP_Transport, default false. */
  httpEnabled: boolean
  /** Elicitation_Approval, default false. */
  elicitationApproval: boolean
  /** 1 to 3650, default 90 (R23.4, R23.5). `set` rejects values outside the range. */
  auditRetentionDays: number
}

export const DEFAULT_AGENT_SETTINGS: Readonly<AgentSettings> = {
  enabled: false,
  httpEnabled: false,
  elicitationApproval: false,
  auditRetentionDays: 90,
}

/** Retention period bounds in days (R23.4). */
export const AUDIT_RETENTION_MIN_DAYS = 1
export const AUDIT_RETENTION_MAX_DAYS = 3650

/** One open MCP_Session, shared across processes through `agent_sessions` (R24.6). */
export type AgentSessionRow = {
  sessionId: string
  transport: 'stdio' | 'http'
  clientName: string | null
  clientVersion: string | null
  /** The process that owns the session (random per process, as the lease ownerId). */
  ownerId: string
  /** ISO-8601. */
  startedAt: string
  /** Epoch milliseconds. */
  heartbeatAt: number
}

/** Entities whose creating Client_Identity is recorded (R25.5, R11.11). */
export type AgentOriginEntity = 'deployment' | 'promotion' | 'story'

export interface AgentStorage {
  agentSettings: {
    get(): Promise<AgentSettings>
    set(patch: Partial<AgentSettings>): Promise<AgentSettings>
  }
  accessLevels: {
    get(scope: AccessScope, scopeId: string): Promise<AgentAccessLevel | null>
    list(scope?: AccessScope): Promise<{ scope: AccessScope; scopeId: string; level: AgentAccessLevel }[]>
    set(scope: AccessScope, scopeId: string, level: AgentAccessLevel): Promise<void>
    /** Gives `full-with-approval` to every id without a stored level (R6.5). Returns the ids it set. */
    fillMissing(scope: AccessScope, ids: readonly string[]): Promise<string[]>
    remove(scope: AccessScope, scopeId: string): Promise<void>
  }
  mcpToken: {
    /** Only the hash of the MCP_Token is stored (R3.2). */
    get(): Promise<{ hash: string; createdAt: string; rotatedAt: string | null } | null>
    /** Replaces the hash in one transaction. */
    replace(hash: string, now: string): Promise<void>
  }
  approvals: {
    /** `audit` is inserted in the same transaction as the change (R23.3). */
    create(input: NewApprovalRequest, audit?: NewAuditEntry): Promise<ApprovalRequest>
    get(id: string): Promise<ApprovalRequest | null>
    /** The pending request with this bindingHash, if any (R7.6). */
    findPendingByBinding(bindingHash: string): Promise<ApprovalRequest | null>
    list(filter?: {
      status?: ApprovalStatus[]
      deploymentId?: string
      limit?: number
    }): Promise<ApprovalRequest[]>
    /**
     * Compare-and-set on `from`. Returns null when the current status is not in
     * `from`, or when `guard.expiresAfter` is set and the stored `expiresAt` is
     * not later than it. The check and the change are one transaction.
     */
    transition(
      id: string,
      from: readonly ApprovalStatus[],
      to: ApprovalStatus,
      patch?: ApprovalPatch,
      audit?: NewAuditEntry,
      guard?: ApprovalTransitionGuard,
    ): Promise<ApprovalRequest | null>
    dueForExpiry(now: string): Promise<ApprovalRequest[]>
    /**
     * Deletes requests in a final status (TERMINAL_APPROVAL_STATUSES: never
     * `pending` or `approved`) with `requestedAt < cutoff` (strictly older).
     * Writes no change feed row. Returns the count (R23.6).
     */
    purgeTerminalOlderThan(cutoff: string): Promise<number>
  }
  idempotency: {
    begin(key: string, toolName: string, argsHash: string, now: string): Promise<IdempotencyBegin>
    complete(key: string, result: StoredToolResult, now: string): Promise<void>
    /** Deletes a `running` row after a failed first call, so a retry runs again. */
    release(key: string): Promise<void>
    get(key: string): Promise<IdempotencyRecord | null>
    purgeOlderThan(cutoff: string): Promise<number>
  }
  agentAudit: {
    append(entry: NewAuditEntry): Promise<AuditEntry>
    /** Newest first, keyset cursor on `id`. */
    list(filter: AuditFilter): Promise<{ items: AuditEntry[]; nextCursor: string | null }>
    /** Deletes rows with `at < cutoff` (strictly older). Returns the count. */
    purgeOlderThan(cutoff: string): Promise<number>
  }
  agentJobs: {
    create(record: NewAgentJob): Promise<AgentJobRecord>
    get(id: string): Promise<AgentJobRecord | null>
    update(id: string, patch: Partial<AgentJobPatch>): Promise<AgentJobRecord | null>
    heartbeat(id: string, ownerId: string, now: number): Promise<void>
    findByDeployment(deploymentId: string): Promise<AgentJobRecord[]>
    /** Rows with stored_status `running`. */
    listActive(): Promise<AgentJobRecord[]>
    purgeFinishedOlderThan(cutoff: string): Promise<number>
  }
  agentOrigins: {
    record(
      entity: AgentOriginEntity,
      projectId: string,
      entityId: string,
      client: ClientIdentity | null,
      sessionId: string | null,
    ): Promise<void>
    get(
      entity: AgentOriginEntity,
      projectId: string,
      ids: readonly string[],
    ): Promise<Map<string, ClientIdentity>>
    /**
     * Deletes rows with `createdAt < cutoff` (strictly older) whose entity is
     * gone: no deployment with the id, or no story or promotion with the
     * (project id, id). Returns the count (R23.6).
     */
    purgeOrphansOlderThan(cutoff: string): Promise<number>
  }
  agentSessions: {
    upsert(row: AgentSessionRow): Promise<void>
    heartbeat(sessionId: string, now: number): Promise<void>
    remove(sessionId: string): Promise<void>
    listLive(now: number, maxAgeMs: number): Promise<AgentSessionRow[]>
    purgeStale(now: number, maxAgeMs: number): Promise<number>
  }
  changeFeed: {
    currentSeq(): Promise<number>
    /** Ascending by seq. */
    since(seq: number): Promise<{ entity: string; entityId: string; seq: number }[]>
    purgeOlderThan(cutoffSeq: number): Promise<number>
  }
  monitorLease: {
    /** One atomic upsert. Returns true when `ownerId` owns the lease afterwards (R4.3, R4.4). */
    acquireOrRenew(input: {
      ownerId: string
      ownerKind: 'web' | 'mcp-stdio'
      pid: number
      now: number
      ttlMs: number
    }): Promise<boolean>
    release(ownerId: string): Promise<void>
    get(): Promise<MonitorLeaseRecord | null>
  }
  projectLocks: {
    /** Succeeds when no row exists or the row has expired (R4.9, R4.11). */
    acquire(input: {
      projectId: string
      holderId: string
      operation: string
      now: number
      ttlMs: number
    }): Promise<{ ok: true } | { ok: false; heldBy: ProjectLockHolder }>
    renew(projectId: string, holderId: string, now: number, ttlMs: number): Promise<boolean>
    release(projectId: string, holderId: string): Promise<void>
    holder(projectId: string, now: number): Promise<ProjectLockHolder | null>
  }
  sampleJobs: {
    /** Canceled-at in epoch ms, or null (R4.12). */
    getCanceledAt(jobId: string): Promise<number | null>
    /** First write wins. */
    setCanceled(jobId: string, canceledAt: number): Promise<void>
  }
}

// --- Org history tracking (pipeline-project-ux-and-org-tracking, migration 5) ---

export type { TrackingSelection }

/** Interval bounds in minutes between scheduled Syncs (R10.1). */
export const TRACKING_INTERVAL_MIN_MINUTES = 5
export const TRACKING_INTERVAL_MAX_MINUTES = 1440

/** One Environment's tracking settings (`tracking_settings`, R9.9). */
export type TrackingSettings = {
  envId: string
  enabled: boolean
  /** 5 to 1,440 (R10.1). */
  intervalMinutes: number
  selection: TrackingSelection
  /** When the scheduler last checked the Environment, or null before the first check. */
  lastCheckAt: string | null
  updatedAt: string
}

/** The Audit_Trail part of an Environment's Sync_Point (`tracking_sync_points`). */
export type StoredSyncPoint = Omit<SyncPoint, 'lastModified'> & { envId: string }

/** One Tracked_Component stored on the History_Branch (`tracked_components`). */
export type TrackedComponent = {
  envId: string
  /** `Type:FullName`. */
  changeId: string
  lastModified: string
  /** Retrieve-relative paths of the component's files in the worktree. */
  paths: string[]
  /** The History_Branch commit that last wrote the component. */
  lastCommit: string
}

export type OrgSyncKind = 'scheduled' | 'manual' | 'full' | 'pre_compare' | 'initial'
export type OrgSyncStatus = 'running' | 'succeeded' | 'failed'

/** One Sync record (`org_syncs`, R9.9). */
export type OrgSync = {
  id: string
  envId: string
  kind: OrgSyncKind
  status: OrgSyncStatus
  changedCount: number
  deletedCount: number
  unmappedSections: string[]
  commitSha: string | null
  errorMessage: string | null
  /** The process that runs the Sync (the Monitor_Lease owner id), for the startup sweep. */
  ownerId: string | null
  startedAt: string
  finishedAt: string | null
}

/** How a Sync ended, written by `orgSyncs.finish`. */
export type OrgSyncOutcome = {
  status: Exclude<OrgSyncStatus, 'running'>
  changedCount: number
  deletedCount: number
  unmappedSections: string[]
  commitSha: string | null
  errorMessage: string | null
}

/**
 * Tracking rows `orgSyncs.finish` writes in the same transaction as the
 * outcome, so the Sync_Point and tracked components only move when the Sync
 * record does (R10.8, R10.9).
 */
export type OrgSyncCommit = {
  upsert: Omit<TrackedComponent, 'envId'>[]
  /** Change ids whose `tracked_components` rows are deleted. */
  remove: string[]
  /** Replaces the Sync_Point; null leaves it unchanged. */
  syncPoint: Omit<StoredSyncPoint, 'envId'> | null
}

/** Default and maximum page sizes for `orgSyncs.listRecent`. */
export const ORG_SYNCS_RECENT_DEFAULT = 20
export const ORG_SYNCS_RECENT_MAX = 100

export interface TrackingStorage {
  trackingSettings: {
    get(envId: string): Promise<TrackingSettings | null>
    /** Every Environment with settings, ordered by env id. */
    list(): Promise<TrackingSettings[]>
    /**
     * Upsert. Keeps `lastCheckAt`. Throws StorageConstraintError
     * `environment_unknown` or `tracking_interval_range`.
     */
    save(input: {
      envId: string
      enabled: boolean
      intervalMinutes: number
      selection: TrackingSelection
    }): Promise<TrackingSettings>
    /** Records a scheduler check. No-op when the Environment has no settings. */
    setLastCheck(envId: string, at: string): Promise<void>
  }
  trackingSyncPoints: {
    get(envId: string): Promise<StoredSyncPoint | null>
    /** Upsert. Throws StorageConstraintError `environment_unknown`. */
    save(point: StoredSyncPoint): Promise<void>
  }
  trackedComponents: {
    /** One Environment's components, ordered by change id. */
    list(envId: string): Promise<TrackedComponent[]>
    get(envId: string, changeId: string): Promise<TrackedComponent | null>
    /** Upsert keyed by (env, change id). Throws StorageConstraintError `environment_unknown`. */
    upsert(component: TrackedComponent): Promise<void>
    remove(envId: string, changeId: string): Promise<void>
  }
  orgSyncs: {
    /**
     * Inserts a `running` Sync. Throws StorageConstraintError `sync_running`
     * when the Environment already has one (R9.7), or `environment_unknown`.
     */
    start(input: { envId: string; kind: OrgSyncKind; ownerId: string | null }): Promise<OrgSync>
    /**
     * Compare-and-set from `running`: writes the outcome and `finishedAt`, and
     * applies `commit` in the same transaction. Returns null, writing nothing,
     * when the Sync does not exist or is no longer running.
     */
    finish(id: string, outcome: OrgSyncOutcome, commit?: OrgSyncCommit): Promise<OrgSync | null>
    get(id: string): Promise<OrgSync | null>
    /** The Environment's running Sync, if any. */
    running(envId: string): Promise<OrgSync | null>
    /** Newest first; `limit` defaults to 20 and is clamped to 1 to 100. */
    listRecent(envId: string, limit?: number): Promise<OrgSync[]>
    /** Every running Sync, oldest first, for the startup sweep. */
    listRunning(): Promise<OrgSync[]>
  }
  trackingHistory: {
    /**
     * Deletes the Environment's Sync_Point, tracked components, and Sync
     * records, keeping its settings (R9.8). Throws StorageConstraintError
     * `sync_running` when a Sync is running for it, deleting nothing.
     */
    deleteAllForEnv(envId: string): Promise<void>
  }
}

// --- Org lifecycle (org-lifecycle-management, migration 6) ------------------

/** Long-running org actions tracked as Org_Operations (R12.1). */
export type OrgOperationKind =
  | 'scratch_create'
  | 'scratch_delete'
  | 'push'
  | 'pull'
  | 'test_run'
  | 'sandbox_create'
  | 'sandbox_refresh'
  | 'sandbox_delete'

export const ORG_OPERATION_KINDS: readonly OrgOperationKind[] = [
  'scratch_create',
  'scratch_delete',
  'push',
  'pull',
  'test_run',
  'sandbox_create',
  'sandbox_refresh',
  'sandbox_delete',
]

/** R12.2. `pending` and `running` are active; the rest are final. */
export type OrgOperationStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled'

export const ACTIVE_ORG_OPERATION_STATUSES: readonly OrgOperationStatus[] = ['pending', 'running']
export const FINAL_ORG_OPERATION_STATUSES: readonly OrgOperationStatus[] = ['succeeded', 'failed', 'canceled']

/** Who started an Org_Operation. */
export type OrgOperationActor = 'user' | 'agent'

/** One Org_Operation (`org_operations`, R12.1). */
export type OrgOperation = {
  id: string
  mode: OrgSourceMode
  kind: OrgOperationKind
  status: OrgOperationStatus
  /** At most one active operation per (mode, targetKey) (R12.4). */
  targetKey: string
  /** Other target keys the operation uses, checked by the BusyGuard. */
  relatedKeys: string[]
  /** Alias, username, or Sandbox_Name for display. */
  targetLabel: string
  /** Designated_Dev_Hub or Production_Org username. */
  parentOrg: string | null
  projectId: string | null
  /** Validated inputs. Never secrets. */
  params: Record<string, unknown>
  /** ScratchOrgInfo id, test run id, or Sandbox_Name. */
  jobRef: string | null
  progress: unknown | null
  result: unknown | null
  errorMessage: string | null
  actor: OrgOperationActor
  /** The process that runs a non-resumable kind. */
  ownerId: string | null
  /** Epoch milliseconds of the last status read. */
  lastPolledAt: number | null
  /** Epoch milliseconds before which the monitor does not poll (backoff). */
  nextAttemptAt: number | null
  pollFailures: number
  startedAt: string
  /** Set when the status becomes final (R12.7). */
  finishedAt: string | null
}

/** Fields the caller supplies; storage assigns id, pollFailures 0, and startedAt. */
export type NewOrgOperation = Pick<
  OrgOperation,
  'mode' | 'kind' | 'targetKey' | 'targetLabel' | 'params' | 'actor'
> &
  Partial<Pick<OrgOperation, 'status' | 'relatedKeys' | 'parentOrg' | 'projectId' | 'jobRef' | 'ownerId'>>

/** Fields `orgOperations.update` may change. */
export type OrgOperationPatch = Partial<
  Pick<
    OrgOperation,
    | 'status'
    | 'jobRef'
    | 'progress'
    | 'result'
    | 'errorMessage'
    | 'ownerId'
    | 'lastPolledAt'
    | 'nextAttemptAt'
    | 'pollFailures'
    | 'params'
  >
>

/** A scratch org OpenDeployer created (`managed_scratch_orgs`). */
export type ManagedScratchOrg = {
  id: string
  mode: OrgSourceMode
  username: string
  orgId: string
  alias: string | null
  devHubUsername: string
  expirationDate: string
  /** The scratch_create operation that made it. */
  operationId: string | null
  createdAt: string
  deletedAt: string | null
}

/** Fields the caller supplies; storage assigns id and createdAt. */
export type NewManagedScratchOrg = Omit<ManagedScratchOrg, 'id' | 'createdAt' | 'deletedAt'>

/** The Designated_Dev_Hub of one mode (`dev_hubs`, R15.3). */
export type DevHubDesignation = { username: string; designatedAt: string }

export interface OrgLifecycleStorage {
  devHubs: {
    get(mode: OrgSourceMode): Promise<DevHubDesignation | null>
    set(mode: OrgSourceMode, username: string): Promise<void>
    clear(mode: OrgSourceMode): Promise<void>
  }
  managedScratchOrgs: {
    list(mode: OrgSourceMode): Promise<ManagedScratchOrg[]>
    create(input: NewManagedScratchOrg): Promise<ManagedScratchOrg>
    markDeleted(mode: OrgSourceMode, username: string, at: string): Promise<void>
  }
  orgOperations: {
    /** Throws StorageConstraintError `org_operation_target_busy` when the target has an active operation (R12.4). */
    create(input: NewOrgOperation): Promise<OrgOperation>
    get(id: string): Promise<OrgOperation | null>
    /** Ordered by startedAt descending, ties by id descending (R12.3). */
    list(mode: OrgSourceMode, limit?: number): Promise<OrgOperation[]>
    /** Pending and running operations, of one mode or all modes. */
    listActive(mode?: OrgSourceMode): Promise<OrgOperation[]>
    /** Sets finishedAt when the status becomes final (R12.7). */
    update(id: string, patch: OrgOperationPatch): Promise<OrgOperation>
  }
}

// --- Data migration (bulk-data-migration, migration 7) ----------------------
// The design calls the schema "Schema_Migration 6"; it ships as version 7.

/** Fields the caller supplies; storage assigns id and timestamps. `name` is stored trimmed. */
export type NewMigrationPlan = Pick<MigrationPlan, 'mode' | 'name' | 'sourceEnvId' | 'targetEnvId' | 'objects' | 'options'>

/** Fields `migrationPlans.update` may change. Storage sets `updatedAt`. */
export type MigrationPlanPatch = Partial<
  Pick<MigrationPlan, 'name' | 'sourceEnvId' | 'targetEnvId' | 'objects' | 'options'>
>

/** Fields the caller supplies; storage assigns id, `cancelRequested` false, and `startedAt`. */
export type NewMigrationRun = Pick<
  MigrationRun,
  | 'mode'
  | 'planId'
  | 'kind'
  | 'planSnapshot'
  | 'sourceEnvId'
  | 'targetEnvId'
  | 'sourceOrgId'
  | 'targetOrgId'
  | 'actor'
> &
  Partial<Pick<MigrationRun, 'parentRunId' | 'comparisonId' | 'onlySourceIds' | 'status' | 'stage'>>

/** Fields `migrationRuns.update` may change. Storage sets `finishedAt` when the status becomes final. */
export type MigrationRunPatch = Partial<
  Pick<MigrationRun, 'status' | 'stage' | 'cancelRequested' | 'totals' | 'errorMessage'>
>

/**
 * Result of `migrationRuns.create`. A non-dry run is refused while another
 * non-dry run of the same mode is pending or running for the target
 * Environment; `runningId` names that run (R13.5).
 */
export type CreateMigrationRunResult =
  | { ok: true; run: MigrationRun }
  | { ok: false; reason: 'target_busy'; runningId: string }

/** Fields the caller supplies for one step; storage assigns id and `runId`. */
export type NewRunStep = Pick<RunStep, 'seq' | 'object' | 'kind'> &
  Partial<Pick<RunStep, 'status' | 'jobs' | 'counts'>>

/** Fields `runSteps.update` may change. */
export type RunStepPatch = Partial<Pick<RunStep, 'status' | 'jobs' | 'counts' | 'errorMessage' | 'errorFile'>>

/** The ID_Map entries of one object between two orgs. */
export type IdMapScope = Pick<IdMapEntry, 'mode' | 'sourceOrgId' | 'targetOrgId' | 'object'>

/** One ID_Map write; storage assigns `createdAt` and clears `rolledBackAt`. */
export type IdMapPut = Omit<IdMapEntry, 'createdAt' | 'rolledBackAt'>

/** Rollback data counts of one object: records the runs created and records they updated (R12.1, R12.3). */
export type RunRecordCounts = { created: number; updated: number }

/** Fields the caller supplies; storage assigns id and `startedAt`. */
export type NewDataComparison = Pick<
  DataComparison,
  'mode' | 'planId' | 'sourceEnvId' | 'targetEnvId' | 'spec' | 'actor'
> &
  Partial<Pick<DataComparison, 'status' | 'stage'>>

/** Fields `dataComparisons.update` may change. Storage sets `finishedAt` when the status becomes final. */
export type DataComparisonPatch = Partial<
  Pick<DataComparison, 'status' | 'stage' | 'jobs' | 'counts' | 'errorMessage'>
>

/** Default and maximum page sizes for the run and comparison lists. */
export const MIGRATION_LIST_DEFAULT = 20
export const MIGRATION_LIST_MAX = 100

/** Rows per statement that `idMap.putMany` and `runRecords.putMany` write at a time. */
export const MIGRATION_BATCH_SIZE = 500

export interface DataMigrationStorage {
  migrationPlans: {
    /** Live (not deleted) plans of the mode, ordered by name ignoring case, ties by id. */
    list(mode: OrgSourceMode): Promise<MigrationPlan[]>
    /** A live plan; null when it does not exist or was deleted. */
    get(id: string): Promise<MigrationPlan | null>
    /**
     * Throws StorageConstraintError `migration_plan_name_taken` (R1.3),
     * `migration_plan_same_environment` (R1.4), or `environment_unknown`.
     */
    create(input: NewMigrationPlan): Promise<MigrationPlan>
    /** Same constraints as `create`. Throws StorageNotFoundError `migration_plan` for a missing or deleted plan. */
    update(id: string, patch: MigrationPlanPatch): Promise<MigrationPlan>
    /**
     * Soft delete: the row, its runs, and its ID_Map entries are kept (R1.7). Frees the name.
     * No-op for a missing or already deleted plan.
     */
    delete(id: string): Promise<void>
  }
  migrationRuns: {
    create(input: NewMigrationRun): Promise<CreateMigrationRunResult>
    get(id: string): Promise<MigrationRun | null>
    /** Runs of a plan, newest first (startedAt descending, ties by id descending). */
    listForPlan(planId: string, limit?: number): Promise<MigrationRun[]>
    /** Retry, copy, and Rollback runs whose parent is the run, oldest first. */
    listChildren(parentRunId: string): Promise<MigrationRun[]>
    /** Pending and running runs, of one mode or all modes, oldest first. */
    listActive(mode?: OrgSourceMode): Promise<MigrationRun[]>
    /**
     * Throws StorageNotFoundError `migration_run`, or StorageConstraintError
     * `migration_value_invalid` when a final run would become active again.
     */
    update(id: string, patch: MigrationRunPatch): Promise<MigrationRun>
  }
  runSteps: {
    /** Inserts the steps of a run in one transaction. `seq` is unique per run. */
    createMany(runId: string, steps: NewRunStep[]): Promise<RunStep[]>
    get(id: string): Promise<RunStep | null>
    /** Steps of a run ordered by seq. */
    list(runId: string): Promise<RunStep[]>
    /** Throws StorageNotFoundError `run_step`. */
    update(id: string, patch: RunStepPatch): Promise<RunStep>
  }
  idMap: {
    /**
     * Upserts on (mode, sourceOrgId, targetOrgId, object, sourceId): a newer
     * write replaces the target id, run id, and origin and clears
     * `rolledBackAt` (R8.6, R11.1). Writes in batches of MIGRATION_BATCH_SIZE.
     */
    putMany(entries: readonly IdMapPut[]): Promise<void>
    /** Active (not rolled back) entries for the given source ids; missing ids are absent from the map. */
    getMany(scope: IdMapScope, sourceIds: readonly string[]): Promise<Map<string, IdMapEntry>>
    /** Streams the active entries of the scope ordered by sourceId, without loading them all. */
    forObject(scope: IdMapScope): AsyncIterable<IdMapEntry>
    /** Number of active entries of the scope (R15.5). */
    count(scope: IdMapScope): Promise<number>
    /** Sets `rolledBackAt` on active entries whose target id is in `targetIds` (R12.5). Returns rows changed. */
    markRolledBack(
      scope: Omit<IdMapScope, 'sourceOrgId'>,
      targetIds: readonly string[],
      at: string,
    ): Promise<number>
  }
  runRecords: {
    /** Inserts or replaces on (runId, targetId). Writes in batches of MIGRATION_BATCH_SIZE (R8.9). */
    putMany(records: readonly RunRecord[]): Promise<void>
    /** Streams the records of the runs, ordered by object then targetId. */
    forRuns(runIds: readonly string[]): AsyncIterable<RunRecord>
    /** Created and updated counts per object for the runs (R12.1, R12.3). */
    countForRuns(runIds: readonly string[]): Promise<Record<string, RunRecordCounts>>
    /** Deletes the records of runs that finished before the cutoff (R13.9). Returns rows deleted. */
    deleteForRunsFinishedBefore(cutoff: string): Promise<number>
  }
  dataComparisons: {
    create(input: NewDataComparison): Promise<DataComparison>
    get(id: string): Promise<DataComparison | null>
    /** Newest first (startedAt descending, ties by id descending). */
    list(mode: OrgSourceMode, limit?: number): Promise<DataComparison[]>
    /** Pending and running comparisons, of one mode or all modes, oldest first. */
    listActive(mode?: OrgSourceMode): Promise<DataComparison[]>
    /**
     * Throws StorageNotFoundError `data_comparison`, or StorageConstraintError
     * `migration_value_invalid` when a final comparison would become active again.
     */
    update(id: string, patch: DataComparisonPatch): Promise<DataComparison>
    /**
     * Deletes comparisons with a final status that finished before the cutoff
     * (R15.18). Active comparisons are never deleted. A comparison referenced by
     * a Migration_Run (`comparisonId` of a copy_missing run) is kept, so the
     * run's history keeps its link and the foreign key holds. Writes no change
     * feed entry. Returns rows deleted.
     */
    deleteFinishedBefore(cutoff: string): Promise<number>
  }
}

/**
 * Kind of a Stored_Copy in the Detail_Store: `DetailKind` from the pure
 * lib/org-details/kinds.ts (type-only import, so no runtime cycle). SQL does
 * not check the kind; the service rejects unknown kinds.
 */
export type OrgDetailKind = DetailKind

/** One Stored_Copy in the Detail_Store (org-metadata-cache R1.1, R1.2). */
export interface OrgDetailRow {
  mode: OrgSourceMode
  kind: OrgDetailKind
  /** Org username, or '' for kinds not scoped to an org (Org_List). */
  scope: string
  /** Object API name, change window in days, or ''. */
  key: string
  /** JSON produced by the kind's codec. */
  payload: string
  /** ISO 8601 Read_Time. */
  readAt: string
  /** Set by `markStale`; a row is stale when now >= min(readAt + limit, staleAt). */
  staleAt: string | null
  /** Cross-process refresh lease; free when null or in the past. */
  refreshingUntil: string | null
  lastErrorAt: string | null
  lastErrorKind: string | null
  /** Already redacted by the caller. */
  lastErrorMessage: string | null
}

/** Fields `OrgDetailStore.put` writes; the lease and last error are cleared. */
export type OrgDetailPut = Omit<
  OrgDetailRow,
  'refreshingUntil' | 'lastErrorAt' | 'lastErrorKind' | 'lastErrorMessage'
>

export type OrgDetailError = { kind: string; message: string; at: string }

/** The Detail_Store (org-metadata-cache design, "Storage"). */
export interface OrgDetailStore {
  get(mode: OrgSourceMode, kind: OrgDetailKind, scope: string, key: string): Promise<OrgDetailRow | null>
  /** Inserts or replaces the row and clears `refreshingUntil` and the `lastError*` fields. */
  put(row: OrgDetailPut): Promise<void>
  /**
   * Sets `refreshingUntil = until` when the lease is free (null or before `now`).
   * Works whether or not the row exists; a lease on a missing row is not
   * visible to `get` and ends with `put` or `releaseLease`. Returns true when
   * the lease was taken.
   */
  takeLease(
    mode: OrgSourceMode,
    kind: OrgDetailKind,
    scope: string,
    key: string,
    until: string,
    now: string,
  ): Promise<boolean>
  /**
   * Clears `refreshingUntil`. With `error`, records it in the `lastError*`
   * fields; the payload and Read_Time are never changed (R1.3).
   */
  releaseLease(
    mode: OrgSourceMode,
    kind: OrgDetailKind,
    scope: string,
    key: string,
    error?: OrgDetailError,
  ): Promise<void>
  /**
   * Sets `staleAt = at` on the row with the key, or on every row of the
   * (mode, kind, scope) when `key` is null. Returns rows changed.
   */
  markStale(
    mode: OrgSourceMode,
    kind: OrgDetailKind,
    scope: string,
    key: string | null,
    at: string,
  ): Promise<number>
  /**
   * Deletes rows of the mode whose scope is neither '' nor one of `usernames`
   * (R1.7). Rows of the other mode are untouched. Returns rows deleted.
   */
  deleteScopesNotIn(mode: OrgSourceMode, usernames: readonly string[]): Promise<number>
}

/** The org metadata cache namespace (migration 8). */
export interface OrgDetailStorage {
  orgDetails: OrgDetailStore
}

/**
 * The Storage_Interface: the core namespaces plus the agent, tracking, org
 * lifecycle, data migration, and org detail namespaces.
 */
export interface Storage
  extends CoreStorage,
    AgentStorage,
    TrackingStorage,
    OrgLifecycleStorage,
    DataMigrationStorage,
    OrgDetailStorage {}
