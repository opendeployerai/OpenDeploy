// Storage_Interface and the domain types it reads and writes.
//
// Everything here is expressed in OpenDeploy domain types. No SQL strings,
// connections, or SQLite types appear in this module (Requirement 3.3), so a
// remote implementation can satisfy the same interface later.

import type { ChatConversation, ChatMessageRecord } from '../chat-types'
import type { DeploymentStatus, SourceChange, StepView } from '../deployment-types'

/** Which org data source a record belongs to (`OPENDEPLOY_ORG_SOURCE`). */
export type OrgSourceMode = 'cli' | 'sample'

/** Org type as reported by the Salesforce CLI's sandbox and scratch flags. */
export type OrgType = 'production' | 'sandbox' | 'scratch'

/** Apex test levels OpenDeploy offers for validations and deployments. */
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
>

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
}

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  recentChangesWindowDays: 30,
}

export interface Storage {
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
