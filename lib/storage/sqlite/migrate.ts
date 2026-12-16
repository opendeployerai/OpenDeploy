// Connection setup and the schema migration runner for the Local_Database.

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Migration } from './migrations'

/** A Schema_Migration failed and was rolled back (Requirement 2.4). */
export class MigrationFailedError extends Error {
  readonly version: number
  readonly migrationName: string

  constructor(version: number, name: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`Database migration ${version} (${name}) failed and was rolled back: ${detail}`, {
      cause,
    })
    this.name = 'MigrationFailedError'
    this.version = version
    this.migrationName = name
  }
}

/** The database records a migration newer than this build ships (Requirement 2.5). */
export class DatabaseTooNewError extends Error {
  readonly databaseVersion: number
  readonly supportedVersion: number

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `The database was created by a newer version of OpenDeployer (schema version ${databaseVersion}; ` +
        `this version supports up to ${supportedVersion}). Upgrade OpenDeployer or use a different data directory.`,
    )
    this.name = 'DatabaseTooNewError'
    this.databaseVersion = databaseVersion
    this.supportedVersion = supportedVersion
  }
}

/**
 * Test-only: vitest sets OPENDEPLOY_SQLITE_SYNCHRONOUS=OFF so thousands of tiny commits do not each
 * wait for an fsync (a 60 s timeout on slow disks). Unset in production, where SQLite's default applies.
 */
function applyTestSynchronous(db: DatabaseSync): void {
  const mode = process.env.OPENDEPLOY_SQLITE_SYNCHRONOUS?.toUpperCase()
  if (mode === 'OFF' || mode === 'NORMAL' || mode === 'FULL' || mode === 'EXTRA') db.exec(`PRAGMA synchronous = ${mode}`)
}
/**
 * Opens a connection with WAL journaling, foreign keys, and a 5 second busy
 * timeout. Creates the parent directory of a file path when it is missing.
 */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    applyTestSynchronous(db)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** Versions recorded in `schema_migrations`, ascending. */
export function appliedVersions(db: DatabaseSync): number[] {
  const rows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all() as { version: number }[]
  return rows.map((row) => Number(row.version))
}

export type MigrateResult = {
  /** Versions applied by this call, in order. */
  applied: number[]
  /** Highest recorded version after this call (0 when none). */
  version: number
}

/**
 * Applies every unrecorded migration in ascending version order, each in its
 * own `BEGIN IMMEDIATE` transaction together with its `schema_migrations` row.
 */
export function migrate(db: DatabaseSync, migrations: readonly Migration[]): MigrateResult {
  const sorted = [...migrations].sort((a, b) => a.version - b.version)
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].version === sorted[i - 1].version) {
      throw new Error(`Duplicate migration version ${sorted[i].version}`)
    }
  }

  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)',
  )

  const recorded = new Set(appliedVersions(db))
  const highestRecorded = Math.max(0, ...recorded)
  const highestShipped = sorted.length > 0 ? sorted[sorted.length - 1].version : 0
  if (highestRecorded > highestShipped) {
    throw new DatabaseTooNewError(highestRecorded, highestShipped)
  }

  const record = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  )
  const applied: number[] = []
  for (const migration of sorted) {
    if (recorded.has(migration.version)) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      record.run(migration.version, migration.name, new Date().toISOString())
      db.exec('COMMIT')
    } catch (cause) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw new MigrationFailedError(migration.version, migration.name, cause)
    }
    applied.push(migration.version)
  }

  return { applied, version: Math.max(highestRecorded, ...applied) }
}
