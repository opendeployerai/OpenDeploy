// SqliteStorage: the Storage_Interface backed by the Local_Database.
//
// It follows the same rules as MemoryStorage (see the header of ../memory.ts),
// so the two give equal results for every operation:
// - Every mutation runs in one `BEGIN IMMEDIATE` transaction.
// - Deployment status changes are compare-and-set `UPDATE … WHERE id = ? AND
//   status = ?` statements. When no row changes, a follow-up read inside the
//   same transaction tells `not_found` from `wrong_status`.
// - `markRunning` relies on the `deployments_one_running_per_target` unique
//   index and maps a conflict to `target_busy` with the running deployment's id.
// - Selected changes, progress, errors, test failures, and message parts are
//   JSON array columns. Settings values are stored as JSON.
// - Insertion order (rowid) breaks ties between equal timestamps or positions.
// - Project label and root uniqueness is checked before the insert, with the
//   `projects_label_active`/`projects_root_active` index conflicts mapped to the
//   same StorageConstraintError. Snapshot component ids and files are JSON arrays.
// - project_git rows are upserted with the Remote URL redacted (R8.7) and are
//   deleted with the project, also explicitly in case foreign keys are off.
// - Pipeline tables (migration 3): `US-NNNN` and `PNNNN` ids are allocated as
//   the project's highest number + 1 inside the insert's transaction. A second
//   active promotion is rejected before the write, and a
//   `promotions_one_active_per_project` conflict maps to the same
//   `promotion_active` error (R14.11). Stage and run-log rules repeat
//   MemoryStorage's checks, with the indexes and CHECKs as a backstop. Change
//   lists, story ids, and merge results are JSON arrays; story_changes and
//   promotion_stories mirror them. Pipeline rows are deleted with the project,
//   also explicitly in case foreign keys are off.
//
// - Agent namespaces (migration 4) live in ./agent.ts; see its header.
//
// This directory is the only place allowed to import `node:sqlite`.

import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { ChatConversation, ChatMessageRecord } from '../../chat-types'
import type { DeploymentStatus, StepView } from '../../deployment-types'
import type {
  DeploymentSource,
  DeploymentSourceKind,
  FileHash,
  LocalProject,
  NewLocalProject,
  RetrieveSnapshot,
} from '../../projects/types'
import { StorageConstraintError, StorageNotFoundError } from '../errors'
import {
  INACTIVE_PROMOTION_STATES,
  LOG_LINES_MAX,
  capLogMessage,
  type MergeResult,
  type PipelineRunStatus,
  type StageStatusValue,
  type StageType,
} from '../../pipeline/types'
import { reorderedStageGraph, resolveStageGraph } from '../stage-graph'
import {
  DEFAULT_SETTINGS,
  type NewPipelineRun,
  type NewPromotion,
  type NewStage,
  type NewUserStory,
  type Pipeline,
  type PipelineRun,
  type PipelineRunLog,
  type Promotion,
  type PromotionState,
  type StoryStageStatus,
  type UserStory,
  type ComponentError,
  type DeployOutcome,
  type Deployment,
  type Environment,
  type JobProgress,
  type MarkRunningResult,
  type MutationResult,
  type NewChatMessage,
  type NewDeploymentRecord,
  type NewEnvironment,
  type OrgSourceMode,
  type OrgType,
  type ProjectGitSettings,
  type SelectedChange,
  type Settings,
  type AgentStorage,
  type Storage,
  type TestFailure,
  type TestLevel,
  type TrackingStorage,
  type OrgLifecycleStorage,
  type DataMigrationStorage,
  type OrgDetailStorage,
  type ValidationOutcome,
  type ValidationStatus,
} from '../types'
import { redactGitText, redactRemoteUrl } from '../../git/redact'
import { SqliteAgentStore } from './agent'
import { SqliteTrackingStore } from './tracking'
import { SqliteOrgLifecycleStore } from './org-lifecycle'
import { SqliteDataMigrationStore } from './data-migration'
import { SqliteOrgDetailStore } from './org-details'
import { migrate, openDatabase } from './migrate'
import { MIGRATIONS } from './migrations'

export type SqliteStorageOptions = (
  | {
      /** Database file to open (or `:memory:`). The storage closes it on `close()`. */
      path: string
      db?: never
    }
  | {
      /** An open connection. The caller keeps ownership; `close()` leaves it open. */
      db: DatabaseSync
      path?: never
    }
) & {
  /** Clock used for generated timestamps. Defaults to the system clock. */
  now?: () => Date
  /** Id generator. Defaults to `crypto.randomUUID`. */
  newId?: () => string
}

const NAME_MAX_LENGTH = 80
const DEFAULT_CONVERSATION_TITLE = 'New conversation'
/** SQLITE_CONSTRAINT_UNIQUE, the extended result code for a unique index conflict. */
const SQLITE_CONSTRAINT_UNIQUE = 2067

type Row = Record<string, SQLInputValue>

type EnvironmentRow = {
  id: string
  username: string
  alias: string | null
  label: string
  org_type: OrgType
  instance_url: string | null
  position: number
  mode: OrgSourceMode
  created_at: string
  removed_at: string | null
}

type DeploymentRow = {
  id: string
  mode: OrgSourceMode
  name: string
  source_env_id: string
  target_env_id: string
  source_username: string
  target_username: string
  source_label: string
  target_label: string
  target_org_type: OrgType
  status: DeploymentStatus
  changes: string
  selection_hash: string
  deploy_job_id: string | null
  progress: string | null
  errors: string
  test_failures: string
  failure_message: string | null
  validation_status: ValidationStatus
  validation_job_id: string | null
  validation_test_level: TestLevel | null
  validation_selection_hash: string | null
  validation_quick_deploy: number
  validation_errors: string
  validation_test_failures: string
  validation_finished_at: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  last_polled_at: string | null
  source_kind: DeploymentSourceKind
  source_project_id: string | null
  source_project_label: string | null
  source_promotion_id: string | null
}

type MessageRow = {
  id: string
  client_message_id: string
  conversation_id: string
  role: ChatMessageRecord['role']
  content: string
  parts: string
  created_at: string
}

function toEnvironment(row: EnvironmentRow): Environment {
  return {
    id: row.id,
    username: row.username,
    alias: row.alias,
    label: row.label,
    orgType: row.org_type,
    instanceUrl: row.instance_url,
    position: Number(row.position),
    mode: row.mode,
    createdAt: row.created_at,
    removedAt: row.removed_at,
  }
}

type ProjectRow = {
  id: string
  mode: OrgSourceMode
  label: string
  root: string
  default_package_dir: string
  version_control: number
  created_at: string
}

type SnapshotRow = {
  project_id: string
  source_env_id: string | null
  source_label: string
  component_ids: string
  files: string
  finished_at: string
}

function toProject(row: ProjectRow): LocalProject {
  return {
    id: row.id,
    mode: row.mode,
    label: row.label,
    root: row.root,
    defaultPackageDir: row.default_package_dir,
    versionControl: Number(row.version_control) === 1,
    createdAt: row.created_at,
  }
}

type ProjectGitRow = {
  project_id: string
  remote_name: string | null
  remote_url: string | null
  main_branch: string
  identity_set: number
  updated_at: string
}

function toProjectGit(row: ProjectGitRow): ProjectGitSettings {
  return {
    projectId: row.project_id,
    remoteName: row.remote_name,
    remoteUrl: row.remote_url,
    mainBranch: row.main_branch,
    identitySet: Number(row.identity_set) === 1,
    updatedAt: row.updated_at,
  }
}

function toSnapshot(row: SnapshotRow): RetrieveSnapshot {
  return {
    projectId: row.project_id,
    sourceEnvId: row.source_env_id,
    sourceLabel: row.source_label,
    componentIds: JSON.parse(row.component_ids) as string[],
    files: JSON.parse(row.files) as FileHash[],
    finishedAt: row.finished_at,
  }
}

/**
 * Reads the Deployment_Source columns. `source_project_id` becomes null when the
 * project is removed (`on delete set null`); the row then reads back with an
 * empty `projectId` and its stored label (R12.5).
 *
 * Migration 3 stores a promotion's `promotionId` (`source_promotion_id`). The
 * worktree path is derived from the data directory, not stored, so it reads
 * back empty here; the pipeline layer fills it in.
 */
function toSource(row: DeploymentRow): DeploymentSource {
  const projectId = row.source_project_id ?? ''
  const projectLabel = row.source_project_label ?? ''
  if (row.source_kind === 'project') return { kind: 'project', projectId, projectLabel }
  if (row.source_kind === 'promotion') {
    const promotionId = row.source_promotion_id ?? ''
    return { kind: 'promotion', projectId, projectLabel, promotionId, worktree: '' }
  }
  return { kind: 'org' }
}

