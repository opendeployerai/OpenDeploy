// Storage_Interface and the domain types it reads and writes.
//
// Everything here is expressed in OpenDeploy domain types. No SQL strings,
// connections, or SQLite types appear in this module (Requirement 3.3), so a
// remote implementation can satisfy the same interface later.

import type { ChatConversation, ChatMessageRecord } from '../chat-types'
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
}

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  recentChangesWindowDays: 30,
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
