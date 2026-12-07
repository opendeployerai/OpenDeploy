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
//
// This directory is the only place allowed to import `node:sqlite`.

import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { ChatConversation, ChatMessageRecord } from '../../chat-types'
import type { DeploymentStatus, StepView } from '../../deployment-types'
import { StorageConstraintError, StorageNotFoundError } from '../errors'
import {
  DEFAULT_SETTINGS,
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
  type SelectedChange,
  type Settings,
  type Storage,
  type TestFailure,
  type TestLevel,
  type ValidationOutcome,
  type ValidationStatus,
} from '../types'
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

function toDeployment(row: DeploymentRow): Deployment {
  return {
    id: row.id,
    mode: row.mode,
    name: row.name,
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
        const id = this.newId()
        this.runNamed(
          `INSERT INTO deployments (
             id, mode, name, source_env_id, target_env_id, source_username, target_username,
             source_label, target_label, target_org_type, status, changes, selection_hash, created_at
           ) VALUES (
             :id, :mode, :name, :sourceEnvId, :targetEnvId, :sourceUsername, :targetUsername,
             :sourceLabel, :targetLabel, :targetOrgType, 'draft', '[]', :selectionHash, :createdAt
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