function toDeployment(row: DeploymentRow): Deployment {
  return {
    id: row.id,
    mode: row.mode,
    name: row.name,
    source: toSource(row),
    sourceEnvId: row.source_env_id,
    targetEnvId: row.target_env_id,
    sourceUsername: row.source_username,
    targetUsername: row.target_username,
    sourceLabel: row.source_label,
    targetLabel: row.target_label,
    targetOrgType: row.target_org_type,
    status: row.status,
    changes: JSON.parse(row.changes) as SelectedChange[],
    selectionHash: row.selection_hash,
    deployJobId: row.deploy_job_id,
    progress: row.progress === null ? null : (JSON.parse(row.progress) as StepView[]),
    errors: JSON.parse(row.errors) as ComponentError[],
    testFailures: JSON.parse(row.test_failures) as TestFailure[],
    failureMessage: row.failure_message,
    validation: {
      status: row.validation_status,
      jobId: row.validation_job_id,
      testLevel: row.validation_test_level,
      selectionHash: row.validation_selection_hash,
      quickDeployEligible: Number(row.validation_quick_deploy) === 1,
      errors: JSON.parse(row.validation_errors) as ComponentError[],
      testFailures: JSON.parse(row.validation_test_failures) as TestFailure[],
      finishedAt: row.validation_finished_at,
    },
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastPolledAt: row.last_polled_at,
  }
}

function toMessage(row: MessageRow): ChatMessageRecord {
  return {
    id: row.id,
    client_message_id: row.client_message_id,
    conversation_id: row.conversation_id,
    role: row.role,
    content: row.content,
    parts: JSON.parse(row.parts) as unknown[],
    created_at: row.created_at,
  }
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { errcode?: unknown }).errcode === SQLITE_CONSTRAINT_UNIQUE
  )
}

// --- Pipeline rows (Part 2b, migration 3) -----------------------------------

/** SQLITE_CONSTRAINT_CHECK, the extended result code for a failed CHECK. */
const SQLITE_CONSTRAINT_CHECK = 275
const STORY_TITLE_MAX = 80
const STORY_ID_PREFIX = 'US-'
const PROMOTION_ID_PREFIX = 'P'
const RESERVED_BRANCH_PREFIXES = ['feature/', 'promotion/']
/** INACTIVE_PROMOTION_STATES as an SQL list; matches `promotions_one_active_per_project`. */
const INACTIVE_STATES_SQL = INACTIVE_PROMOTION_STATES.map((s) => `'${s}'`).join(', ')

type UserStoryRow = {
  id: string
  project_id: string
  title: string
  start_stage_id: string
  change_list: string
  created_at: string
}

type PipelineRow = {
  id: string
  project_id: string
  main_branch: string
  auto_validate: number
  created_at: string
}

type StageRow = {
  id: string
  pipeline_id: string
  position: number
  environment_id: string
  env_branch: string
  auto_validate: number
  stage_type: StageType
  destination_stage_id: string | null
}

type PromotionRow = {
  id: string
  project_id: string
  source_stage_id: string
  dest_stage_id: string
  story_ids: string
  branch: string
  state: PromotionState
  is_back_promotion: number
  deployment_id: string | null
  created_at: string
}

type StageStatusRow = {
  project_id: string
  story_id: string
  stage_id: string
  value: StageStatusValue
  promotion_id: string | null
  updated_at: string | null
  prior_value: StageStatusValue | null
  prior_promotion_id: string | null
}

type PipelineRunRow = {
  id: string
  promotion_id: string
  project_id: string
  source_stage_id: string
  dest_stage_id: string
  story_ids: string
  branch: string
  merge_results: string
  deployment_id: string | null
  validation_result: PipelineRun['validationResult']
  env_merge_result: PipelineRun['envMergeResult']
  status: PipelineRunStatus
  started_at: string
  finished_at: string | null
}

type RunLogRow = {
  run_id: string
  seq: number
  step: string
  level: PipelineRunLog['level']
  message: string
  at: string
}

function toUserStory(row: UserStoryRow): UserStory {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    startStageId: row.start_stage_id,
    changeList: JSON.parse(row.change_list) as string[],
    createdAt: row.created_at,
  }
}

function toPipeline(row: PipelineRow, stages: StageRow[]): Pipeline {
  return {
    id: row.id,
    projectId: row.project_id,
    mainBranch: row.main_branch,
    autoValidate: Number(row.auto_validate) === 1,
    stages: stages.map((stage) => ({
      id: stage.id,
      pipelineId: stage.pipeline_id,
      position: Number(stage.position),
      environmentId: stage.environment_id,
      envBranch: stage.env_branch,
      autoValidate: Number(stage.auto_validate) === 1,
      stageType: stage.stage_type,
      destinationStageId: stage.destination_stage_id,
    })),
  }
}

function toPromotion(row: PromotionRow): Promotion {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceStageId: row.source_stage_id,
    destStageId: row.dest_stage_id,
    storyIds: JSON.parse(row.story_ids) as string[],
    branch: row.branch,
    state: row.state,
    isBackPromotion: Number(row.is_back_promotion) === 1,
    deploymentId: row.deployment_id,
    createdAt: row.created_at,
  }
}

function toStageStatus(row: StageStatusRow): StoryStageStatus {
  return {
    storyId: row.story_id,
    stageId: row.stage_id,
    value: row.value,
    promotionId: row.promotion_id,
    updatedAt: row.updated_at,
    priorValue: row.prior_value,
    priorPromotionId: row.prior_promotion_id,
  }
}

