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
      | 'pipeline_run',
    readonly id: string,
  ) {
    super(`No ${entity} has the id ${id}.`)
    this.name = 'StorageNotFoundError'
  }
}
