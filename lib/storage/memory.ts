// MemoryStorage: a plain-object Storage_Interface used by tests and as the
// reference model for the storage equivalence property (Requirement 3.6).
//
// It enforces the same rules as the SQLite schema and statements:
// - Active Environment labels are unique per mode, ignoring case, and active
//   usernames are unique per mode. Removed Environments don't count.
// - A deployment's source and target are known Environments and differ, and
//   its name is 1 to 80 characters.
// - At most one deployment per target Environment is `running` (Req 2.7).
// - Status changes are compare-and-set:
//     saveSelection     draft -> draft, clears the validation (Req 9.8)
//     queue             draft -> queued
//     markRunning       queued -> running, unless another deployment to the
//                       same target is running (`target_busy`)
//     startValidation   draft or queued, with no validation already running
//     finish            running -> succeeded | failed | canceled
//     recordJob         deploy: while running; validation: while the validation runs
//     recordProgress    while running or while the validation runs
//     finishValidation  while the validation runs
//   The void mutations do nothing when the expected state does not hold.
// - Project labels are unique per mode, ignoring case, and Project_Roots are
//   unique per mode. Removing a project removes its Retrieve_Snapshot; deployments
//   that came from it keep their stored project label, and their projectId
//   becomes '' as in SQLite's `on delete set null` (R1.8, R12.5).
// - A Retrieve_Snapshot save replaces the project's previous baseline (R3.4).
// - Git settings are one row per known project, upserted with the Remote URL
//   redacted (R8.7), removed with the project, and left alone by
//   setVersionControl (R7.5).
// - Pipeline tables (Part 2b, migration 3):
//     User_Story ids `US-0001` and Promotion ids `P0001` are allocated per
//     project inside the insert (max + 1, never reused) (R14.1, R19.1).
//     Story titles are 1 to 80 characters. `addChanges` unions into the change
//     list, which never shrinks (R19.8).
//     One pipeline per project; within it each Environment and each
//     Environment_Branch appears once, and no Environment_Branch starts with
//     `feature/` or `promotion/`, ignoring ASCII case as SQLite's `like` does
//     (R13.3, R13.4). `save` keeps the pipeline id
//     and keeps a stage's id when its Environment was already a stage, so
//     stories' start stages and stage statuses survive a re-save.
//     At most one promotion per project is outside the inactive states, on
//     create and on setState (R14.11, `promotions_one_active_per_project`).
//     Stage statuses are upserted per (project, story, stage); a missing row
//     reads as `not_present` (R23.1).
//     Run logs are stored as `redactGitText(message)` capped at
//     LOG_MESSAGE_MAX characters by `capLogMessage` (never splitting a
//     surrogate pair), and a run keeps at most LOG_LINES_MAX lines,
//     dropping the oldest (R15, R8.7). Promotions and runs are never removed
//     on reaching a final status (R15.6).
//     Removing a project removes all of its pipeline rows, as the migration 3
//     `on delete cascade` foreign keys do.
// - A deployment's project or promotion source names a known project.
// - A client message id is stored at most once per conversation.
// - Removing a conversation removes its messages.
// - Agent tables (migration 4) live in MemoryAgentStore (`memory-agent.ts`).
//   Every write that a migration 4 change_feed trigger would see feeds the
//   change feed once per row written: deployments ('deployment'), promotions
//   ('promotion', `projectId:id`), pipeline runs ('pipeline_run'), and
//   pipelines, pipeline stages, and story stage statuses ('project').
// - Org lifecycle tables (migration 6) live in MemoryOrgLifecycleStore
//   (`memory-org-lifecycle.ts`); Org_Operation writes feed 'org_operation'.
// - Data migration tables (migration 7) live in MemoryDataMigrationStore
//   (`memory-data-migration.ts`); run and step writes feed 'migration_run',
//   comparison writes 'data_comparison'.
// - The org detail table (migration 8) lives in MemoryOrgDetailStore
//   (`memory-org-details.ts`); it feeds no change feed.
//
// Every value going in or out is copied, so callers cannot change stored state.

import { randomUUID } from 'node:crypto'
import type { ChatConversation, ChatMessageRecord } from '../chat-types'
import { MemoryAgentStore, promotionFeedId } from './memory-agent'
import { MemoryTrackingStore } from './memory-tracking'
import { MemoryOrgLifecycleStore } from './memory-org-lifecycle'
import { MemoryDataMigrationStore } from './memory-data-migration'
import { MemoryOrgDetailStore } from './memory-org-details'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { reorderedStageGraph, resolveStageGraph } from './stage-graph'
import {
  INACTIVE_PROMOTION_STATES,
  LOG_LINES_MAX,
  capLogMessage,
  type PipelineStage,
  type StoryStageStatus,
} from '../pipeline/types'
import {
  DEFAULT_SETTINGS,
  type DeployOutcome,
  type Deployment,
  type DeploymentValidation,
  type Environment,
  type JobProgress,
  type LocalProject,
  type MarkRunningResult,
  type MutationResult,
  type NewChatMessage,
  type NewDeploymentRecord,
  type NewEnvironment,
  type NewLocalProject,
  type NewPipelineRun,
  type NewPromotion,
  type NewStage,
  type NewUserStory,
  type OrgSourceMode,
  type Pipeline,
  type PipelineRun,
  type PipelineRunLog,
  type Promotion,
  type PromotionState,
  type UserStory,
  type ProjectGitSettings,
  type RetrieveSnapshot,
  type SelectedChange,
  type Settings,
  type Storage,
  type TestLevel,
  type ValidationOutcome,
} from './types'
import { redactGitText, redactRemoteUrl } from '../git/redact'

