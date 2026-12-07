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
// - A client message id is stored at most once per conversation.
// - Removing a conversation removes its messages.
//
// Every value going in or out is copied, so callers cannot change stored state.

import { randomUUID } from 'node:crypto'
import type { ChatConversation, ChatMessageRecord } from '../chat-types'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import {
  DEFAULT_SETTINGS,
  type DeployOutcome,
  type Deployment,
  type DeploymentValidation,
  type Environment,
  type JobProgress,
  type MarkRunningResult,
  type MutationResult,
  type NewChatMessage,
  type NewDeploymentRecord,
  type NewEnvironment,
  type OrgSourceMode,
  type SelectedChange,
  type Settings,
  type Storage,
  type TestLevel,
  type ValidationOutcome,
} from './types'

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
      const deployment: Deployment = {
        ...copy(input),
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
