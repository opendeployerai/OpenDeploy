// Errors shared by every Storage_Interface implementation, so callers can
// handle a broken rule the same way whichever storage is in use.

/** Which stored rule a write broke. Mirrors the constraints in the SQLite schema. */
export type StorageConstraint =
  | 'environment_label_taken'
  | 'environment_username_taken'
  | 'environment_unknown'
  | 'deployment_same_environment'
  | 'deployment_name_length'
  | 'conversation_unknown'
  | 'reorder_invalid'
  | 'project_label_taken'
  | 'project_root_taken'
  | 'project_unknown'
  // Part 2b pipeline tables (migration 3).
  | 'story_title_length'
  | 'pipeline_environment_duplicate'
  | 'pipeline_branch_duplicate'
  | 'pipeline_branch_reserved'
  /** A stage's `destinationEnvironmentId` names no stage of the same save (pipeline graph, R2.1). */
  | 'pipeline_destination_unknown'
  | 'promotion_active'
  | 'deployment_unknown'
  | 'pipeline_run_unknown'
  // MCP server agent tables (migration 4).
  /** A pending Approval_Request with the same binding hash exists (R7.6). */
  | 'approval_pending_exists'
  /** Audit retention outside 1 to 3650 days (R23.5). */
  | 'audit_retention_range'
  /** An Agent_Job with the same id exists. */
  | 'agent_job_exists'
  /** A value broke a CHECK on an agent table (lengths, JSON shape, size caps). */
  | 'agent_value_invalid'
  // Org history tracking tables (migration 5).
  /** A Sync is already running for the Environment (R9.7). */
  | 'sync_running'
  /** Tracking interval outside 5 to 1,440 minutes (R10.1). */
  | 'tracking_interval_range'
  /** A tracking value has the wrong shape (selection, paths, counts, kind). */
  | 'tracking_value_invalid'
  // Org lifecycle tables (migration 6).
  /** The target already has a pending or running Org_Operation (R12.4). */
  | 'org_operation_target_busy'
  /** An Org_Operation value has the wrong shape (kind, status, actor, keys, JSON). */
  | 'org_operation_value_invalid'
  /** A Managed_Scratch_Org with the same username is already stored for the mode. */
  | 'managed_scratch_org_exists'
  // Data migration tables (migration 7).
  /** Another live Migration_Plan of the mode has the same name ignoring case (R1.3). */
  | 'migration_plan_name_taken'
  /** A Migration_Plan's source and target are the same Environment (R1.4). */
  | 'migration_plan_same_environment'
  /** A plan, run, step, ID_Map, or comparison value has the wrong shape (kind, status, stage, JSON). */
  | 'migration_value_invalid'

export class StorageConstraintError extends Error {
  constructor(
    readonly constraint: StorageConstraint,
    message: string,
  ) {
    super(message)
    this.name = 'StorageConstraintError'
  }
}

export class StorageNotFoundError extends Error {
  constructor(
    readonly entity:
      | 'environment'
      | 'deployment'
      | 'conversation'
      | 'project'
      | 'user_story'
      | 'pipeline'
      | 'pipeline_stage'
      | 'promotion'
      | 'pipeline_run'
      | 'org_operation'
      | 'migration_plan'
      | 'migration_run'
      | 'run_step'
      | 'data_comparison',
    readonly id: string,
  ) {
    super(`No ${entity} has the id ${id}.`)
    this.name = 'StorageNotFoundError'
  }
}