export type MemoryStorageOptions = {
  /** Clock used for generated timestamps. Defaults to the system clock. */
  now?: () => Date
  /** Id generator. Defaults to `crypto.randomUUID`. */
  newId?: () => string
}

const NAME_MAX_LENGTH = 80
const DEFAULT_CONVERSATION_TITLE = 'New conversation'

function copy<T>(value: T): T {
  return structuredClone(value)
}

function emptyValidation(): DeploymentValidation {
  return {
    status: 'none',
    jobId: null,
    testLevel: null,
    selectionHash: null,
    quickDeployEligible: false,
    errors: [],
    testFailures: [],
    finishedAt: null,
  }
}

const STORY_TITLE_MAX = 80
const STORY_ID_PREFIX = 'US-'
const PROMOTION_ID_PREFIX = 'P'
const RESERVED_BRANCH_PREFIXES = ['feature/', 'promotion/']

/** Composite key for per-project rows; NUL cannot appear in an id. */
function rowKey(...parts: string[]): string {
  return parts.join('\u0000')
}

function isActivePromotion(state: PromotionState): boolean {
  return !INACTIVE_PROMOTION_STATES.includes(state)
}

/**
 * ASCII case-insensitive, like SQLite's `like` in the pipeline_stages CHECK
 * (`env_branch not like 'feature/%' and env_branch not like 'promotion/%'`).
 */
function hasReservedBranchPrefix(branch: string): boolean {
  const folded = branch.replace(/[A-Z]/g, (c) => c.toLowerCase())
  return RESERVED_BRANCH_PREFIXES.some((prefix) => folded.startsWith(prefix))
}