function toPipelineRun(row: PipelineRunRow): PipelineRun {
  return {
    id: row.id,
    promotionId: row.promotion_id,
    projectId: row.project_id,
    sourceStageId: row.source_stage_id,
    destStageId: row.dest_stage_id,
    storyIds: JSON.parse(row.story_ids) as string[],
    branch: row.branch,
    mergeResults: JSON.parse(row.merge_results) as MergeResult[],
    deploymentId: row.deployment_id,
    validationResult: row.validation_result,
    envMergeResult: row.env_merge_result,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function toRunLog(row: RunLogRow): PipelineRunLog {
  return {
    runId: row.run_id,
    seq: Number(row.seq),
    step: row.step,
    level: row.level,
    message: row.message,
    at: row.at,
  }
}

function isActivePromotion(state: PromotionState): boolean {
  return !INACTIVE_PROMOTION_STATES.includes(state)
}

/** Binary (code unit) order, as MemoryStorage sorts stage statuses. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** The next per-project sequence number for ids shaped `<prefix><digits>` (max + 1, never reused). */
function nextNumber(ids: Iterable<string>, prefix: string): number {
  let max = 0
  for (const id of ids) {
    const n = Number(id.slice(prefix.length))
    if (Number.isInteger(n)) max = Math.max(max, n)
  }
  return max + 1
}

function sequencedId(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(4, '0')}`
}

/**
 * Wall-clock time for columns MemoryStorage has no counterpart for and never
 * reads back (`pipelines.created_at`, `story_changes.added_at`). Using it
 * instead of the injected clock keeps both implementations reading that clock
 * the same number of times.
 */
function wallClock(): string {
  return new Date().toISOString()
}

function activePromotionError(activeId: string): StorageConstraintError {
  return new StorageConstraintError(
    'promotion_active',
    `Promotion ${activeId} is already running for this project.`,
  )
}

/**
 * Same prefix test as MemoryStorage: ASCII case-insensitive, like the
 * `not like 'feature/%'` CHECK on pipeline_stages.
 */
function hasReservedBranchPrefix(branch: string): boolean {
  const folded = branch.replace(/[A-Z]/g, (c) => c.toLowerCase())
  return RESERVED_BRANCH_PREFIXES.some((prefix) => folded.startsWith(prefix))
}

/** The checks of MemoryStorage `pipelines.save`, in the same order. */
function assertStagesValid(stages: NewStage[]): void {
  const envs = new Set<string>()
  const branches = new Set<string>()
  for (const stage of stages) {
    if (hasReservedBranchPrefix(stage.envBranch)) {
      throw new StorageConstraintError(
        'pipeline_branch_reserved',
        `The branch ${stage.envBranch} uses a prefix reserved for feature and promotion branches.`,
      )
    }
    if (envs.has(stage.environmentId)) {
      throw new StorageConstraintError(
        'pipeline_environment_duplicate',
        'Each environment can appear once per pipeline.',
      )
    }
    if (branches.has(stage.envBranch)) {
      throw new StorageConstraintError(
        'pipeline_branch_duplicate',
        'Each environment branch can appear once per pipeline.',
      )
    }
    envs.add(stage.environmentId)
    branches.add(stage.envBranch)
  }
}

/** Maps a pipeline_stages index or CHECK failure (a backstop) to the matching error. */
function stageConstraintError(error: unknown, envBranch: string): unknown {
  const code = error instanceof Error ? (error as { errcode?: unknown }).errcode : undefined
  const message = error instanceof Error ? error.message : ''
  if (code === SQLITE_CONSTRAINT_CHECK) {
    return new StorageConstraintError(
      'pipeline_branch_reserved',
      `The branch ${envBranch} uses a prefix reserved for feature and promotion branches.`,
    )
  }
  if (code !== SQLITE_CONSTRAINT_UNIQUE) return error
  if (message.includes('environment_id')) {
    return new StorageConstraintError(
      'pipeline_environment_duplicate',
      'Each environment can appear once per pipeline.',
    )
  }
  if (message.includes('env_branch')) {
    return new StorageConstraintError(
      'pipeline_branch_duplicate',
      'Each environment branch can appear once per pipeline.',
    )
  }
  return error
}

// Assignments that reset the stored validation to `none` (Requirement 9.8).
const CLEAR_VALIDATION = `
  validation_status = 'none',
  validation_job_id = NULL,
  validation_test_level = NULL,
  validation_selection_hash = NULL,
  validation_quick_deploy = 0,
  validation_errors = '[]',
  validation_test_failures = '[]',
  validation_finished_at = NULL`

export class SqliteStorage implements Storage {
  private readonly db: DatabaseSync
  private readonly ownsDb: boolean
  private readonly now: () => Date
  private readonly newId: () => string
  private readonly statements = new Map<string, StatementSync>()

  // Agent namespaces (mcp-server spec, migration 4), implemented in ./agent.ts.
  // The store only calls back into this object's statement cache, transaction,
  // and clock, which are ready once the constructor has run.
  private readonly agent = new SqliteAgentStore({
    one: (sql, ...params) => this.one(sql, ...params),
    all: (sql, ...params) => this.all(sql, ...params),
    run: (sql, ...params) => this.run(sql, ...params),
    runNamed: (sql, params) => this.runNamed(sql, params),
    transaction: (fn) => this.transaction(fn),
    timestamp: () => this.timestamp(),
  })
  readonly agentSettings: AgentStorage['agentSettings'] = this.agent.agentSettings
  readonly accessLevels: AgentStorage['accessLevels'] = this.agent.accessLevels
  readonly mcpToken: AgentStorage['mcpToken'] = this.agent.mcpToken
  readonly approvals: AgentStorage['approvals'] = this.agent.approvals
  readonly idempotency: AgentStorage['idempotency'] = this.agent.idempotency
  readonly agentAudit: AgentStorage['agentAudit'] = this.agent.agentAudit
  readonly agentJobs: AgentStorage['agentJobs'] = this.agent.agentJobs
  readonly agentOrigins: AgentStorage['agentOrigins'] = this.agent.agentOrigins
  readonly agentSessions: AgentStorage['agentSessions'] = this.agent.agentSessions
  readonly changeFeed: AgentStorage['changeFeed'] = this.agent.changeFeed
  readonly monitorLease: AgentStorage['monitorLease'] = this.agent.monitorLease
  readonly projectLocks: AgentStorage['projectLocks'] = this.agent.projectLocks
  readonly sampleJobs: AgentStorage['sampleJobs'] = this.agent.sampleJobs

  // Org history tracking namespaces (migration 5), implemented in ./tracking.ts.
  private readonly tracking = new SqliteTrackingStore({
    one: (sql, ...params) => this.one(sql, ...params),
    all: (sql, ...params) => this.all(sql, ...params),
    run: (sql, ...params) => this.run(sql, ...params),
    transaction: (fn) => this.transaction(fn),
    timestamp: () => this.timestamp(),
    newId: () => this.newId(),
  })
  readonly trackingSettings: TrackingStorage['trackingSettings'] = this.tracking.trackingSettings
  readonly trackingSyncPoints: TrackingStorage['trackingSyncPoints'] = this.tracking.trackingSyncPoints
  readonly trackedComponents: TrackingStorage['trackedComponents'] = this.tracking.trackedComponents
  readonly orgSyncs: TrackingStorage['orgSyncs'] = this.tracking.orgSyncs
  readonly trackingHistory: TrackingStorage['trackingHistory'] = this.tracking.trackingHistory

  // Org lifecycle namespaces (migration 6), implemented in ./org-lifecycle.ts.
  private readonly orgLifecycle = new SqliteOrgLifecycleStore({
    one: (sql, ...params) => this.one(sql, ...params),
    all: (sql, ...params) => this.all(sql, ...params),
    run: (sql, ...params) => this.run(sql, ...params),
    transaction: (fn) => this.transaction(fn),
    timestamp: () => this.timestamp(),
    newId: () => this.newId(),
  })
  readonly devHubs: OrgLifecycleStorage['devHubs'] = this.orgLifecycle.devHubs
  readonly managedScratchOrgs: OrgLifecycleStorage['managedScratchOrgs'] = this.orgLifecycle.managedScratchOrgs
  readonly orgOperations: OrgLifecycleStorage['orgOperations'] = this.orgLifecycle.orgOperations

  // Data migration namespaces (migration 7), implemented in ./data-migration.ts.
  private readonly dataMigration = new SqliteDataMigrationStore({
    one: (sql, ...params) => this.one(sql, ...params),
    all: (sql, ...params) => this.all(sql, ...params),
    run: (sql, ...params) => this.run(sql, ...params),
    transaction: (fn) => this.transaction(fn),
    timestamp: () => this.timestamp(),
    newId: () => this.newId(),
  })
  readonly migrationPlans: DataMigrationStorage['migrationPlans'] = this.dataMigration.migrationPlans
  readonly migrationRuns: DataMigrationStorage['migrationRuns'] = this.dataMigration.migrationRuns
  readonly runSteps: DataMigrationStorage['runSteps'] = this.dataMigration.runSteps
  readonly idMap: DataMigrationStorage['idMap'] = this.dataMigration.idMap
  readonly runRecords: DataMigrationStorage['runRecords'] = this.dataMigration.runRecords
  readonly dataComparisons: DataMigrationStorage['dataComparisons'] = this.dataMigration.dataComparisons

  // Org detail namespace (migration 8), implemented in ./org-details.ts.
  private readonly orgDetailStore = new SqliteOrgDetailStore({
    one: (sql, ...params) => this.one(sql, ...params),
    run: (sql, ...params) => this.run(sql, ...params),
  })
  readonly orgDetails: OrgDetailStorage['orgDetails'] = this.orgDetailStore.orgDetails

  constructor(options: SqliteStorageOptions) {
    this.now = options.now ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
    if (options.db) {
      this.db = options.db
      this.ownsDb = false
    } else {
      this.db = openDatabase(options.path)
      this.ownsDb = true
    }
    try {
      migrate(this.db, MIGRATIONS)
    } catch (error) {
      if (this.ownsDb) this.db.close()
      throw error
    }
  }

  /** Closes the connection when this storage opened it. Safe to call twice. */
  close(): void {
    this.statements.clear()
    if (this.ownsDb && this.db.isOpen) this.db.close()
  }

  private timestamp(): string {
    return this.now().toISOString()
  }

  /** Prepares a statement once and reuses it. */
  private sql(text: string): StatementSync {
    let statement = this.statements.get(text)
    if (!statement) {
      statement = this.db.prepare(text)
      this.statements.set(text, statement)
    }
    return statement
  }

  private one<T>(text: string, ...params: SQLInputValue[]): T | null {
    return (this.sql(text).get(...params) as T | undefined) ?? null
  }

  private all<T>(text: string, ...params: SQLInputValue[]): T[] {
    return this.sql(text).all(...params) as T[]
  }

  private run(text: string, ...params: SQLInputValue[]): number {
    return Number(this.sql(text).run(...params).changes)
  }

  private runNamed(text: string, params: Row): number {
    return Number(this.sql(text).run(params).changes)
  }

  /** Runs `fn` in one `BEGIN IMMEDIATE` transaction, rolling back on error. */
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  // --- Environments -------------------------------------------------------

  private environmentRow(id: string): EnvironmentRow | null {
    return this.one<EnvironmentRow>('SELECT * FROM environments WHERE id = ?', id)
  }

  /**
   * Checks label and username uniqueness among active Environments of a mode.
   * Done here rather than through the unique indexes so the case folding and
   * error choice match MemoryStorage exactly; the indexes stay as a backstop.
   */
  private assertEnvironmentUnique(
    mode: OrgSourceMode,
    fields: { label?: string; username?: string },
    exceptId: string | null,
  ): void {
    const active = this.all<EnvironmentRow>(
      'SELECT * FROM environments WHERE mode = ? AND removed_at IS NULL ORDER BY rowid',
      mode,
    )
    for (const env of active) {
      if (env.id === exceptId) continue
      if (fields.label !== undefined && env.label.toLowerCase() === fields.label.toLowerCase()) {
        throw new StorageConstraintError(
          'environment_label_taken',
          `Another environment is already labeled "${env.label}".`,
        )
      }
      if (fields.username !== undefined && env.username === fields.username) {
        throw new StorageConstraintError(
          'environment_username_taken',
          `The org ${env.username} is already saved as "${env.label}".`,
        )
      }
    }
  }

  readonly environments: Storage['environments'] = {
    list: async () =>
      this.all<EnvironmentRow>('SELECT * FROM environments ORDER BY position, rowid').map(
        toEnvironment,
      ),

    get: async (id) => {
      const row = this.environmentRow(id)
      return row ? toEnvironment(row) : null
    },

    create: async (input: NewEnvironment) =>
      this.transaction(() => {
        this.assertEnvironmentUnique(
          input.mode,
          { label: input.label, username: input.username },
          null,
        )
        const next = this.one<{ next: number | null }>(
          'SELECT MAX(position) + 1 AS next FROM environments WHERE mode = ?',
          input.mode,
        )
        const id = this.newId()
        this.runNamed(
          `INSERT INTO environments
             (id, username, alias, label, org_type, instance_url, position, mode, created_at, removed_at)
           VALUES
             (:id, :username, :alias, :label, :orgType, :instanceUrl, :position, :mode, :createdAt, NULL)`,
          {
            id,
            username: input.username,
            alias: input.alias,
            label: input.label,
            orgType: input.orgType,
            instanceUrl: input.instanceUrl,
            position: Math.max(0, Number(next?.next ?? 0)),
            mode: input.mode,
            createdAt: this.timestamp(),
          },
        )
        return toEnvironment(this.environmentRow(id)!)
      }),

    update: async (id, patch) =>
      this.transaction(() => {
        const row = this.environmentRow(id)
        if (!row) throw new StorageNotFoundError('environment', id)
        if (patch.label !== undefined) {
          if (row.removed_at === null) {
            this.assertEnvironmentUnique(row.mode, { label: patch.label }, id)
          }
          this.run('UPDATE environments SET label = ? WHERE id = ?', patch.label, id)
        }
        return toEnvironment(this.environmentRow(id)!)
      }),

    reorder: async (idsInOrder) =>
      this.transaction(() => {
        if (new Set(idsInOrder).size !== idsInOrder.length) {
          throw new StorageConstraintError(
            'reorder_invalid',
            'The new order lists an environment twice.',
          )
        }
        for (const id of idsInOrder) {
          if (!this.environmentRow(id)) throw new StorageNotFoundError('environment', id)
        }
        idsInOrder.forEach((id, position) => {
          this.run('UPDATE environments SET position = ? WHERE id = ?', position, id)
        })
      }),

    remove: async (id) =>
      this.transaction(() => {
        const row = this.environmentRow(id)
        if (!row) throw new StorageNotFoundError('environment', id)
        // Already removed: keep the first removedAt and leave the clock alone.
        if (row.removed_at !== null) return
        this.run('UPDATE environments SET removed_at = ? WHERE id = ?', this.timestamp(), id)
      }),
  }

  // --- Deployments --------------------------------------------------------

  private deploymentRow(id: string): DeploymentRow | null {
    return this.one<DeploymentRow>('SELECT * FROM deployments WHERE id = ?', id)
  }

  /**
   * Runs a compare-and-set UPDATE whose WHERE clause starts with `id = :id`
   * followed by the expected state. Must be called inside a transaction.
   */
  private compareAndSet(sql: string, params: Row & { id: string }): MutationResult {
    if (this.runNamed(sql, params) === 0) {
      return { ok: false, reason: this.deploymentRow(params.id) ? 'wrong_status' : 'not_found' }
    }
    return { ok: true, deployment: toDeployment(this.deploymentRow(params.id)!) }
  }

  readonly deployments: Storage['deployments'] = {
    list: async ({ mode }) =>
      this.all<DeploymentRow>(
        'SELECT * FROM deployments WHERE mode = ? ORDER BY created_at DESC, rowid DESC',
        mode,
      ).map(toDeployment),

    listRunning: async () =>
      this.all<DeploymentRow>(
        `SELECT * FROM deployments
         WHERE status = 'running' OR validation_status = 'running'
         ORDER BY rowid`,
      ).map(toDeployment),

    get: async (id) => {
      const row = this.deploymentRow(id)
      return row ? toDeployment(row) : null
    },

    create: async (input: NewDeploymentRecord) =>
      this.transaction(() => {
        if (input.name.length < 1 || input.name.length > NAME_MAX_LENGTH) {
          throw new StorageConstraintError(
            'deployment_name_length',
            `Name must be 1–${NAME_MAX_LENGTH} characters.`,
          )
        }
        if (input.sourceEnvId === input.targetEnvId) {
          throw new StorageConstraintError(
            'deployment_same_environment',
            'Source and target environments must be different.',
          )
        }
        for (const envId of [input.sourceEnvId, input.targetEnvId]) {
          if (!this.environmentRow(envId)) {
            throw new StorageConstraintError(
              'environment_unknown',
              `No environment has the id ${envId}.`,
            )
          }
        }
        const source: DeploymentSource = input.source ?? { kind: 'org' }
        if (source.kind !== 'org' && !this.projectRow(source.projectId)) {
          throw new StorageConstraintError(
            'project_unknown',
            `No project has the id ${source.projectId}.`,
          )
        }
        const id = this.newId()
        this.runNamed(
          `INSERT INTO deployments (
             id, mode, name, source_env_id, target_env_id, source_username, target_username,
             source_label, target_label, target_org_type, status, changes, selection_hash, created_at,
             source_kind, source_project_id, source_project_label, source_promotion_id
           ) VALUES (
             :id, :mode, :name, :sourceEnvId, :targetEnvId, :sourceUsername, :targetUsername,
             :sourceLabel, :targetLabel, :targetOrgType, 'draft', '[]', :selectionHash, :createdAt,
             :sourceKind, :sourceProjectId, :sourceProjectLabel, :sourcePromotionId
           )`,
          {
            id,
            mode: input.mode,
            name: input.name,
            sourceEnvId: input.sourceEnvId,
            targetEnvId: input.targetEnvId,
            sourceUsername: input.sourceUsername,
            targetUsername: input.targetUsername,
            sourceLabel: input.sourceLabel,
            targetLabel: input.targetLabel,
            targetOrgType: input.targetOrgType,
            selectionHash: input.selectionHash,
            createdAt: this.timestamp(),
            sourceKind: source.kind,
            sourceProjectId: source.kind === 'org' ? null : source.projectId,
            sourceProjectLabel: source.kind === 'org' ? null : source.projectLabel,
            sourcePromotionId: source.kind === 'promotion' ? source.promotionId : null,
          },
        )
        return toDeployment(this.deploymentRow(id)!)
      }),

    saveSelection: async (id, changes: SelectedChange[], selectionHash) =>
      this.transaction(() =>
        this.compareAndSet(
          `UPDATE deployments SET changes = :changes, selection_hash = :selectionHash, ${CLEAR_VALIDATION}
           WHERE id = :id AND status = 'draft'`,
          { id, changes: JSON.stringify(changes), selectionHash },
        ),
      ),

    queue: async (id) =>
      this.transaction(() =>
        this.compareAndSet(
          `UPDATE deployments SET status = 'queued' WHERE id = :id AND status = 'draft'`,
          { id },
        ),
      ),

    markRunning: async (id, startedAt): Promise<MarkRunningResult> =>
      this.transaction(() => {
        try {
          return this.compareAndSet(
            `UPDATE deployments SET status = 'running', started_at = :startedAt, finished_at = NULL
             WHERE id = :id AND status = 'queued'`,
            { id, startedAt },
          )
        } catch (error) {
          if (!isUniqueConflict(error)) throw error
          // deployments_one_running_per_target: another deployment to this target runs.
          const running = this.one<{ id: string }>(
            `SELECT other.id FROM deployments AS other
             JOIN deployments AS self ON self.target_env_id = other.target_env_id
             WHERE self.id = ? AND other.id <> self.id AND other.status = 'running'`,
            id,
          )
          if (!running) throw error
          return { ok: false, reason: 'target_busy', runningId: running.id }
        }
      }),

    recordJob: async (id, kind, jobId) => {
      this.transaction(() => {
        if (kind === 'deploy') {
          this.run(
            `UPDATE deployments SET deploy_job_id = ? WHERE id = ? AND status = 'running'`,
            jobId,
            id,
          )
        } else {
          this.run(
            `UPDATE deployments SET validation_job_id = ?
             WHERE id = ? AND validation_status = 'running'`,
            jobId,
            id,
          )
        }
      })
    },

    recordProgress: async (id, progress: JobProgress) => {
      this.transaction(() => {
        this.run(
          `UPDATE deployments SET progress = ?, last_polled_at = ?
           WHERE id = ? AND (status = 'running' OR validation_status = 'running')`,
          JSON.stringify(progress.steps),
          progress.polledAt,
          id,
        )
      })
    },

    finish: async (id, result: DeployOutcome) => {
      this.transaction(() => {
        this.runNamed(
          `UPDATE deployments SET
             status = :status,
             finished_at = :finishedAt,
             progress = :progress,
             errors = :errors,
             test_failures = :testFailures,
             failure_message = :failureMessage
           WHERE id = :id AND status = 'running'`,
          {
            id,
            status: result.status,
            finishedAt: result.finishedAt,
            progress: JSON.stringify(result.steps),
            errors: JSON.stringify(result.errors),
            testFailures: JSON.stringify(result.testFailures),
            failureMessage: result.failureMessage,
          },
        )
      })
    },

    startValidation: async (id, input: { testLevel: TestLevel; selectionHash: string }) =>
      this.transaction(() =>
        this.compareAndSet(
          `UPDATE deployments SET ${CLEAR_VALIDATION},
             validation_status = 'running',
             validation_test_level = :testLevel,
             validation_selection_hash = :selectionHash
           WHERE id = :id AND status IN ('draft', 'queued') AND validation_status <> 'running'`,
          { id, testLevel: input.testLevel, selectionHash: input.selectionHash },
        ),
      ),

    finishValidation: async (id, result: ValidationOutcome) => {
      this.transaction(() => {
        this.runNamed(
          `UPDATE deployments SET
             validation_status = :status,
             validation_finished_at = :finishedAt,
             validation_quick_deploy = :quickDeploy,
             validation_errors = :errors,
             validation_test_failures = :testFailures
           WHERE id = :id AND validation_status = 'running'`,
          {
            id,
            status: result.status,
            finishedAt: result.finishedAt,
            quickDeploy: result.quickDeployEligible ? 1 : 0,
            errors: JSON.stringify(result.errors),
            testFailures: JSON.stringify(result.testFailures),
          },
        )
      })
    },
  }

  // --- Conversations and messages ------------------------------------------

  private conversationRow(id: string): ChatConversation | null {
    return this.one<ChatConversation>(
      'SELECT id, title, created_at, updated_at FROM conversations WHERE id = ?',
      id,
    )
  }

  readonly conversations: Storage['conversations'] = {
    list: async () =>
      this.all<ChatConversation>(
        `SELECT id, title, created_at, updated_at FROM conversations
         ORDER BY updated_at DESC, rowid DESC`,
      ).map((row) => ({ ...row })),

    get: async (id) => {
      const row = this.conversationRow(id)
      return row ? { ...row } : null
    },

    create: async () =>
      this.transaction(() => {
        const at = this.timestamp()
        const id = this.newId()
        this.run(
          'INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
          id,
          DEFAULT_CONVERSATION_TITLE,
          at,
          at,
        )
        return { ...this.conversationRow(id)! }
      }),

    touch: async (id, title) => {
      this.transaction(() => {
        // Read the clock only when there is a row to change, as MemoryStorage does.
        if (!this.conversationRow(id)) return
        this.run(
          'UPDATE conversations SET title = COALESCE(?, title), updated_at = ? WHERE id = ?',
          title ?? null,
          this.timestamp(),
          id,
        )
      })
    },

    // Messages go with the conversation through `on delete cascade`.
    remove: async (id) =>
      this.transaction(() => this.run('DELETE FROM conversations WHERE id = ?', id) > 0),
  }

  readonly messages: Storage['messages'] = {
    list: async (conversationId, limit) => {
      if (limit !== undefined && Number.isInteger(limit) && limit >= 0) {
        // The most recent `limit` messages, still oldest first.
        return this.all<MessageRow>(
          `SELECT * FROM (
             SELECT *, rowid AS seq FROM messages WHERE conversation_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, seq`,
          conversationId,
          limit,
        ).map(toMessage)
      }
      const rows = this.all<MessageRow>(
        'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid',
        conversationId,
      )
      // Any other limit is applied exactly as MemoryStorage applies it.
      const kept = limit === undefined ? rows : rows.slice(Math.max(0, rows.length - limit))
      return kept.map(toMessage)
    },

    insert: async (input: NewChatMessage) =>
      this.transaction(() => {
        if (!this.conversationRow(input.conversationId)) {
          throw new StorageConstraintError(
            'conversation_unknown',
            `No conversation has the id ${input.conversationId}.`,
          )
        }
        // Check for a duplicate first so a duplicate uses no id or timestamp,
        // as in MemoryStorage. The unique constraint stays as a backstop.
        const existing = this.one<{ id: string }>(
          'SELECT id FROM messages WHERE conversation_id = ? AND client_message_id = ?',
          input.conversationId,
          input.clientMessageId,
        )
        if (existing) return 'duplicate'
        const inserted = this.runNamed(
          `INSERT INTO messages (id, conversation_id, client_message_id, role, content, parts, created_at)
           VALUES (:id, :conversationId, :clientMessageId, :role, :content, :parts, :createdAt)
           ON CONFLICT (conversation_id, client_message_id) DO NOTHING`,
          {
            id: this.newId(),
            conversationId: input.conversationId,
            clientMessageId: input.clientMessageId,
            role: input.role,
            content: input.content,
            parts: JSON.stringify(input.parts),
            createdAt: this.timestamp(),
          },
        )
        return inserted > 0 ? 'inserted' : 'duplicate'
      }),
  }

  // --- Local projects -----------------------------------------------------

  private projectRow(id: string): ProjectRow | null {
    return this.one<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)
  }

  /**
   * Checks label (ignoring case) and root uniqueness per mode, in the same order
   * as MemoryStorage. The `projects_label_active` and `projects_root_active`
   * indexes stay as a backstop and are mapped to the same errors.
   */
  private assertProjectUnique(input: NewLocalProject): void {
    const rows = this.all<ProjectRow>('SELECT * FROM projects WHERE mode = ? ORDER BY rowid', input.mode)
    for (const project of rows) {
      if (project.label.toLowerCase() === input.label.toLowerCase()) {
        throw new StorageConstraintError(
          'project_label_taken',
          `Another project is already labeled "${project.label}".`,
        )
      }
      if (project.root === input.root) {
        throw new StorageConstraintError(
          'project_root_taken',
          `The folder ${project.root} is already registered as "${project.label}".`,
        )
      }
    }
  }

  readonly projects: Storage['projects'] = {
    list: async ({ mode }) =>
      this.all<ProjectRow>(
        'SELECT * FROM projects WHERE mode = ? ORDER BY created_at, rowid',
        mode,
      ).map(toProject),

    get: async (id) => {
      const row = this.projectRow(id)
      return row ? toProject(row) : null
    },

    create: async (input: NewLocalProject) =>
      this.transaction(() => {
        this.assertProjectUnique(input)
        const id = this.newId()
        try {
          this.runNamed(
            `INSERT INTO projects (id, mode, label, root, default_package_dir, version_control, created_at)
             VALUES (:id, :mode, :label, :root, :defaultPackageDir, 0, :createdAt)`,
            {
              id,
              mode: input.mode,
              label: input.label,
              root: input.root,
              defaultPackageDir: input.defaultPackageDir,
              createdAt: this.timestamp(),
            },
          )
        } catch (error) {
          if (!isUniqueConflict(error)) throw error
          // SQLite's lower() folds ASCII only, so the indexes rarely disagree
          // with the check above; map any conflict they raise all the same.
          const message = error instanceof Error ? error.message : ''
          throw message.includes('projects.root') || message.includes('projects_root_active')
            ? new StorageConstraintError(
                'project_root_taken',
                `The folder ${input.root} is already registered.`,
              )
            : new StorageConstraintError(
                'project_label_taken',
                `Another project is already labeled "${input.label}".`,
              )
        }
        return toProject(this.projectRow(id)!)
      }),

    setVersionControl: async (id, on) =>
      this.transaction(() => {
        if (this.run('UPDATE projects SET version_control = ? WHERE id = ?', on ? 1 : 0, id) === 0) {
          throw new StorageNotFoundError('project', id)
        }
      }),

    // The snapshot goes with the project (`on delete cascade`, repeated here in
    // case the connection runs without foreign keys). Deployments keep their
    // stored label; `source_project_id` becomes null (`on delete set null`).
    remove: async (id) =>
      this.transaction(() => {
        this.run('DELETE FROM retrieve_snapshots WHERE project_id = ?', id)
        this.run('DELETE FROM project_git WHERE project_id = ?', id)
        this.removePipelineData(id)
        if (this.run('DELETE FROM projects WHERE id = ?', id) === 0) {
          throw new StorageNotFoundError('project', id)
        }
      }),
  }

  readonly retrieveSnapshots: Storage['retrieveSnapshots'] = {
    get: async (projectId) => {
      const row = this.one<SnapshotRow>(
        'SELECT * FROM retrieve_snapshots WHERE project_id = ?',
        projectId,
      )
      return row ? toSnapshot(row) : null
    },

    save: async (snapshot: RetrieveSnapshot) => {
      this.transaction(() => {
        if (!this.projectRow(snapshot.projectId)) {
          throw new StorageConstraintError(
            'project_unknown',
            `No project has the id ${snapshot.projectId}.`,
          )
        }
        this.runNamed(
          `INSERT INTO retrieve_snapshots
             (project_id, source_env_id, source_label, component_ids, files, finished_at)
           VALUES (:projectId, :sourceEnvId, :sourceLabel, :componentIds, :files, :finishedAt)
           ON CONFLICT (project_id) DO UPDATE SET
             source_env_id = excluded.source_env_id,
             source_label = excluded.source_label,
             component_ids = excluded.component_ids,
             files = excluded.files,
             finished_at = excluded.finished_at`,
          {
            projectId: snapshot.projectId,
            sourceEnvId: snapshot.sourceEnvId,
            sourceLabel: snapshot.sourceLabel,
            componentIds: JSON.stringify(snapshot.componentIds),
            files: JSON.stringify(snapshot.files),
            finishedAt: snapshot.finishedAt,
          },
        )
      })
    },
  }

  // Kept when Version_Control is turned off; removed with the project (R7.5).
  readonly projectGit: Storage['projectGit'] = {
    get: async (projectId) => {
      const row = this.one<ProjectGitRow>('SELECT * FROM project_git WHERE project_id = ?', projectId)
      return row ? toProjectGit(row) : null
    },

    save: async (settings: ProjectGitSettings) => {
      this.transaction(() => {
        if (!this.projectRow(settings.projectId)) {
          throw new StorageConstraintError(
            'project_unknown',
            `No project has the id ${settings.projectId}.`,
          )
        }
        this.runNamed(
          `INSERT INTO project_git
             (project_id, remote_name, remote_url, main_branch, identity_set, updated_at)
           VALUES (:projectId, :remoteName, :remoteUrl, :mainBranch, :identitySet, :updatedAt)
           ON CONFLICT (project_id) DO UPDATE SET
             remote_name = excluded.remote_name,
             remote_url = excluded.remote_url,
             main_branch = excluded.main_branch,
             identity_set = excluded.identity_set,
             updated_at = excluded.updated_at`,
          {
            projectId: settings.projectId,
            remoteName: settings.remoteName,
            // Redacted here as well as by the caller, so no credential is written (R8.7).
            remoteUrl: settings.remoteUrl === null ? null : redactRemoteUrl(settings.remoteUrl),
            mainBranch: settings.mainBranch,
            identitySet: settings.identitySet ? 1 : 0,
            updatedAt: settings.updatedAt,
          },
        )
      })
    },

    remove: async (projectId) => {
      this.transaction(() => {
        this.run('DELETE FROM project_git WHERE project_id = ?', projectId)
      })
    },
  }

  // --- Pipelines (Part 2b) ------------------------------------------------

  private assertProjectKnown(projectId: string): void {
    if (!this.projectRow(projectId)) {
      throw new StorageConstraintError('project_unknown', `No project has the id ${projectId}.`)
    }
  }

  /** Checked here so the error matches MemoryStorage; the foreign key stays as a backstop. */
  private assertDeploymentKnown(deploymentId: string | null): void {
    if (deploymentId === null) return
    if (typeof deploymentId !== 'string' || !this.deploymentRow(deploymentId)) {
      throw new StorageConstraintError(
        'deployment_unknown',
        `No deployment has the id ${deploymentId}.`,
      )
    }
  }

  /** The first active promotion of a project other than `exceptId`, in insertion order. */
  private otherActivePromotion(projectId: string, exceptId: string | null): string | null {
    const row = this.one<{ id: string }>(
      `SELECT id FROM promotions
       WHERE project_id = ? AND id <> ? AND state NOT IN (${INACTIVE_STATES_SQL})
       ORDER BY rowid LIMIT 1`,
      projectId,
      exceptId ?? '',
    )
    return row?.id ?? null
  }

  private assertNoOtherActivePromotion(projectId: string, exceptId: string | null): void {
    const id = this.otherActivePromotion(projectId, exceptId)
    if (id !== null) throw activePromotionError(id)
  }

  /**
   * Runs a promotion write, mapping a `promotions_one_active_per_project`
   * conflict to the same error the pre-check raises.
   */
  private writePromotion(projectId: string, exceptId: string | null, write: () => void): void {
    try {
      write()
    } catch (error) {
      if (!isUniqueConflict(error)) throw error
      const id = this.otherActivePromotion(projectId, exceptId)
      throw id === null ? error : activePromotionError(id)
    }
  }

  private storyRow(projectId: string, id: string): UserStoryRow | null {
    return this.one<UserStoryRow>(
      'SELECT * FROM user_stories WHERE project_id = ? AND id = ?',
      projectId,
      id,
    )
  }

  private pipelineFor(row: PipelineRow): Pipeline {
    const stages = this.all<StageRow>(
      'SELECT * FROM pipeline_stages WHERE pipeline_id = ? ORDER BY position, rowid',
      row.id,
    )
    return toPipeline(row, stages)
  }

  private pipelineRowById(pipelineId: string): PipelineRow {
    const row = this.one<PipelineRow>('SELECT * FROM pipelines WHERE id = ?', pipelineId)
    if (!row) throw new StorageNotFoundError('pipeline', pipelineId)
    return row
  }

  private promotionRow(projectId: string, id: string): PromotionRow | null {
    return this.one<PromotionRow>(
      'SELECT * FROM promotions WHERE project_id = ? AND id = ?',
      projectId,
      id,
    )
  }

  /** Replaces a promotion's promotion_stories rows with its story ids, in order. */
  private writePromotionStories(projectId: string, promotionId: string, storyIds: string[]): void {
    this.run(
      'DELETE FROM promotion_stories WHERE project_id = ? AND promotion_id = ?',
      projectId,
      promotionId,
    )
    storyIds.forEach((storyId, position) => {
      this.run(
        `INSERT OR IGNORE INTO promotion_stories (project_id, promotion_id, story_id, position)
         VALUES (?, ?, ?, ?)`,
        projectId,
        promotionId,
        storyId,
        position,
      )
    })
  }

  private runRow(id: string): PipelineRunRow | null {
    return this.one<PipelineRunRow>('SELECT * FROM pipeline_runs WHERE id = ?', id)
  }

  /**
   * Deletes every pipeline row of a project, children first. Migration 3's
   * `on delete cascade` foreign keys do the same; this covers a connection
   * running without foreign keys. Must be called inside a transaction.
   */
  private removePipelineData(projectId: string): void {
    this.run('DELETE FROM story_changes WHERE project_id = ?', projectId)
    this.run('DELETE FROM user_stories WHERE project_id = ?', projectId)
    this.run(
      'DELETE FROM pipeline_stages WHERE pipeline_id IN (SELECT id FROM pipelines WHERE project_id = ?)',
      projectId,
    )
    this.run('DELETE FROM pipelines WHERE project_id = ?', projectId)
    this.run('DELETE FROM promotion_stories WHERE project_id = ?', projectId)
    this.run('DELETE FROM promotions WHERE project_id = ?', projectId)
    this.run(
      'DELETE FROM pipeline_run_logs WHERE run_id IN (SELECT id FROM pipeline_runs WHERE project_id = ?)',
      projectId,
    )
    this.run('DELETE FROM pipeline_runs WHERE project_id = ?', projectId)
    this.run('DELETE FROM story_stage_status WHERE project_id = ?', projectId)
  }

  readonly userStories: Storage['userStories'] = {
    list: async (projectId) =>
      this.all<UserStoryRow>(
        'SELECT * FROM user_stories WHERE project_id = ? ORDER BY rowid',
        projectId,
      ).map(toUserStory),

    get: async (projectId, id) => {
      const row = this.storyRow(projectId, id)
      return row ? toUserStory(row) : null
    },

    // The id is allocated inside the insert's transaction (R19.1).
    create: async (input: NewUserStory) =>
      this.transaction(() => {
        this.assertProjectKnown(input.projectId)
        if (input.title.length < 1 || input.title.length > STORY_TITLE_MAX) {
          throw new StorageConstraintError(
            'story_title_length',
            `Title must be 1–${STORY_TITLE_MAX} characters.`,
          )
        }
        const existing = this.all<{ id: string }>(
          'SELECT id FROM user_stories WHERE project_id = ?',
          input.projectId,
        ).map((row) => row.id)
        const id = sequencedId(STORY_ID_PREFIX, nextNumber(existing, STORY_ID_PREFIX))
        this.run(
          `INSERT INTO user_stories (id, project_id, title, start_stage_id, change_list, created_at)
           VALUES (?, ?, ?, ?, '[]', ?)`,
          id,
          input.projectId,
          input.title,
          input.startStageId,
          this.timestamp(),
        )
        return toUserStory(this.storyRow(input.projectId, id)!)
      }),

    addChanges: async (projectId, id, componentIds) =>
      this.transaction(() => {
        const row = this.storyRow(projectId, id)
        if (!row) throw new StorageNotFoundError('user_story', id)
        const changeList = JSON.parse(row.change_list) as string[]
        const seen = new Set(changeList)
        const added: string[] = []
        for (const componentId of componentIds) {
          if (seen.has(componentId)) continue
          seen.add(componentId)
          changeList.push(componentId)
          added.push(componentId)
        }
        this.run(
          'UPDATE user_stories SET change_list = ? WHERE project_id = ? AND id = ?',
          JSON.stringify(changeList),
          projectId,
          id,
        )
        // MemoryStorage reads no clock here, so added_at records wall-clock time
        // and the injected clock stays in step between the two implementations.
        const addedAt = wallClock()
        for (const componentId of added) {
          this.run(
            `INSERT OR IGNORE INTO story_changes (project_id, story_id, component_id, added_at)
             VALUES (?, ?, ?, ?)`,
            projectId,
            id,
            componentId,
            addedAt,
          )
        }
        return toUserStory(this.storyRow(projectId, id)!)
      }),
  }

  readonly pipelines: Storage['pipelines'] = {
    get: async (projectId) => {
      const row = this.one<PipelineRow>('SELECT * FROM pipelines WHERE project_id = ?', projectId)
      return row ? this.pipelineFor(row) : null
    },

    save: async (input: { projectId: string; mainBranch: string; stages: NewStage[] }) =>
      this.transaction(() => {
        this.assertProjectKnown(input.projectId)
        assertStagesValid(input.stages)
        const existingRow = this.one<PipelineRow>(
          'SELECT * FROM pipelines WHERE project_id = ?',
          input.projectId,
        )
        const existing = existingRow ? this.pipelineFor(existingRow) : null
        // Same id order as MemoryStorage: the pipeline, then each new stage.
        const pipelineId = existing?.id ?? this.newId()
        const ids = input.stages.map(
          (stage) => existing?.stages.find((s) => s.environmentId === stage.environmentId)?.id ?? this.newId(),
        )
        const graph = resolveStageGraph(input.stages, ids)
        const stages = input.stages.map((stage, position) => ({
          id: ids[position],
          position,
          environmentId: stage.environmentId,
          envBranch: stage.envBranch,
          autoValidate: stage.autoValidate ?? false,
          ...graph[position],
        }))
        // A stage may promote into one inserted after it; check the
        // destination_stage_id references when the transaction commits.
        this.db.exec('PRAGMA defer_foreign_keys = ON')
        if (existing) {
          this.run('UPDATE pipelines SET main_branch = ? WHERE id = ?', input.mainBranch, pipelineId)
          this.run('DELETE FROM pipeline_stages WHERE pipeline_id = ?', pipelineId)
        } else {
          // MemoryStorage reads no clock here; created_at is wall-clock time and never read back.
          this.run(
            `INSERT INTO pipelines (id, project_id, main_branch, auto_validate, created_at)
             VALUES (?, ?, ?, 0, ?)`,
            pipelineId,
            input.projectId,
            input.mainBranch,
            wallClock(),
          )
        }
        for (const stage of stages) {
          try {
            this.run(
              `INSERT INTO pipeline_stages
                 (id, pipeline_id, position, environment_id, env_branch, auto_validate, stage_type, destination_stage_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              stage.id,
              pipelineId,
              stage.position,
              stage.environmentId,
              stage.envBranch,
              stage.autoValidate ? 1 : 0,
              stage.stageType,
              stage.destinationStageId,
            )
          } catch (error) {
            throw stageConstraintError(error, stage.envBranch)
          }
        }
        return this.pipelineFor(this.pipelineRowById(pipelineId))
      }),

    setAutoValidate: async (pipelineId, on, stageId) => {
      this.transaction(() => {
        this.pipelineRowById(pipelineId)
        if (stageId === undefined) {
          this.run('UPDATE pipelines SET auto_validate = ? WHERE id = ?', on ? 1 : 0, pipelineId)
          return
        }
        const changed = this.run(
          'UPDATE pipeline_stages SET auto_validate = ? WHERE id = ? AND pipeline_id = ?',
          on ? 1 : 0,
          stageId,
          pipelineId,
        )
        if (changed === 0) throw new StorageNotFoundError('pipeline_stage', stageId)
      })
    },

    reorder: async (pipelineId, orderedStageIds) =>
      this.transaction(() => {
        const pipeline = this.pipelineFor(this.pipelineRowById(pipelineId))
        const current = new Set(pipeline.stages.map((s) => s.id))
        if (
          orderedStageIds.length !== current.size ||
          new Set(orderedStageIds).size !== orderedStageIds.length ||
          orderedStageIds.some((id) => !current.has(id))
        ) {
          throw new StorageConstraintError(
            'reorder_invalid',
            "The new order must list each of the pipeline's stages exactly once.",
          )
        }
        // Move every stage to a negative position first so the
        // pipeline_stages_position unique index never sees two equal positions.
        const graph = reorderedStageGraph(pipeline.stages, orderedStageIds)
        this.run('UPDATE pipeline_stages SET position = -1 - position WHERE pipeline_id = ?', pipelineId)
        orderedStageIds.forEach((id, position) => {
          const { stageType, destinationStageId } = graph.get(id)!
          this.run(
            'UPDATE pipeline_stages SET position = ?, stage_type = ?, destination_stage_id = ? WHERE id = ?',
            position,
            stageType,
            destinationStageId,
            id,
          )
        })
        return this.pipelineFor(this.pipelineRowById(pipelineId))
      }),
  }

  readonly promotions: Storage['promotions'] = {
    list: async (projectId) =>
      this.all<PromotionRow>(
        'SELECT * FROM promotions WHERE project_id = ? ORDER BY rowid',
        projectId,
      ).map(toPromotion),

    get: async (projectId, id) => {
      const row = this.promotionRow(projectId, id)
      return row ? toPromotion(row) : null
    },

    // The id is allocated inside the insert's transaction (R14.1); the
    // active-promotion index conflict maps to `promotion_active` (R14.11).
    create: async (input: NewPromotion) =>
      this.transaction(() => {
        this.assertProjectKnown(input.projectId)
        this.assertNoOtherActivePromotion(input.projectId, null)
        const existing = this.all<{ id: string }>(
          'SELECT id FROM promotions WHERE project_id = ?',
          input.projectId,
        ).map((row) => row.id)
        const id = sequencedId(PROMOTION_ID_PREFIX, nextNumber(existing, PROMOTION_ID_PREFIX))
        this.writePromotion(input.projectId, null, () => {
          this.runNamed(
            `INSERT INTO promotions (
               id, project_id, source_stage_id, dest_stage_id, story_ids, branch, state,
               is_back_promotion, deployment_id, created_at
             ) VALUES (
               :id, :projectId, :sourceStageId, :destStageId, :storyIds, :branch, 'created',
               :isBackPromotion, NULL, :createdAt
             )`,
            {
              id,
              projectId: input.projectId,
              sourceStageId: input.sourceStageId,
              destStageId: input.destStageId,
              storyIds: JSON.stringify(input.storyIds),
              branch: `promotion/${id}-${input.destEnvBranch}`,
              isBackPromotion: input.isBackPromotion ? 1 : 0,
              createdAt: this.timestamp(),
            },
          )
        })
        this.writePromotionStories(input.projectId, id, input.storyIds)
        return toPromotion(this.promotionRow(input.projectId, id)!)
      }),

    setState: async (projectId, id, state: PromotionState, patch: Partial<Promotion> = {}) =>
      this.transaction(() => {
        const row = this.promotionRow(projectId, id)
        if (!row) throw new StorageNotFoundError('promotion', id)
        if (isActivePromotion(state)) this.assertNoOtherActivePromotion(projectId, id)
        const current = toPromotion(row)
        const next: Promotion = {
          ...current,
          ...structuredClone(patch),
          id: current.id,
          projectId: current.projectId,
          createdAt: current.createdAt,
          state,
        }
        this.assertDeploymentKnown(next.deploymentId)
        this.writePromotion(projectId, id, () => {
          this.runNamed(
            `UPDATE promotions SET
               source_stage_id = :sourceStageId,
               dest_stage_id = :destStageId,
               story_ids = :storyIds,
               branch = :branch,
               state = :state,
               is_back_promotion = :isBackPromotion,
               deployment_id = :deploymentId
             WHERE project_id = :projectId AND id = :id`,
            {
              projectId,
              id,
              sourceStageId: next.sourceStageId,
              destStageId: next.destStageId,
              storyIds: JSON.stringify(next.storyIds),
              branch: next.branch,
              state: next.state,
              isBackPromotion: next.isBackPromotion ? 1 : 0,
              deploymentId: next.deploymentId,
            },
          )
        })
        if (patch.storyIds !== undefined) this.writePromotionStories(projectId, id, next.storyIds)
        return toPromotion(this.promotionRow(projectId, id)!)
      }),

    listActive: async () =>
      this.all<PromotionRow>(
        `SELECT * FROM promotions WHERE state NOT IN (${INACTIVE_STATES_SQL}) ORDER BY rowid`,
      ).map(toPromotion),
  }

  readonly storyStageStatuses: Storage['storyStageStatuses'] = {
    // Sorted in JavaScript with the same comparator as MemoryStorage.
    forProject: async (projectId) =>
      this.all<StageStatusRow>('SELECT * FROM story_stage_status WHERE project_id = ?', projectId)
        .map(toStageStatus)
        .sort((a, b) => compareCodeUnits(a.storyId, b.storyId) || compareCodeUnits(a.stageId, b.stageId)),

    set: async (projectId, status: StoryStageStatus) => {
      this.transaction(() => {
        this.assertProjectKnown(projectId)
        this.run(
          `INSERT INTO story_stage_status
             (project_id, story_id, stage_id, value, promotion_id, updated_at, prior_value, prior_promotion_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (project_id, story_id, stage_id) DO UPDATE SET
             value = excluded.value,
             promotion_id = excluded.promotion_id,
             updated_at = excluded.updated_at,
             prior_value = excluded.prior_value,
             prior_promotion_id = excluded.prior_promotion_id`,
          projectId,
          status.storyId,
          status.stageId,
          status.value ?? 'not_present',
          status.promotionId ?? null,
          status.updatedAt ?? null,
          status.priorValue ?? null,
          status.priorPromotionId ?? null,
        )
      })
    },
  }

  readonly pipelineRuns: Storage['pipelineRuns'] = {
    create: async (input: NewPipelineRun) =>
      this.transaction(() => {
        this.assertProjectKnown(input.projectId)
        // Same order as MemoryStorage: the id, then the clock.
        const id = this.newId()
        const startedAt = this.timestamp()
        this.runNamed(
          `INSERT INTO pipeline_runs (
             id, promotion_id, project_id, source_stage_id, dest_stage_id, story_ids, branch,
             merge_results, deployment_id, validation_result, env_merge_result, status,
             started_at, finished_at
           ) VALUES (
             :id, :promotionId, :projectId, :sourceStageId, :destStageId, :storyIds, :branch,
             '[]', NULL, NULL, NULL, 'running', :startedAt, NULL
           )`,
          {
            id,
            promotionId: input.promotionId,
            projectId: input.projectId,
            sourceStageId: input.sourceStageId,
            destStageId: input.destStageId,
            storyIds: JSON.stringify(input.storyIds),
            branch: input.branch,
            startedAt,
          },
        )
        return toPipelineRun(this.runRow(id)!)
      }),

    get: async (id) => {
      const row = this.runRow(id)
      return row ? toPipelineRun(row) : null
    },

    // Latest first, with the same comparator as MemoryStorage; insertion
    // order (rowid) breaks ties.
    listForPromotion: async (projectId, promotionId) =>
      this.all<PipelineRunRow & { seq: number }>(
        'SELECT *, rowid AS seq FROM pipeline_runs WHERE project_id = ? AND promotion_id = ?',
        projectId,
        promotionId,
      )
        .sort((a, b) => b.started_at.localeCompare(a.started_at) || Number(b.seq) - Number(a.seq))
        .map(toPipelineRun),

    update: async (id, patch) =>
      this.transaction(() => {
        const row = this.runRow(id)
        if (!row) throw new StorageNotFoundError('pipeline_run', id)
        const current = toPipelineRun(row)
        const next: PipelineRun = {
          ...current,
          ...structuredClone(patch),
          id: current.id,
          promotionId: current.promotionId,
          projectId: current.projectId,
        }
        this.assertDeploymentKnown(next.deploymentId)
        this.runNamed(
          `UPDATE pipeline_runs SET
             source_stage_id = :sourceStageId,
             dest_stage_id = :destStageId,
             story_ids = :storyIds,
             branch = :branch,
             merge_results = :mergeResults,
             deployment_id = :deploymentId,
             validation_result = :validationResult,
             env_merge_result = :envMergeResult,
             status = :status,
             started_at = :startedAt,
             finished_at = :finishedAt
           WHERE id = :id`,
          {
            id,
            sourceStageId: next.sourceStageId,
            destStageId: next.destStageId,
            storyIds: JSON.stringify(next.storyIds),
            branch: next.branch,
            mergeResults: JSON.stringify(next.mergeResults),
            deploymentId: next.deploymentId,
            validationResult: next.validationResult,
            envMergeResult: next.envMergeResult,
            status: next.status,
            startedAt: next.startedAt,
            finishedAt: next.finishedAt,
          },
        )
        return toPipelineRun(this.runRow(id)!)
      }),

    appendLog: async (runId, line) => {
      this.transaction(() => {
        if (!this.runRow(runId)) {
          throw new StorageConstraintError(
            'pipeline_run_unknown',
            `No pipeline run has the id ${runId}.`,
          )
        }
        const last = this.one<{ seq: number | null }>(
          'SELECT MAX(seq) AS seq FROM pipeline_run_logs WHERE run_id = ?',
          runId,
        )
        const seq = Number(last?.seq ?? 0) + 1
        this.run(
          `INSERT INTO pipeline_run_logs (run_id, seq, step, level, message, at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          runId,
          seq,
          line.step,
          line.level,
          // Redact first so a secret that straddles the cap is still removed.
          capLogMessage(redactGitText(line.message)),
          line.at,
        )
        // Kept lines always have consecutive seqs, so this keeps the newest LOG_LINES_MAX.
        this.run(
          'DELETE FROM pipeline_run_logs WHERE run_id = ? AND seq <= ?',
          runId,
          seq - LOG_LINES_MAX,
        )
      })
    },

    logs: async (runId) =>
      this.all<RunLogRow>(
        'SELECT * FROM pipeline_run_logs WHERE run_id = ? ORDER BY seq',
        runId,
      ).map(toRunLog),
  }

  // --- Settings -----------------------------------------------------------

  readonly settings: Storage['settings'] = {
    get: async <K extends keyof Settings>(key: K): Promise<Settings[K]> => {
      const row = this.one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)
      return row ? (JSON.parse(row.value) as Settings[K]) : structuredClone(DEFAULT_SETTINGS[key])
    },

    set: async <K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> => {
      this.transaction(() => {
        this.run(
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          key,
          JSON.stringify(value),
        )
      })
    },
  }
}
