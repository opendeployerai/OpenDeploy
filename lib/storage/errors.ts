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
    readonly entity: 'environment' | 'deployment' | 'conversation',
    readonly id: string,
  ) {
    super(`No ${entity} has the id ${id}.`)
    this.name = 'StorageNotFoundError'
  }
}
