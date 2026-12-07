import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DatabaseTooNewError,
  MigrationFailedError,
  appliedVersions,
  migrate,
  openDatabase,
} from './migrate'
import { MIGRATIONS, type Migration } from './migrations'

let dir: string
let dbPath: string
const open: DatabaseSync[] = []

function openTracked(path = dbPath): DatabaseSync {
  const db = openDatabase(path)
  open.push(db)
  return db
}

function tableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[]
  return rows.map((r) => r.name)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opendeploy-migrate-'))
  dbPath = join(dir, 'nested', 'opendeploy.db')
})

afterEach(() => {
  for (const db of open.splice(0)) if (db.isOpen) db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('openDatabase', () => {
  it('uses WAL journaling, foreign keys, and a 5 second busy timeout', () => {
    const db = openTracked()
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
  })

  it('lets a second connection read while another holds a write transaction', () => {
    const writer = openTracked()
    migrate(writer, MIGRATIONS)
    writer
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .run('recentChangesWindowDays', '30')

    const reader = openTracked()
    writer.exec('BEGIN IMMEDIATE')
    writer.prepare('UPDATE settings SET value = ? WHERE key = ?').run('7', 'recentChangesWindowDays')
    expect(reader.prepare('SELECT value FROM settings').get()).toEqual({ value: '30' })
    writer.exec('COMMIT')
    expect(reader.prepare('SELECT value FROM settings').get()).toEqual({ value: '7' })
  })
})

describe('migrate', () => {
  it('creates the schema on a new database and records every migration', () => {
    const db = openTracked()
    const result = migrate(db, MIGRATIONS)

    expect(result).toEqual({ applied: [1], version: 1 })
    expect(appliedVersions(db)).toEqual([1])
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'conversations',
        'deployments',
        'environments',
        'messages',
        'schema_migrations',
        'settings',
      ]),
    )
    expect(migrate(db, MIGRATIONS)).toEqual({ applied: [], version: 1 })
  })

  it('stores every Deployment field and allows one running deployment per target', () => {
    const db = openTracked()
    migrate(db, MIGRATIONS)
    const env = db.prepare(
      `INSERT INTO environments (id, username, alias, label, org_type, instance_url, position, mode, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'cli', '2026-01-01T00:00:00Z')`,
    )
    env.run('src', 'dev@example.com', 'dev', 'Dev', 'sandbox', 'https://dev.example.com', 0)
    env.run('tgt', 'prod@example.com', null, 'Prod', 'production', null, 1)

    const insert = db.prepare(
      `INSERT INTO deployments (
        id, mode, name, source_env_id, target_env_id, source_username, target_username,
        source_label, target_label, target_org_type, status, changes, selection_hash,
        deploy_job_id, progress, errors, test_failures, failure_message,
        validation_status, validation_job_id, validation_test_level, validation_selection_hash,
        validation_quick_deploy, validation_errors, validation_test_failures, validation_finished_at,
        created_at, started_at, finished_at, last_polled_at
      ) VALUES (?, 'cli', ?, 'src', 'tgt', 'dev@example.com', 'prod@example.com', 'Dev', 'Prod',
        'production', ?, ?, 'hash', '0Af000000000001', ?, ?, ?, 'boom',
        'succeeded', '0Af000000000002', 'RunLocalTests', 'hash', 1, '[]', '[]',
        '2026-01-01T00:05:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:06:00Z', NULL,
        '2026-01-01T00:07:00Z')`,
    )
    const changes = JSON.stringify([{ id: 'ApexClass:Foo', kind: 'changed' }])
    const progress = JSON.stringify([{ label: 'Deploy', state: 'active' }])
    const errors = JSON.stringify([{ component: 'Foo', problem: 'x' }])
    const failures = JSON.stringify([{ className: 'FooTest', methodName: 't', message: 'm' }])
    insert.run('d1', 'First', 'running', changes, progress, errors, failures)

    const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get('d1') as Record<
      string,
      unknown
    >
    expect(row.changes).toBe(changes)
    expect(row.progress).toBe(progress)
    expect(row.validation_quick_deploy).toBe(1)
    expect(row.validation_test_level).toBe('RunLocalTests')

    expect(() => insert.run('d2', 'Second', 'running', '[]', null, '[]', '[]')).toThrow(
      /UNIQUE constraint failed/,
    )
    insert.run('d3', 'Third', 'queued', '[]', null, '[]', '[]')
  })

  it('rolls back a failing migration and keeps the last applied version', () => {
    const db = openTracked()
    const migrations: Migration[] = [
      { version: 1, name: 'one', sql: 'CREATE TABLE a (id INTEGER PRIMARY KEY);' },
      {
        version: 2,
        name: 'broken',
        sql: 'CREATE TABLE b (id INTEGER PRIMARY KEY); INSERT INTO missing_table VALUES (1);',
      },
      { version: 3, name: 'three', sql: 'CREATE TABLE c (id INTEGER PRIMARY KEY);' },
    ]

    let error: unknown
    try {
      migrate(db, migrations)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(MigrationFailedError)
    const failed = error as MigrationFailedError
    expect(failed.version).toBe(2)
    expect(failed.migrationName).toBe('broken')
    expect(failed.message).toContain('2 (broken)')
    expect(failed.cause).toBeInstanceOf(Error)

    expect(db.isTransaction).toBe(false)
    expect(appliedVersions(db)).toEqual([1])
    const tables = tableNames(db)
    expect(tables).toContain('a')
    expect(tables).not.toContain('b')
    expect(tables).not.toContain('c')
  })

  it('refuses a database created by a newer version', () => {
    const db = openTracked()
    migrate(db, MIGRATIONS)
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
      99,
      'future',
      new Date().toISOString(),
    )

    expect(() => migrate(db, MIGRATIONS)).toThrow(DatabaseTooNewError)
    expect(() => migrate(db, MIGRATIONS)).toThrow(/newer version of OpenDeploy/)
    expect(appliedVersions(db)).toEqual([1, 99])
  })
})
