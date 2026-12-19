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
import { SqliteStorage } from './index'
import { MIGRATIONS, type Migration } from './migrations'
import { fromLinear, validatePipelineGraph, type StageNode, type StageType } from '../../pipeline/graph'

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

    expect(result).toEqual({ applied: [1, 2, 3, 4, 5, 6, 7, 8], version: 8 })
    expect(appliedVersions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'conversations',
        'deployments',
        'environments',
        'messages',
        'project_git',
        'projects',
        'retrieve_snapshots',
        'schema_migrations',
        'settings',
      ]),
    )
    expect(migrate(db, MIGRATIONS)).toEqual({ applied: [], version: 8 })
  })

  it('migration 3 adds project_git with defaults and cascades it on project removal', () => {
    const db = openTracked()
    migrate(db, MIGRATIONS)
    db.prepare(
      `INSERT INTO projects (id, mode, label, root, default_package_dir, created_at)
       VALUES ('p1', 'cli', 'Sales', '/work/sales', 'force-app', '2026-01-01T00:00:00Z')`,
    ).run()
    db.prepare(
      "INSERT INTO project_git (project_id, updated_at) VALUES ('p1', '2026-01-01T00:00:00Z')",
    ).run()
    expect(db.prepare("SELECT * FROM project_git WHERE project_id = 'p1'").get()).toEqual({
      project_id: 'p1',
      remote_name: null,
      remote_url: null,
      main_branch: 'main',
      identity_set: 0,
      updated_at: '2026-01-01T00:00:00Z',
    })
    expect(() =>
      db.prepare("UPDATE project_git SET identity_set = 2 WHERE project_id = 'p1'").run(),
    ).toThrow(/CHECK constraint failed/)

    db.prepare("DELETE FROM projects WHERE id = 'p1'").run()
    expect(db.prepare('SELECT count(*) AS n FROM project_git').get()).toEqual({ n: 0 })
  })

  describe('migration 3 pipeline tables', () => {
    const T = '2026-01-01T00:00:00Z'

    function seedProject(db: DatabaseSync, id = 'p1'): void {
      db.prepare(
        `INSERT INTO projects (id, mode, label, root, default_package_dir, created_at)
         VALUES (?, 'cli', ?, ?, 'force-app', ?)`,
      ).run(id, `Label ${id}`, `/work/${id}`, T)
    }

    function insertPromotion(db: DatabaseSync, projectId: string, id: string, state: string): void {
      db.prepare(
        `INSERT INTO promotions (id, project_id, source_stage_id, dest_stage_id, story_ids, branch, state, created_at)
         VALUES (?, ?, 's1', 's2', '["US-0001"]', ?, ?, ?)`,
      ).run(id, projectId, `promotion/${id}-int`, state, T)
    }

    it('creates every pipeline table', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      expect(tableNames(db)).toEqual(
        expect.arrayContaining([
          'pipeline_run_logs',
          'pipeline_runs',
          'pipeline_stages',
          'pipelines',
          'promotion_stories',
          'promotions',
          'story_changes',
          'story_stage_status',
          'user_stories',
        ]),
      )
    })

    it('allows one active promotion per project; inactive states do not block a new one', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seedProject(db, 'p1')
      seedProject(db, 'p2')

      for (const [i, state] of ['completed', 'failed', 'canceled', 'blocked_merge'].entries()) {
        insertPromotion(db, 'p1', `P000${i + 1}`, state)
      }
      insertPromotion(db, 'p1', 'P0005', 'merging')
      expect(() => insertPromotion(db, 'p1', 'P0006', 'created')).toThrow(
        /UNIQUE constraint failed/,
      )
      // Another project is independent.
      insertPromotion(db, 'p2', 'P0001', 'created')

      db.prepare("UPDATE promotions SET state = 'completed' WHERE project_id = 'p1' AND id = 'P0005'").run()
      insertPromotion(db, 'p1', 'P0006', 'created')
      expect(() => insertPromotion(db, 'p1', 'P0007', 'bogus')).toThrow(/CHECK constraint failed/)
    })

    it('keeps each environment, branch, and position unique per pipeline and rejects reserved prefixes', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seedProject(db, 'p1')
      seedProject(db, 'p2')
      const pipeline = db.prepare(
        'INSERT INTO pipelines (id, project_id, created_at) VALUES (?, ?, ?)',
      )
      pipeline.run('pl1', 'p1', T)
      pipeline.run('pl2', 'p2', T)
      expect(() => pipeline.run('pl3', 'p1', T)).toThrow(/UNIQUE constraint failed/)
      expect(db.prepare("SELECT main_branch, auto_validate FROM pipelines WHERE id = 'pl1'").get()).toEqual({
        main_branch: 'main',
        auto_validate: 0,
      })

      const stage = db.prepare(
        `INSERT INTO pipeline_stages (id, pipeline_id, position, environment_id, env_branch)
         VALUES (?, ?, ?, ?, ?)`,
      )
      stage.run('s1', 'pl1', 0, 'dev', 'dev1')
      stage.run('s2', 'pl1', 1, 'prod', 'main')
      expect(() => stage.run('s3', 'pl1', 2, 'dev', 'int')).toThrow(/UNIQUE constraint failed/)
      expect(() => stage.run('s3', 'pl1', 2, 'qa', 'dev1')).toThrow(/UNIQUE constraint failed/)
      expect(() => stage.run('s3', 'pl1', 1, 'qa', 'int')).toThrow(/UNIQUE constraint failed/)
      expect(() => stage.run('s3', 'pl1', 2, 'qa', 'feature/x')).toThrow(/CHECK constraint failed/)
      expect(() => stage.run('s3', 'pl1', 2, 'qa', 'promotion/x')).toThrow(/CHECK constraint failed/)
      // The same environment and branch are fine in another pipeline.
      stage.run('s4', 'pl2', 0, 'dev', 'dev1')
      expect(db.prepare("SELECT auto_validate FROM pipeline_stages WHERE id = 's1'").get()).toEqual({
        auto_validate: 0,
      })
    })

    it('cascades every pipeline record when the project is removed', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seedProject(db, 'p1')
      seedProject(db, 'p2')
      for (const p of ['p1', 'p2']) {
        db.prepare('INSERT INTO pipelines (id, project_id, created_at) VALUES (?, ?, ?)').run(`pl-${p}`, p, T)
        db.prepare(
          `INSERT INTO pipeline_stages (id, pipeline_id, position, environment_id, env_branch)
           VALUES (?, ?, 0, 'dev', 'dev1')`,
        ).run(`s-${p}`, `pl-${p}`)
        db.prepare(
          `INSERT INTO user_stories (id, project_id, title, start_stage_id, created_at)
           VALUES ('US-0001', ?, 'Story', ?, ?)`,
        ).run(p, `s-${p}`, T)
        db.prepare(
          `INSERT INTO story_changes (project_id, story_id, component_id, added_at)
           VALUES (?, 'US-0001', 'ApexClass:Foo', ?)`,
        ).run(p, T)
        insertPromotion(db, p, 'P0001', 'created')
        db.prepare(
          `INSERT INTO promotion_stories (project_id, promotion_id, story_id, position)
           VALUES (?, 'P0001', 'US-0001', 0)`,
        ).run(p)
        db.prepare(
          `INSERT INTO pipeline_runs (id, promotion_id, project_id, source_stage_id, dest_stage_id, branch, status, started_at)
           VALUES (?, 'P0001', ?, 's1', 's2', 'promotion/P0001-int', 'running', ?)`,
        ).run(`r-${p}`, p, T)
        db.prepare(
          `INSERT INTO pipeline_run_logs (run_id, seq, step, level, message, at)
           VALUES (?, 0, 'merge', 'info', 'ok', ?)`,
        ).run(`r-${p}`, T)
        db.prepare(
          `INSERT INTO story_stage_status (project_id, story_id, stage_id) VALUES (?, 'US-0001', ?)`,
        ).run(p, `s-${p}`)
      }
      expect(
        db
          .prepare(
            "SELECT value, promotion_id, updated_at, prior_value, prior_promotion_id FROM story_stage_status WHERE project_id = 'p1'",
          )
          .get(),
      ).toEqual({
        value: 'not_present',
        promotion_id: null,
        updated_at: null,
        prior_value: null,
        prior_promotion_id: null,
      })

      db.prepare("DELETE FROM projects WHERE id = 'p1'").run()
      const tables = [
        'pipelines',
        'pipeline_stages',
        'user_stories',
        'story_changes',
        'promotions',
        'promotion_stories',
        'pipeline_runs',
        'pipeline_run_logs',
        'story_stage_status',
      ]
      for (const table of tables) {
        expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 1 })
      }
    })

    it('cascades story changes with the story and rejects bad titles and JSON', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seedProject(db, 'p1')
      const story = db.prepare(
        `INSERT INTO user_stories (id, project_id, title, start_stage_id, change_list, created_at)
         VALUES (?, 'p1', ?, 's1', ?, ?)`,
      )
      story.run('US-0001', 'Story', '[]', T)
      expect(() => story.run('US-0002', '', '[]', T)).toThrow(/CHECK constraint failed/)
      expect(() => story.run('US-0002', 'x'.repeat(81), '[]', T)).toThrow(/CHECK constraint failed/)
      expect(() => story.run('US-0002', 'Story', '{}', T)).toThrow(/CHECK constraint failed/)
      expect(() =>
        db
          .prepare(
            `INSERT INTO story_changes (project_id, story_id, component_id, added_at)
             VALUES ('p1', 'US-0099', 'ApexClass:Foo', ?)`,
          )
          .run(T),
      ).toThrow(/FOREIGN KEY constraint failed/)
      db.prepare(
        `INSERT INTO story_changes (project_id, story_id, component_id, added_at)
         VALUES ('p1', 'US-0001', 'ApexClass:Foo', ?)`,
      ).run(T)
      db.prepare("DELETE FROM user_stories WHERE id = 'US-0001'").run()
      expect(db.prepare('SELECT count(*) AS n FROM story_changes').get()).toEqual({ n: 0 })
    })
  })

  it('upgrades a version-2 database to the latest version without touching existing rows', () => {
    const db = openTracked()
    migrate(db, MIGRATIONS.filter((m) => m.version <= 2))
    db.prepare(
      `INSERT INTO projects (id, mode, label, root, default_package_dir, version_control, created_at)
       VALUES ('p1', 'cli', 'Sales', '/work/sales', 'force-app', 1, '2026-01-01T00:00:00Z')`,
    ).run()
    expect(migrate(db, MIGRATIONS)).toEqual({ applied: [3, 4, 5, 6, 7, 8], version: 8 })
    expect(db.prepare("SELECT version_control FROM projects WHERE id = 'p1'").get()).toEqual({
      version_control: 1,
    })
    expect(db.prepare('SELECT count(*) AS n FROM project_git').get()).toEqual({ n: 0 })
  })

  it('migration 2 enforces per-mode unique project labels and roots and cascades snapshots', () => {
    const db = openTracked()
    migrate(db, MIGRATIONS)
    const insert = db.prepare(
      `INSERT INTO projects (id, mode, label, root, default_package_dir, created_at)
       VALUES (?, ?, ?, ?, 'force-app', '2026-01-01T00:00:00Z')`,
    )
    insert.run('p1', 'cli', 'Sales', '/work/sales')
    expect(() => insert.run('p2', 'cli', 'sales', '/work/other')).toThrow(/UNIQUE constraint failed/)
    expect(() => insert.run('p3', 'cli', 'Other', '/work/sales')).toThrow(/UNIQUE constraint failed/)
    insert.run('p4', 'sample', 'Sales', '/work/sales')
    expect(db.prepare('SELECT version_control FROM projects WHERE id = ?').get('p1')).toEqual({
      version_control: 0,
    })

    db.prepare(
      `INSERT INTO retrieve_snapshots (project_id, source_env_id, source_label, component_ids, files, finished_at)
       VALUES ('p1', NULL, 'Dev', '["ApexClass:Foo"]', '[]', '2026-01-01T00:00:00Z')`,
    ).run()
    db.prepare("DELETE FROM projects WHERE id = 'p1'").run()
    expect(db.prepare('SELECT count(*) AS n FROM retrieve_snapshots').get()).toEqual({ n: 0 })
  })

  it('upgrades a version-1 database and reads existing deployments back as org sources', async () => {
    const db = openTracked()
    migrate(db, MIGRATIONS.filter((m) => m.version === 1))
    expect(appliedVersions(db)).toEqual([1])
    const env = db.prepare(
      `INSERT INTO environments (id, username, label, org_type, position, mode, created_at)
       VALUES (?, ?, ?, 'sandbox', ?, 'cli', '2026-01-01T00:00:00Z')`,
    )
    env.run('src', 'dev@example.com', 'Dev', 0)
    env.run('tgt', 'qa@example.com', 'QA', 1)
    db.prepare(
      `INSERT INTO deployments (
        id, mode, name, source_env_id, target_env_id, source_username, target_username,
        source_label, target_label, target_org_type, status, selection_hash, created_at
      ) VALUES ('old', 'cli', 'Old', 'src', 'tgt', 'dev@example.com', 'qa@example.com',
        'Dev', 'QA', 'sandbox', 'succeeded', 'hash', '2026-01-01T00:00:00Z')`,
    ).run()

    const storage = new SqliteStorage({ db })
    expect(appliedVersions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(
      db
        .prepare(
          "SELECT source_kind, source_project_id, source_project_label FROM deployments WHERE id = 'old'",
        )
        .get(),
    ).toEqual({ source_kind: 'org', source_project_id: null, source_project_label: null })

    const deployment = await storage.deployments.get('old')
    expect(deployment?.source).toEqual({ kind: 'org' })
    expect(deployment?.name).toBe('Old')
    storage.close()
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

  describe('migration 4 (mcp_server)', () => {
    const T = '2026-01-01T00:00:00Z'
    const AGENT_TABLES = [
      'agent_access_levels',
      'agent_audit',
      'agent_jobs',
      'agent_origins',
      'agent_sessions',
      'agent_settings',
      'approval_counters',
      'approvals',
      'change_feed',
      'idempotency_keys',
      'mcp_token',
      'monitor_lease',
      'project_locks',
      'sample_job_cancellations',
    ]

    function seedDeployment(db: DatabaseSync): void {
      const env = db.prepare(
        `INSERT INTO environments (id, username, label, org_type, position, mode, created_at)
         VALUES (?, ?, ?, 'sandbox', ?, 'cli', ?)`,
      )
      env.run('src', 'dev@example.com', 'Dev', 0, T)
      env.run('tgt', 'qa@example.com', 'QA', 1, T)
      db.prepare(
        `INSERT INTO deployments (
          id, mode, name, source_env_id, target_env_id, source_username, target_username,
          source_label, target_label, target_org_type, status, selection_hash, created_at
        ) VALUES ('d1', 'cli', 'First', 'src', 'tgt', 'dev@example.com', 'qa@example.com',
          'Dev', 'QA', 'sandbox', 'draft', 'hash', ?)`,
      ).run(T)
    }

    function feedSeq(db: DatabaseSync, entity: string, entityId: string): number | undefined {
      const row = db
        .prepare('SELECT seq FROM change_feed WHERE entity = ? AND entity_id = ?')
        .get(entity, entityId) as { seq: number } | undefined
      return row ? Number(row.seq) : undefined
    }

    it('a new database applies every version and creates every agent table', () => {
      const db = openTracked()
      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [1, 2, 3, 4, 5, 6, 7, 8], version: 8 })
      expect(tableNames(db)).toEqual(expect.arrayContaining(AGENT_TABLES))
    })

    it('upgrades a version-3 database with existing rows intact', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS.filter((m) => m.version <= 3))
      seedDeployment(db)
      db.prepare(
        `INSERT INTO projects (id, mode, label, root, default_package_dir, version_control, created_at)
         VALUES ('p1', 'cli', 'Sales', '/work/sales', 'force-app', 1, ?)`,
      ).run(T)
      db.prepare("INSERT INTO settings (key, value) VALUES ('recentChangesWindowDays', '30')").run()

      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [4, 5, 6, 7, 8], version: 8 })
      expect(db.prepare("SELECT name, status FROM deployments WHERE id = 'd1'").get()).toEqual({
        name: 'First',
        status: 'draft',
      })
      expect(db.prepare("SELECT label, version_control FROM projects WHERE id = 'p1'").get()).toEqual({
        label: 'Sales',
        version_control: 1,
      })
      expect(db.prepare('SELECT value FROM settings').get()).toEqual({ value: '30' })
      // Existing rows are not back-filled into the feed; only later writes are.
      expect(db.prepare('SELECT count(*) AS n FROM change_feed').get()).toEqual({ n: 0 })
    })

    it('leaves Agent_Access, the HTTP_Transport, and Elicitation_Approval off', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      expect(
        db
          .prepare(
            'SELECT id, enabled, http_enabled, elicitation_approval, audit_retention_days FROM agent_settings',
          )
          .all(),
      ).toEqual([
        { id: 1, enabled: 0, http_enabled: 0, elicitation_approval: 0, audit_retention_days: 90 },
      ])
      expect(db.prepare('SELECT next_value FROM approval_counters').get()).toEqual({ next_value: 1 })
      expect(db.prepare('SELECT count(*) AS n FROM mcp_token').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) AS n FROM agent_access_levels').get()).toEqual({ n: 0 })
      const retention = db.prepare('UPDATE agent_settings SET audit_retention_days = ? WHERE id = 1')
      expect(() => retention.run(0)).toThrow(/CHECK constraint failed/)
      expect(() => retention.run(3651)).toThrow(/CHECK constraint failed/)
      retention.run(3650)
    })

    it('allows one pending approval per binding and checks audit argument JSON and size', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      const approval = db.prepare(
        `INSERT INTO approvals (id, kind, status, deployment_id, selection_hash, validation_id,
          target_environment_id, target_label, test_level, binding_hash, requested_at, expires_at)
         VALUES (?, 'deployment', ?, 'd1', 'hash', 'v1', 'tgt', 'QA', 'RunLocalTests', ?, ?, ?)`,
      )
      const binding = 'a'.repeat(64)
      approval.run('AP0001', 'pending', binding, T, T)
      expect(() => approval.run('AP0002', 'pending', binding, T, T)).toThrow(/UNIQUE constraint failed/)
      approval.run('AP0003', 'expired', binding, T, T)

      const audit = db.prepare(
        `INSERT INTO agent_audit (kind, at, outcome, arguments_json, summary)
         VALUES ('tool', ?, 'ok', ?, 'ok')`,
      )
      audit.run(T, JSON.stringify({ a: 'x'.repeat(4000) }))
      expect(() => audit.run(T, '{not json')).toThrow(/CHECK constraint failed/)
      expect(() => audit.run(T, JSON.stringify({ a: 'x'.repeat(4100) }))).toThrow(
        /CHECK constraint failed/,
      )
    })

    it('advances change_feed when a deployment row is updated', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seedDeployment(db)
      const afterInsert = feedSeq(db, 'deployment', 'd1')
      expect(afterInsert).toBeTypeOf('number')

      db.prepare("UPDATE deployments SET status = 'queued' WHERE id = 'd1'").run()
      const afterUpdate = feedSeq(db, 'deployment', 'd1')
      expect(afterUpdate).toBeGreaterThan(afterInsert!)
      expect(db.prepare("SELECT count(*) AS n FROM change_feed WHERE entity = 'deployment'").get()).toEqual({
        n: 1,
      })
    })

    it('feeds promotions and pipeline tables under their project', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      db.prepare(
        `INSERT INTO projects (id, mode, label, root, default_package_dir, created_at)
         VALUES ('p1', 'cli', 'Sales', '/work/sales', 'force-app', ?)`,
      ).run(T)
      db.prepare("INSERT INTO pipelines (id, project_id, created_at) VALUES ('pl1', 'p1', ?)").run(T)
      const afterPipeline = feedSeq(db, 'project', 'p1')!
      db.prepare(
        `INSERT INTO pipeline_stages (id, pipeline_id, position, environment_id, env_branch)
         VALUES ('s1', 'pl1', 0, 'dev', 'dev1')`,
      ).run()
      expect(feedSeq(db, 'project', 'p1')).toBeGreaterThan(afterPipeline)
      db.prepare(
        `INSERT INTO promotions (id, project_id, source_stage_id, dest_stage_id, branch, state, created_at)
         VALUES ('P0001', 'p1', 's1', 's2', 'promotion/P0001-int', 'created', ?)`,
      ).run(T)
      expect(feedSeq(db, 'promotion', 'p1:P0001')).toBeTypeOf('number')
    })
  })

  describe('migration 5 (pipeline_graph_and_org_tracking)', () => {
    const T = '2026-01-01T00:00:00Z'

    // R2.6: an existing linear pipeline upgrades to the graph `fromLinear` makes of it.
    it('upgrades version-4 linear pipelines to valid graphs equal to fromLinear', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS.filter((m) => m.version <= 4))
      const project = db.prepare(
        `INSERT INTO projects (id, mode, label, root, default_package_dir, created_at)
         VALUES (?, 'cli', ?, ?, 'force-app', ?)`,
      )
      const pipeline = db.prepare('INSERT INTO pipelines (id, project_id, created_at) VALUES (?, ?, ?)')
      const stage = db.prepare(
        `INSERT INTO pipeline_stages (id, pipeline_id, position, environment_id, env_branch)
         VALUES (?, ?, ?, ?, ?)`,
      )
      for (const p of ['p1', 'p2', 'p3']) {
        project.run(p, `Label ${p}`, `/work/${p}`, T)
        pipeline.run(`pl-${p}`, p, T)
      }
      // Multi-stage, with position gaps, inserted out of position order.
      stage.run('m-qa', 'pl-p1', 7, 'qa', 'qa')
      stage.run('m-dev', 'pl-p1', 0, 'dev', 'dev1')
      stage.run('m-prod', 'pl-p1', 12, 'prod', 'main')
      stage.run('m-int', 'pl-p1', 3, 'int', 'int')
      // Single stage.
      stage.run('s-prod', 'pl-p2', 0, 'prod', 'main')
      // Two stages.
      stage.run('t-prod', 'pl-p3', 5, 'prod', 'main')
      stage.run('t-dev', 'pl-p3', 2, 'dev', 'dev1')

      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [5, 6, 7, 8], version: 8 })

      const read = db.prepare(
        `SELECT id, position, destination_stage_id, stage_type FROM pipeline_stages
         WHERE pipeline_id = ? ORDER BY position`,
      )
      const expected: Record<string, string[]> = {
        'pl-p1': ['m-dev', 'm-int', 'm-qa', 'm-prod'],
        'pl-p2': ['s-prod'],
        'pl-p3': ['t-dev', 't-prod'],
      }
      for (const [pipelineId, ids] of Object.entries(expected)) {
        const rows = read.all(pipelineId) as {
          id: string
          position: number
          destination_stage_id: string | null
          stage_type: StageType
        }[]
        const graph: StageNode[] = rows.map((r) => ({
          id: r.id,
          position: Number(r.position),
          destinationStageId: r.destination_stage_id,
          stageType: r.stage_type,
        }))
        expect(graph.map((s) => s.id), pipelineId).toEqual(ids)
        expect(graph, pipelineId).toEqual(fromLinear(graph.map(({ id, position }) => ({ id, position }))))
        expect(validatePipelineGraph(graph), pipelineId).toEqual([])
      }
      expect(read.all('pl-p1').map((r) => (r as { stage_type: string }).stage_type)).toEqual([
        'build',
        'test',
        'test',
        'production',
      ])
      expect(read.all('pl-p2')).toEqual([
        { id: 's-prod', position: 0, destination_stage_id: null, stage_type: 'production' },
      ])
      expect(read.all('pl-p3')).toEqual([
        { id: 't-dev', position: 2, destination_stage_id: 't-prod', stage_type: 'build' },
        { id: 't-prod', position: 5, destination_stage_id: null, stage_type: 'production' },
      ])
    })

    it('creates the org tracking tables and allows one running sync per environment', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      expect(tableNames(db)).toEqual(
        expect.arrayContaining(['org_syncs', 'tracked_components', 'tracking_settings', 'tracking_sync_points']),
      )
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'org_syncs_one_active'").get(),
      ).toEqual({ name: 'org_syncs_one_active' })

      db.prepare(
        `INSERT INTO environments (id, username, label, org_type, position, mode, created_at)
         VALUES ('dev', 'dev@example.com', 'Dev', 'sandbox', 0, 'cli', ?)`,
      ).run(T)
      const sync = db.prepare(
        "INSERT INTO org_syncs (id, env_id, kind, status, started_at) VALUES (?, 'dev', 'manual', ?, ?)",
      )
      sync.run('o1', 'running', T)
      expect(() => sync.run('o2', 'running', T)).toThrow(/UNIQUE constraint failed/)
      sync.run('o3', 'succeeded', T)
    })
  })

  describe('migration 6 (org_lifecycle)', () => {
    const T = '2026-01-01T00:00:00Z'

    function insertOperation(
      db: DatabaseSync,
      id: string,
      opts: { mode?: string; targetKey?: string; status?: string; kind?: string } = {},
    ): void {
      db.prepare(
        `INSERT INTO org_operations (id, mode, kind, status, target_key, target_label, params_json, actor, started_at)
         VALUES (?, ?, ?, ?, ?, 'Scratch', '{}', 'user', ?)`,
      ).run(id, opts.mode ?? 'cli', opts.kind ?? 'push', opts.status ?? 'running', opts.targetKey ?? 'org:a', T)
    }

    it('upgrades a version-5 database and creates the org lifecycle tables and indexes', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS.filter((m) => m.version <= 5))
      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [6, 7, 8], version: 8 })
      expect(tableNames(db)).toEqual(
        expect.arrayContaining(['dev_hubs', 'managed_scratch_orgs', 'org_operations']),
      )
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'org_operations' ORDER BY name")
        .all()
        .map((r) => (r as { name: string }).name)
      expect(indexes).toEqual(expect.arrayContaining(['org_operations_one_active', 'org_operations_started']))
    })

    it('allows one active operation per (mode, target_key); final statuses do not block', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      insertOperation(db, 'op1', { status: 'pending' })
      expect(() => insertOperation(db, 'op2', { status: 'running' })).toThrow(/UNIQUE constraint failed/)
      // Another mode and another target are independent.
      insertOperation(db, 'op3', { mode: 'sample' })
      insertOperation(db, 'op4', { targetKey: 'org:b' })
      // Final rows never conflict.
      for (const [i, status] of ['succeeded', 'failed', 'canceled'].entries()) {
        insertOperation(db, `done${i}`, { status })
      }
      db.prepare("UPDATE org_operations SET status = 'succeeded', finished_at = ? WHERE id = 'op1'").run(T)
      insertOperation(db, 'op5')
      expect(() => insertOperation(db, 'op6', { status: 'bogus', targetKey: 'org:c' })).toThrow(
        /CHECK constraint failed/,
      )
      expect(() => insertOperation(db, 'op7', { kind: 'bogus', targetKey: 'org:d' })).toThrow(
        /CHECK constraint failed/,
      )
      expect(db.prepare("SELECT related_keys, poll_failures FROM org_operations WHERE id = 'op5'").get()).toEqual({
        related_keys: '[]',
        poll_failures: 0,
      })
    })

    it('keeps one Dev Hub per mode and managed scratch org usernames unique per mode', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      const hub = db.prepare('INSERT INTO dev_hubs (mode, username, designated_at) VALUES (?, ?, ?)')
      hub.run('cli', 'hub@example.com', T)
      hub.run('sample', 'hub@example.com', T)
      expect(() => hub.run('cli', 'other@example.com', T)).toThrow(/UNIQUE constraint failed/)
      expect(() => hub.run('remote', 'x@example.com', T)).toThrow(/CHECK constraint failed/)

      insertOperation(db, 'op1', { kind: 'scratch_create', status: 'succeeded' })
      const scratch = db.prepare(
        `INSERT INTO managed_scratch_orgs (id, mode, username, org_id, dev_hub_username, expiration_date, operation_id, created_at)
         VALUES (?, ?, ?, '00D000000000001', 'hub@example.com', '2026-01-08', ?, ?)`,
      )
      scratch.run('m1', 'cli', 'scratch@example.com', 'op1', T)
      expect(() => scratch.run('m2', 'cli', 'scratch@example.com', null, T)).toThrow(/UNIQUE constraint failed/)
      scratch.run('m3', 'sample', 'scratch@example.com', null, T)
      expect(() => scratch.run('m4', 'cli', 'other@example.com', 'missing', T)).toThrow(
        /FOREIGN KEY constraint failed/,
      )
    })

    it('feeds org_operations writes into the change feed', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      insertOperation(db, 'op1')
      const read = db.prepare("SELECT seq FROM change_feed WHERE entity = 'org_operation' AND entity_id = 'op1'")
      const afterInsert = Number((read.get() as { seq: number }).seq)
      db.prepare("UPDATE org_operations SET status = 'failed' WHERE id = 'op1'").run()
      expect(Number((read.get() as { seq: number }).seq)).toBeGreaterThan(afterInsert)
    })
  })

  // bulk-data-migration "Schema_Migration 6" ships as version 7.
  describe('migration 7 (data_migration)', () => {
    const T = '2026-01-01T00:00:00Z'

    function seed(db: DatabaseSync): void {
      const env = db.prepare(
        `INSERT INTO environments (id, username, label, org_type, position, mode, created_at)
         VALUES (?, ?, ?, 'sandbox', ?, 'cli', ?)`,
      )
      env.run('src', 'src@example.com', 'Source', 0, T)
      env.run('tgt', 'tgt@example.com', 'Target', 1, T)
      env.run('tgt2', 'tgt2@example.com', 'Target 2', 2, T)
    }

    function insertPlan(
      db: DatabaseSync,
      id: string,
      opts: { mode?: string; name?: string; source?: string; target?: string; deletedAt?: string | null } = {},
    ): void {
      const name = opts.name ?? id
      db.prepare(
        `INSERT INTO migration_plans (id, mode, name, name_key, source_env_id, target_env_id, plan_json, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, '{"objects":[],"options":{"skipMigrated":true}}', ?, ?, ?)`,
      ).run(
        id,
        opts.mode ?? 'cli',
        name,
        name.trim().toLowerCase(),
        opts.source ?? 'src',
        opts.target ?? 'tgt',
        T,
        T,
        opts.deletedAt ?? null,
      )
    }

    function insertRun(
      db: DatabaseSync,
      id: string,
      opts: { kind?: string; status?: string; target?: string; mode?: string } = {},
    ): void {
      db.prepare(
        `INSERT INTO migration_runs (id, mode, plan_id, kind, plan_snapshot_json, source_env_id, target_env_id,
           source_org_id, target_org_id, status, stage, actor, started_at)
         VALUES (?, ?, 'plan1', ?, '{}', 'src', ?, '00Dsrc', '00Dtgt', ?, 'prepare', 'user', ?)`,
      ).run(id, opts.mode ?? 'cli', opts.kind ?? 'run', opts.target ?? 'tgt', opts.status ?? 'running', T)
    }

    it('upgrades a version-6 database and creates the data migration tables and indexes', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS.filter((m) => m.version <= 6))
      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [7, 8], version: 8 })
      expect(tableNames(db)).toEqual(
        expect.arrayContaining([
          'data_comparisons',
          'id_map',
          'migration_plans',
          'migration_runs',
          'run_records',
          'run_steps',
        ]),
      )
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => (r as { name: string }).name)
      expect(indexes).toEqual(
        expect.arrayContaining(['migration_plans_name', 'migration_runs_one_active_per_target', 'id_map_target']),
      )
    })

    it('keeps live plan names unique per mode ignoring case and refuses the same environment', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seed(db)
      insertPlan(db, 'p1', { name: 'Seed' })
      expect(() => insertPlan(db, 'p2', { name: 'seed ' })).toThrow(/UNIQUE constraint failed/)
      insertPlan(db, 'p3', { name: 'Seed', mode: 'sample' })
      // A deleted plan frees its name (R1.7).
      db.prepare("UPDATE migration_plans SET deleted_at = ? WHERE id = 'p1'").run(T)
      insertPlan(db, 'p4', { name: 'SEED' })
      expect(() => insertPlan(db, 'p5', { source: 'tgt', target: 'tgt' })).toThrow(/CHECK constraint failed/)
      expect(() => insertPlan(db, 'p6', { target: 'missing' })).toThrow(/FOREIGN KEY constraint failed/)
    })

    it('allows one pending or running non-dry run per target environment', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seed(db)
      insertPlan(db, 'plan1')
      insertRun(db, 'r1', { status: 'pending' })
      expect(() => insertRun(db, 'r2', { kind: 'rollback' })).toThrow(/UNIQUE constraint failed/)
      // Dry runs, other targets, other modes, and final runs do not block (R13.5).
      insertRun(db, 'd1', { kind: 'dry_run' })
      insertRun(db, 'r3', { target: 'tgt2' })
      insertRun(db, 'r4', { mode: 'sample' })
      insertRun(db, 'r5', { status: 'succeeded' })
      db.prepare("UPDATE migration_runs SET status = 'failed' WHERE id = 'r1'").run()
      insertRun(db, 'r6', { kind: 'retry' })
      expect(() => insertRun(db, 'r7', { status: 'bogus', target: 'tgt2' })).toThrow(/CHECK constraint failed/)
    })

    it('keys id_map on the org pair, object, and source id and ties run ids to the origin', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      const put = db.prepare(
        `INSERT INTO id_map (mode, source_org_id, target_org_id, object, source_id, target_id, run_id, origin, created_at)
         VALUES ('cli', '00Dsrc', '00Dtgt', 'Account', ?, ?, ?, ?, ?)`,
      )
      put.run('001A', '001X', 'r1', 'run', T)
      expect(() => put.run('001A', '001Y', 'r2', 'run', T)).toThrow(/UNIQUE constraint failed/)
      put.run('001B', '001Z', null, 'comparison', T)
      expect(() => put.run('001C', '001W', null, 'run', T)).toThrow(/CHECK constraint failed/)
      expect(() => put.run('001D', '001V', 'r1', 'comparison', T)).toThrow(/CHECK constraint failed/)
    })

    it('feeds migration_runs, run_steps, and data_comparisons writes into the change feed', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      seed(db)
      insertPlan(db, 'plan1')
      insertRun(db, 'r1')
      const read = db.prepare("SELECT seq FROM change_feed WHERE entity = 'migration_run' AND entity_id = 'r1'")
      const afterInsert = Number((read.get() as { seq: number }).seq)
      db.prepare("INSERT INTO run_steps (id, run_id, seq, object, kind, status) VALUES ('s1', 'r1', 0, 'Account', 'export', 'pending')").run()
      const afterStep = Number((read.get() as { seq: number }).seq)
      expect(afterStep).toBeGreaterThan(afterInsert)
      expect(db.prepare("SELECT jobs_json, counts_json FROM run_steps WHERE id = 's1'").get()).toEqual({
        jobs_json: '[]',
        counts_json: '{}',
      })

      db.prepare(
        `INSERT INTO data_comparisons (id, mode, source_env_id, target_env_id, spec_json, status, stage, actor, started_at)
         VALUES ('c1', 'cli', 'src', 'tgt', '{"objects":[]}', 'pending', 'prepare', 'user', ?)`,
      ).run(T)
      expect(
        db.prepare("SELECT count(*) AS n FROM change_feed WHERE entity = 'data_comparison' AND entity_id = 'c1'").get(),
      ).toEqual({ n: 1 })
    })
  })

  describe('migration 8 (org_details)', () => {
    const T = '2026-01-01T00:00:00Z'

    function insertDetail(
      db: DatabaseSync,
      opts: { mode?: string; kind?: string; scope?: string; key?: string; payload?: string } = {},
    ): void {
      db.prepare(
        `INSERT INTO org_details (mode, kind, scope, key, payload, read_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        opts.mode ?? 'cli',
        opts.kind ?? 'object_list',
        opts.scope ?? 'dev@example.com',
        opts.key ?? '',
        opts.payload ?? '[]',
        T,
      )
    }

    it('upgrades a version-7 database and creates org_details with its scope index', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS.filter((m) => m.version <= 7))
      db.prepare("INSERT INTO settings (key, value) VALUES ('recentChangesWindowDays', '30')").run()
      expect(migrate(db, MIGRATIONS)).toEqual({ applied: [8], version: 8 })
      expect(tableNames(db)).toContain('org_details')
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'org_details_scope'").get(),
      ).toEqual({ name: 'org_details_scope' })
      expect(db.prepare('SELECT count(*) AS n FROM org_details').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT value FROM settings').get()).toEqual({ value: '30' })
    })

    it('keys rows on (mode, kind, scope, key) and checks mode and payload JSON', () => {
      const db = openTracked()
      migrate(db, MIGRATIONS)
      insertDetail(db)
      expect(() => insertDetail(db)).toThrow(/UNIQUE constraint failed/)
      // Any differing key part is a separate row.
      insertDetail(db, { mode: 'sample' })
      insertDetail(db, { kind: 'namespace_context' })
      insertDetail(db, { scope: 'qa@example.com' })
      insertDetail(db, { kind: 'object_describe', key: 'Account' })
      // Kinds are not checked in SQL, so a new kind needs no migration.
      insertDetail(db, { kind: 'future_kind' })
      expect(() => insertDetail(db, { mode: 'remote', scope: 'x' })).toThrow(/CHECK constraint failed/)
      expect(() => insertDetail(db, { scope: 'bad@example.com', payload: '{not json' })).toThrow(
        /CHECK constraint failed/,
      )
      expect(
        db
          .prepare(
            "SELECT stale_at, refreshing_until, last_error_at, last_error_kind, last_error_message FROM org_details WHERE mode = 'cli' AND kind = 'object_list' AND scope = 'dev@example.com'",
          )
          .get(),
      ).toEqual({
        stale_at: null,
        refreshing_until: null,
        last_error_at: null,
        last_error_kind: null,
        last_error_message: null,
      })
    })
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
    expect(() => migrate(db, MIGRATIONS)).toThrow(/newer version of OpenDeployer/)
    expect(appliedVersions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 99])
  })
})