/** Binary (code unit) order, as SQLite's default collation sorts text. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

// Each record keeps an insertion sequence so equal timestamps sort stably.
type Stored<T> = { seq: number; value: T }

export class MemoryStorage implements Storage {
  private readonly now: () => Date
  private readonly newId: () => string
  private seq = 0

  private readonly environmentRows = new Map<string, Stored<Environment>>()
  private readonly deploymentRows = new Map<string, Stored<Deployment>>()
  private readonly conversationRows = new Map<string, Stored<ChatConversation>>()
  private readonly messageRows = new Map<string, Stored<ChatMessageRecord>>()
  private readonly settingValues = new Map<keyof Settings, unknown>()
  private readonly projectRows = new Map<string, Stored<LocalProject>>()
  /** One Retrieve_Snapshot per project, keyed by project id. */
  private readonly snapshotRows = new Map<string, RetrieveSnapshot>()
  /** One ProjectGitSettings per project, keyed by project id. */
  private readonly gitRows = new Map<string, ProjectGitSettings>()
  /** User_Stories keyed by `${projectId}\u0000${storyId}`. */
  private readonly storyRows = new Map<string, Stored<UserStory>>()
  /** One Pipeline per project, keyed by project id; stages kept in position order. */
  private readonly pipelineRows = new Map<string, Pipeline>()
  /** Promotions keyed by `${projectId}\u0000${promotionId}`. */
  private readonly promotionRows = new Map<string, Stored<Promotion>>()
  /** Stage statuses keyed by `${projectId}\u0000${storyId}\u0000${stageId}`. */
  private readonly stageStatusRows = new Map<string, { projectId: string; status: StoryStageStatus }>()
  private readonly runRows = new Map<string, Stored<PipelineRun>>()
  /** Log lines per run id, in append order. */
  private readonly runLogs = new Map<string, PipelineRunLog[]>()

  // Agent namespaces (mcp-server, migration 4). The clock is read lazily
  // because field initializers run before the constructor sets `now`.
  private readonly agent = new MemoryAgentStore(
    () => this.timestamp(),
    (entity, projectId, entityId) => {
      if (entity === 'deployment') return this.deploymentRows.has(entityId)
      if (entity === 'story') return this.storyRows.has(rowKey(projectId, entityId))
      return this.promotionRows.has(rowKey(projectId, entityId))
    },
  )
  readonly agentSettings = this.agent.agentSettings
  readonly accessLevels = this.agent.accessLevels
  readonly mcpToken = this.agent.mcpToken
  readonly approvals = this.agent.approvals
  readonly idempotency = this.agent.idempotency
  readonly agentAudit = this.agent.agentAudit
  readonly agentJobs = this.agent.agentJobs
  readonly agentOrigins = this.agent.agentOrigins
  readonly agentSessions = this.agent.agentSessions
  readonly changeFeed = this.agent.changeFeed
  readonly monitorLease = this.agent.monitorLease
  readonly projectLocks = this.agent.projectLocks
  readonly sampleJobs = this.agent.sampleJobs

  // Org history tracking namespaces (migration 5), read lazily like the agent store.
  private readonly tracking = new MemoryTrackingStore(
    () => this.timestamp(),
    () => this.newId(),
    (envId) => this.environmentRows.has(envId),
  )
  readonly trackingSettings = this.tracking.trackingSettings
  readonly trackingSyncPoints = this.tracking.trackingSyncPoints
  readonly trackedComponents = this.tracking.trackedComponents
  readonly orgSyncs = this.tracking.orgSyncs
  readonly trackingHistory = this.tracking.trackingHistory

  // Org lifecycle namespaces (migration 6), read lazily like the agent store.
  // Org_Operation writes feed the change feed as the migration 6 triggers do.
  private readonly orgLifecycle = new MemoryOrgLifecycleStore(
    () => this.timestamp(),
    () => this.newId(),
    (operationId) => this.agent.feed.touch('org_operation', operationId),
  )
  readonly devHubs = this.orgLifecycle.devHubs
  readonly managedScratchOrgs = this.orgLifecycle.managedScratchOrgs
  readonly orgOperations = this.orgLifecycle.orgOperations

  // Data migration namespaces (migration 7), read lazily like the agent store.
  // Run, step, and comparison writes feed the change feed as the migration 7 triggers do.
  private readonly dataMigration = new MemoryDataMigrationStore(
    () => this.timestamp(),
    () => this.newId(),
    (entity, id) => this.agent.feed.touch(entity, id),
    (envId) => this.environmentRows.has(envId),
  )
  readonly migrationPlans = this.dataMigration.migrationPlans
  readonly migrationRuns = this.dataMigration.migrationRuns
  readonly runSteps = this.dataMigration.runSteps
  readonly idMap = this.dataMigration.idMap
  readonly runRecords = this.dataMigration.runRecords
  readonly dataComparisons = this.dataMigration.dataComparisons

  // Org detail namespace (migration 8). Times are passed in by the service.
  private readonly orgDetailStore = new MemoryOrgDetailStore()
  readonly orgDetails = this.orgDetailStore.orgDetails

  constructor(options: MemoryStorageOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
  }

  private timestamp(): string {
    return this.now().toISOString()
  }

  private nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  // --- Environments -------------------------------------------------------

  private assertEnvironmentUnique(
    mode: OrgSourceMode,
    fields: { label?: string; username?: string },
    exceptId: string | null,
  ): void {
    for (const { value: env } of this.environmentRows.values()) {
      if (env.id === exceptId || env.mode !== mode || env.removedAt !== null) continue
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
      [...this.environmentRows.values()]
        .sort((a, b) => a.value.position - b.value.position || a.seq - b.seq)
        .map((row) => copy(row.value)),

    get: async (id) => {
      const row = this.environmentRows.get(id)
      return row ? copy(row.value) : null
    },

    create: async (input: NewEnvironment) => {
      this.assertEnvironmentUnique(
        input.mode,
        { label: input.label, username: input.username },
        null,
      )
      let position = 0
      for (const { value } of this.environmentRows.values()) {
        if (value.mode === input.mode) position = Math.max(position, value.position + 1)
      }
      const env: Environment = {
        id: this.newId(),
        username: input.username,
        alias: input.alias,
        label: input.label,
        orgType: input.orgType,
        instanceUrl: input.instanceUrl,
        position,
        mode: input.mode,
        createdAt: this.timestamp(),
        removedAt: null,
      }
      this.environmentRows.set(env.id, { seq: this.nextSeq(), value: env })
      return copy(env)
    },

    update: async (id, patch) => {
      const row = this.environmentRows.get(id)
      if (!row) throw new StorageNotFoundError('environment', id)
      if (patch.label !== undefined) {
        if (row.value.removedAt === null) {
          this.assertEnvironmentUnique(row.value.mode, { label: patch.label }, id)
        }
        row.value = { ...row.value, label: patch.label }
      }
      return copy(row.value)
    },

    reorder: async (idsInOrder) => {
      if (new Set(idsInOrder).size !== idsInOrder.length) {
        throw new StorageConstraintError('reorder_invalid', 'The new order lists an environment twice.')
      }
      for (const id of idsInOrder) {
        if (!this.environmentRows.has(id)) throw new StorageNotFoundError('environment', id)
      }
      idsInOrder.forEach((id, position) => {
        const row = this.environmentRows.get(id)!
        row.value = { ...row.value, position }
      })
    },

    remove: async (id) => {
      const row = this.environmentRows.get(id)
      if (!row) throw new StorageNotFoundError('environment', id)
      if (row.value.removedAt === null) {
        row.value = { ...row.value, removedAt: this.timestamp() }
      }
    },
  }

  // --- Deployments --------------------------------------------------------

  private mutateDeployment(
    id: string,
    allowed: (deployment: Deployment) => boolean,
    change: (deployment: Deployment) => Deployment,
  ): MutationResult {
    const row = this.deploymentRows.get(id)
    if (!row) return { ok: false, reason: 'not_found' }
    if (!allowed(row.value)) return { ok: false, reason: 'wrong_status' }
    row.value = change(row.value)
    this.agent.feed.touch('deployment', id)
    return { ok: true, deployment: copy(row.value) }
  }

  readonly deployments: Storage['deployments'] = {
    list: async ({ mode }) =>
      [...this.deploymentRows.values()]
        .filter((row) => row.value.mode === mode)
        .sort((a, b) => b.value.createdAt.localeCompare(a.value.createdAt) || b.seq - a.seq)
        .map((row) => copy(row.value)),

    listRunning: async () =>
      [...this.deploymentRows.values()]
        .filter((row) => row.value.status === 'running' || row.value.validation.status === 'running')
        .sort((a, b) => a.seq - b.seq)
        .map((row) => copy(row.value)),

    get: async (id) => {
      const row = this.deploymentRows.get(id)
      return row ? copy(row.value) : null
    },

    create: async (input: NewDeploymentRecord) => {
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
        if (!this.environmentRows.has(envId)) {
          throw new StorageConstraintError('environment_unknown', `No environment has the id ${envId}.`)
        }
      }
      if (input.source && input.source.kind !== 'org' && !this.projectRows.has(input.source.projectId)) {
        throw new StorageConstraintError(
          'project_unknown',
          `No project has the id ${input.source.projectId}.`,
        )
      }
      const deployment: Deployment = {
        ...copy(input),
        source: copy(input.source ?? { kind: 'org' }),
        id: this.newId(),
        status: 'draft',
        changes: [],
        deployJobId: null,
        progress: null,
        errors: [],
        testFailures: [],
        failureMessage: null,
        validation: emptyValidation(),
        createdAt: this.timestamp(),
        startedAt: null,
        finishedAt: null,
        lastPolledAt: null,
      }
      this.deploymentRows.set(deployment.id, { seq: this.nextSeq(), value: deployment })
      this.agent.feed.touch('deployment', deployment.id)
      return copy(deployment)
    },

    saveSelection: async (id, changes: SelectedChange[], selectionHash) =>
      this.mutateDeployment(
        id,
        (d) => d.status === 'draft',
        (d) => ({ ...d, changes: copy(changes), selectionHash, validation: emptyValidation() }),
      ),

    queue: async (id) =>
      this.mutateDeployment(
        id,
        (d) => d.status === 'draft',
        (d) => ({ ...d, status: 'queued' }),
      ),

    markRunning: async (id, startedAt): Promise<MarkRunningResult> => {
      const row = this.deploymentRows.get(id)
      if (!row) return { ok: false, reason: 'not_found' }
      if (row.value.status !== 'queued') return { ok: false, reason: 'wrong_status' }
      for (const { value: other } of this.deploymentRows.values()) {
        if (
          other.id !== id &&
          other.status === 'running' &&
          other.targetEnvId === row.value.targetEnvId
        ) {
          return { ok: false, reason: 'target_busy', runningId: other.id }
        }
      }
      row.value = { ...row.value, status: 'running', startedAt, finishedAt: null }
      this.agent.feed.touch('deployment', id)
      return { ok: true, deployment: copy(row.value) }
    },

    recordJob: async (id, kind, jobId) => {
      if (kind === 'deploy') {
        this.mutateDeployment(id, (d) => d.status === 'running', (d) => ({ ...d, deployJobId: jobId }))
      } else {
        this.mutateDeployment(
          id,
          (d) => d.validation.status === 'running',
          (d) => ({ ...d, validation: { ...d.validation, jobId } }),
        )
      }
    },

    recordProgress: async (id, progress: JobProgress) => {
      this.mutateDeployment(
        id,
        (d) => d.status === 'running' || d.validation.status === 'running',
        (d) => ({ ...d, progress: copy(progress.steps), lastPolledAt: progress.polledAt }),
      )
    },

    finish: async (id, result: DeployOutcome) => {
      this.mutateDeployment(
        id,
        (d) => d.status === 'running',
        (d) => ({
          ...d,
          status: result.status,
          finishedAt: result.finishedAt,
          progress: copy(result.steps),
          errors: copy(result.errors),
          testFailures: copy(result.testFailures),
          failureMessage: result.failureMessage,
        }),
      )
    },

    startValidation: async (id, input: { testLevel: TestLevel; selectionHash: string }) =>
      this.mutateDeployment(
        id,
        (d) => (d.status === 'draft' || d.status === 'queued') && d.validation.status !== 'running',
        (d) => ({
          ...d,
          validation: {
            ...emptyValidation(),
            status: 'running',
            testLevel: input.testLevel,
            selectionHash: input.selectionHash,
          },
        }),
      ),

    finishValidation: async (id, result: ValidationOutcome) => {
      this.mutateDeployment(
        id,
        (d) => d.validation.status === 'running',
        (d) => ({
          ...d,
          validation: {
            ...d.validation,
            status: result.status,
            finishedAt: result.finishedAt,
            quickDeployEligible: result.quickDeployEligible,
            errors: copy(result.errors),
            testFailures: copy(result.testFailures),
          },
        }),
      )
    },
  }

  // --- Conversations and messages ------------------------------------------

  readonly conversations: Storage['conversations'] = {
    list: async () =>
      [...this.conversationRows.values()]
        .sort((a, b) => b.value.updated_at.localeCompare(a.value.updated_at) || b.seq - a.seq)
        .map((row) => copy(row.value)),

    get: async (id) => {
      const row = this.conversationRows.get(id)
      return row ? copy(row.value) : null
    },

    create: async () => {
      const at = this.timestamp()
      const conversation: ChatConversation = {
        id: this.newId(),
        title: DEFAULT_CONVERSATION_TITLE,
        created_at: at,
        updated_at: at,
      }
      this.conversationRows.set(conversation.id, { seq: this.nextSeq(), value: conversation })
      return copy(conversation)
    },

    touch: async (id, title) => {
      const row = this.conversationRows.get(id)
      if (!row) return
      row.value = {
        ...row.value,
        title: title ?? row.value.title,
        updated_at: this.timestamp(),
      }
    },

    remove: async (id) => {
      if (!this.conversationRows.delete(id)) return false
      for (const [messageId, row] of this.messageRows) {
        if (row.value.conversation_id === id) this.messageRows.delete(messageId)
      }
      return true
    },
  }

  readonly messages: Storage['messages'] = {
    list: async (conversationId, limit) => {
      const rows = [...this.messageRows.values()]
        .filter((row) => row.value.conversation_id === conversationId)
        .sort((a, b) => a.value.created_at.localeCompare(b.value.created_at) || a.seq - b.seq)
      // With a limit, keep the most recent messages, still oldest first.
      const kept = limit === undefined ? rows : rows.slice(Math.max(0, rows.length - limit))
      return kept.map((row) => copy(row.value))
    },

    insert: async (input: NewChatMessage) => {
      if (!this.conversationRows.has(input.conversationId)) {
        throw new StorageConstraintError(
          'conversation_unknown',
          `No conversation has the id ${input.conversationId}.`,
        )
      }
      for (const { value } of this.messageRows.values()) {
        if (
          value.conversation_id === input.conversationId &&
          value.client_message_id === input.clientMessageId
        ) {
          return 'duplicate'
        }
      }
      const message: ChatMessageRecord = {
        id: this.newId(),
        client_message_id: input.clientMessageId,
        conversation_id: input.conversationId,
        role: input.role,
        content: input.content,
        parts: copy(input.parts),
        created_at: this.timestamp(),
      }
      this.messageRows.set(message.id, { seq: this.nextSeq(), value: message })
      return 'inserted'
    },
  }

  // --- Local projects -----------------------------------------------------

  private assertProjectUnique(input: NewLocalProject): void {
    for (const { value: project } of this.projectRows.values()) {
      if (project.mode !== input.mode) continue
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
      [...this.projectRows.values()]
        .filter((row) => row.value.mode === mode)
        .sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt) || a.seq - b.seq)
        .map((row) => copy(row.value)),

    get: async (id) => {
      const row = this.projectRows.get(id)
      return row ? copy(row.value) : null
    },

    create: async (input: NewLocalProject) => {
      this.assertProjectUnique(input)
      const project: LocalProject = {
        id: this.newId(),
        mode: input.mode,
        label: input.label,
        root: input.root,
        defaultPackageDir: input.defaultPackageDir,
        versionControl: false,
        createdAt: this.timestamp(),
      }
      this.projectRows.set(project.id, { seq: this.nextSeq(), value: project })
      return copy(project)
    },

    setVersionControl: async (id, on) => {
      const row = this.projectRows.get(id)
      if (!row) throw new StorageNotFoundError('project', id)
      row.value = { ...row.value, versionControl: on }
    },

    // Like `on delete cascade` in SQLite: the snapshot goes with the project.
    // Like `on delete set null` on `source_project_id`: deployments that came
    // from the project keep their stored label and read back with an empty
    // projectId, matching SqliteStorage (R1.8, R12.5).
    remove: async (id) => {
      if (!this.projectRows.delete(id)) throw new StorageNotFoundError('project', id)
      this.snapshotRows.delete(id)
      this.gitRows.delete(id)
      this.removePipelineData(id)
      for (const row of this.deploymentRows.values()) {
        const source = row.value.source
        if (source.kind !== 'org' && source.projectId === id) {
          row.value = { ...row.value, source: { ...source, projectId: '' } }
          // `on delete set null` is an update, so the deployments trigger fires.
          this.agent.feed.touch('deployment', row.value.id)
        }
      }
    },
  }

  readonly retrieveSnapshots: Storage['retrieveSnapshots'] = {
    get: async (projectId) => {
      const snapshot = this.snapshotRows.get(projectId)
      return snapshot ? copy(snapshot) : null
    },

    save: async (snapshot: RetrieveSnapshot) => {
      if (!this.projectRows.has(snapshot.projectId)) {
        throw new StorageConstraintError(
          'project_unknown',
          `No project has the id ${snapshot.projectId}.`,
        )
      }
      this.snapshotRows.set(snapshot.projectId, copy(snapshot))
    },
  }

  // Kept when Version_Control is turned off; removed with the project (R7.5).
  readonly projectGit: Storage['projectGit'] = {
    get: async (projectId) => {
      const settings = this.gitRows.get(projectId)
      return settings ? copy(settings) : null
    },

    save: async (settings: ProjectGitSettings) => {
      if (!this.projectRows.has(settings.projectId)) {
        throw new StorageConstraintError(
          'project_unknown',
          `No project has the id ${settings.projectId}.`,
        )
      }
      this.gitRows.set(settings.projectId, {
        projectId: settings.projectId,
        remoteName: settings.remoteName,
        remoteUrl: settings.remoteUrl === null ? null : redactRemoteUrl(settings.remoteUrl),
        mainBranch: settings.mainBranch,
        identitySet: settings.identitySet,
        updatedAt: settings.updatedAt,
      })
    },

    remove: async (projectId) => {
      this.gitRows.delete(projectId)
    },
  }

  // --- Pipelines (Part 2b) ------------------------------------------------

  private assertProjectKnown(projectId: string): void {
    if (!this.projectRows.has(projectId)) {
      throw new StorageConstraintError('project_unknown', `No project has the id ${projectId}.`)
    }
  }

  private assertDeploymentKnown(deploymentId: string | null): void {
    if (deploymentId !== null && !this.deploymentRows.has(deploymentId)) {
      throw new StorageConstraintError(
        'deployment_unknown',
        `No deployment has the id ${deploymentId}.`,
      )
    }
  }

  /** Like `on delete cascade` from every migration 3 pipeline table to `projects`. */
  private removePipelineData(projectId: string): void {
    for (const [k, row] of this.storyRows) {
      if (row.value.projectId === projectId) this.storyRows.delete(k)
    }
    this.pipelineRows.delete(projectId)
    for (const [k, row] of this.promotionRows) {
      if (row.value.projectId === projectId) this.promotionRows.delete(k)
    }
    for (const [k, row] of this.stageStatusRows) {
      if (row.projectId === projectId) this.stageStatusRows.delete(k)
    }
    for (const [id, row] of this.runRows) {
      if (row.value.projectId === projectId) {
        this.runRows.delete(id)
        this.runLogs.delete(id)
      }
    }
  }

  /** The next per-project sequence number for ids shaped `<prefix><digits>`. */
  private nextNumber(ids: Iterable<string>, prefix: string): number {
    let max = 0
    for (const id of ids) {
      const n = Number(id.slice(prefix.length))
      if (Number.isInteger(n)) max = Math.max(max, n)
    }
    return max + 1
  }

  private findPipeline(pipelineId: string): Pipeline {
    for (const pipeline of this.pipelineRows.values()) {
      if (pipeline.id === pipelineId) return pipeline
    }
    throw new StorageNotFoundError('pipeline', pipelineId)
  }

  private assertNoOtherActivePromotion(projectId: string, exceptId: string | null): void {
    for (const { value } of this.promotionRows.values()) {
      if (value.projectId !== projectId || value.id === exceptId) continue
      if (isActivePromotion(value.state)) {
        throw new StorageConstraintError(
          'promotion_active',
          `Promotion ${value.id} is already running for this project.`,
        )
      }
    }
  }

  readonly userStories: Storage['userStories'] = {
    list: async (projectId) =>
      [...this.storyRows.values()]
        .filter((row) => row.value.projectId === projectId)
        .sort((a, b) => a.seq - b.seq)
        .map((row) => copy(row.value)),

    get: async (projectId, id) => {
      const row = this.storyRows.get(rowKey(projectId, id))
      return row ? copy(row.value) : null
    },

    create: async (input: NewUserStory) => {
      this.assertProjectKnown(input.projectId)
      if (input.title.length < 1 || input.title.length > STORY_TITLE_MAX) {
        throw new StorageConstraintError(
          'story_title_length',
          `Title must be 1–${STORY_TITLE_MAX} characters.`,
        )
      }
      const existing = [...this.storyRows.values()]
        .filter((row) => row.value.projectId === input.projectId)
        .map((row) => row.value.id)
      const n = this.nextNumber(existing, STORY_ID_PREFIX)
      const story: UserStory = {
        id: `${STORY_ID_PREFIX}${String(n).padStart(4, '0')}`,
        projectId: input.projectId,
        title: input.title,
        startStageId: input.startStageId,
        changeList: [],
        createdAt: this.timestamp(),
      }
      this.storyRows.set(rowKey(story.projectId, story.id), { seq: this.nextSeq(), value: story })
      return copy(story)
    },

    addChanges: async (projectId, id, componentIds) => {
      const row = this.storyRows.get(rowKey(projectId, id))
      if (!row) throw new StorageNotFoundError('user_story', id)
      const changeList = [...row.value.changeList]
      const seen = new Set(changeList)
      for (const componentId of componentIds) {
        if (seen.has(componentId)) continue
        seen.add(componentId)
        changeList.push(componentId)
      }
      row.value = { ...row.value, changeList }
      return copy(row.value)
    },
  }

  readonly pipelines: Storage['pipelines'] = {
    get: async (projectId) => {
      const pipeline = this.pipelineRows.get(projectId)
      return pipeline ? copy(pipeline) : null
    },

    save: async (input: { projectId: string; mainBranch: string; stages: NewStage[] }) => {
      this.assertProjectKnown(input.projectId)
      const envs = new Set<string>()
      const branches = new Set<string>()
      for (const stage of input.stages) {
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
      const existing = this.pipelineRows.get(input.projectId)
      const pipelineId = existing?.id ?? this.newId()
      const ids = input.stages.map(
        (stage) => existing?.stages.find((s) => s.environmentId === stage.environmentId)?.id ?? this.newId(),
      )
      const graph = resolveStageGraph(input.stages, ids)
      const stages: PipelineStage[] = input.stages.map((stage, position) => ({
        id: ids[position],
        pipelineId,
        position,
        environmentId: stage.environmentId,
        envBranch: stage.envBranch,
        autoValidate: stage.autoValidate ?? false,
        stageType: graph[position].stageType,
        destinationStageId: graph[position].destinationStageId,
      }))
      const pipeline: Pipeline = {
        id: pipelineId,
        projectId: input.projectId,
        mainBranch: input.mainBranch,
        autoValidate: existing?.autoValidate ?? false,
        stages,
      }
      this.pipelineRows.set(input.projectId, pipeline)
      // One pipelines row (insert or update) plus one insert per stage.
      this.agent.feed.touch('project', input.projectId, 1 + stages.length)
      return copy(pipeline)
    },

    setAutoValidate: async (pipelineId, on, stageId) => {
      const pipeline = this.findPipeline(pipelineId)
      if (stageId === undefined) {
        pipeline.autoValidate = on
        this.agent.feed.touch('project', pipeline.projectId)
        return
      }
      const stage = pipeline.stages.find((s) => s.id === stageId)
      if (!stage) throw new StorageNotFoundError('pipeline_stage', stageId)
      stage.autoValidate = on
      this.agent.feed.touch('project', pipeline.projectId)
    },

    reorder: async (pipelineId, orderedStageIds) => {
      const pipeline = this.findPipeline(pipelineId)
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
      const graph = reorderedStageGraph(pipeline.stages, orderedStageIds)
      pipeline.stages = orderedStageIds.map((id, position) => ({
        ...pipeline.stages.find((s) => s.id === id)!,
        position,
        ...graph.get(id)!,
      }))
      // SQLite moves every stage to a negative position, then sets each final one.
      this.agent.feed.touch('project', pipeline.projectId, 2 * pipeline.stages.length)
      return copy(pipeline)
    },
  }

  readonly promotions: Storage['promotions'] = {
    list: async (projectId) =>
      [...this.promotionRows.values()]
        .filter((row) => row.value.projectId === projectId)
        .sort((a, b) => a.seq - b.seq)
        .map((row) => copy(row.value)),

    get: async (projectId, id) => {
      const row = this.promotionRows.get(rowKey(projectId, id))
      return row ? copy(row.value) : null
    },

    create: async (input: NewPromotion) => {
      this.assertProjectKnown(input.projectId)
      this.assertNoOtherActivePromotion(input.projectId, null)
      const existing = [...this.promotionRows.values()]
        .filter((row) => row.value.projectId === input.projectId)
        .map((row) => row.value.id)
      const n = this.nextNumber(existing, PROMOTION_ID_PREFIX)
      const id = `${PROMOTION_ID_PREFIX}${String(n).padStart(4, '0')}`
      const promotion: Promotion = {
        id,
        projectId: input.projectId,
        sourceStageId: input.sourceStageId,
        destStageId: input.destStageId,
        storyIds: [...input.storyIds],
        branch: `promotion/${id}-${input.destEnvBranch}`,
        state: 'created',
        isBackPromotion: input.isBackPromotion,
        deploymentId: null,
        createdAt: this.timestamp(),
      }
      this.promotionRows.set(rowKey(promotion.projectId, id), {
        seq: this.nextSeq(),
        value: promotion,
      })
      this.agent.feed.touch('promotion', promotionFeedId(promotion.projectId, id))
      return copy(promotion)
    },

    setState: async (projectId, id, state: PromotionState, patch: Partial<Promotion> = {}) => {
      const row = this.promotionRows.get(rowKey(projectId, id))
      if (!row) throw new StorageNotFoundError('promotion', id)
      if (isActivePromotion(state)) this.assertNoOtherActivePromotion(projectId, id)
      const next: Promotion = {
        ...row.value,
        ...copy(patch),
        id: row.value.id,
        projectId: row.value.projectId,
        createdAt: row.value.createdAt,
        state,
      }
      this.assertDeploymentKnown(next.deploymentId)
      row.value = next
      this.agent.feed.touch('promotion', promotionFeedId(projectId, id))
      return copy(next)
    },

    listActive: async () =>
      [...this.promotionRows.values()]
        .filter((row) => isActivePromotion(row.value.state))
        .sort((a, b) => a.seq - b.seq)
        .map((row) => copy(row.value)),
  }

  readonly storyStageStatuses: Storage['storyStageStatuses'] = {
    forProject: async (projectId) =>
      [...this.stageStatusRows.values()]
        .filter((row) => row.projectId === projectId)
        .map((row) => copy(row.status))
        .sort((a, b) => compareCodeUnits(a.storyId, b.storyId) || compareCodeUnits(a.stageId, b.stageId)),

    set: async (projectId, status: StoryStageStatus) => {
      this.assertProjectKnown(projectId)
      this.stageStatusRows.set(rowKey(projectId, status.storyId, status.stageId), {
        projectId,
        status: {
          storyId: status.storyId,
          stageId: status.stageId,
          value: status.value ?? 'not_present',
          promotionId: status.promotionId ?? null,
          updatedAt: status.updatedAt ?? null,
          priorValue: status.priorValue ?? null,
          priorPromotionId: status.priorPromotionId ?? null,
        },
      })
      this.agent.feed.touch('project', projectId)
    },
  }

  readonly pipelineRuns: Storage['pipelineRuns'] = {
    create: async (input: NewPipelineRun) => {
      this.assertProjectKnown(input.projectId)
      const run: PipelineRun = {
        id: this.newId(),
        promotionId: input.promotionId,
        projectId: input.projectId,
        sourceStageId: input.sourceStageId,
        destStageId: input.destStageId,
        storyIds: [...input.storyIds],
        branch: input.branch,
        mergeResults: [],
        deploymentId: null,
        validationResult: null,
        envMergeResult: null,
        status: 'running',
        startedAt: this.timestamp(),
        finishedAt: null,
      }
      this.runRows.set(run.id, { seq: this.nextSeq(), value: run })
      this.agent.feed.touch('pipeline_run', run.id)
      return copy(run)
    },

    get: async (id) => {
      const row = this.runRows.get(id)
      return row ? copy(row.value) : null
    },

    listForPromotion: async (projectId, promotionId) =>
      [...this.runRows.values()]
        .filter((row) => row.value.projectId === projectId && row.value.promotionId === promotionId)
        .sort((a, b) => b.value.startedAt.localeCompare(a.value.startedAt) || b.seq - a.seq)
        .map((row) => copy(row.value)),

    update: async (id, patch) => {
      const row = this.runRows.get(id)
      if (!row) throw new StorageNotFoundError('pipeline_run', id)
      const next: PipelineRun = {
        ...row.value,
        ...copy(patch),
        id: row.value.id,
        promotionId: row.value.promotionId,
        projectId: row.value.projectId,
      }
      this.assertDeploymentKnown(next.deploymentId)
      row.value = next
      this.agent.feed.touch('pipeline_run', id)
      return copy(next)
    },

    appendLog: async (runId, line) => {
      if (!this.runRows.has(runId)) {
        throw new StorageConstraintError('pipeline_run_unknown', `No pipeline run has the id ${runId}.`)
      }
      const lines = this.runLogs.get(runId) ?? []
      const last = lines[lines.length - 1]
      lines.push({
        runId,
        seq: last ? last.seq + 1 : 1,
        step: line.step,
        level: line.level,
        // Redact first so a secret that straddles the cap is still removed.
        message: capLogMessage(redactGitText(line.message)),
        at: line.at,
      })
      if (lines.length > LOG_LINES_MAX) lines.splice(0, lines.length - LOG_LINES_MAX)
      this.runLogs.set(runId, lines)
    },

    logs: async (runId) => copy(this.runLogs.get(runId) ?? []),
  }

  // --- Settings -----------------------------------------------------------

  readonly settings: Storage['settings'] = {
    get: async <K extends keyof Settings>(key: K): Promise<Settings[K]> =>
      copy(
        this.settingValues.has(key)
          ? (this.settingValues.get(key) as Settings[K])
          : DEFAULT_SETTINGS[key],
      ),

    set: async <K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> => {
      this.settingValues.set(key, copy(value))
    },
  }
}
