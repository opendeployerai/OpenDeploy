import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ConfigError, parseConfig, resetConfigForTests } from './config'
import { stopJobMonitor } from './deployments/job-monitor'
import { stopAutoValidateLoop } from './pipeline/auto-validate'
import { STALE_AFTER_MS, stagingRoot } from './salesforce/staging'
import { startServer, formatStartupError, registerNodeServer } from './startup'
import { DATABASE_FILE_NAME, resetStorageForTests } from './storage'
import { MemoryStorage } from './storage/memory'
import { DatabaseTooNewError, MigrationFailedError, openDatabase } from './storage/sqlite/migrate'

const ENV_KEYS = ['OPENDEPLOY_DATA_DIR', 'OPENDEPLOY_DATABASE', 'OPENDEPLOY_ORG_SOURCE'] as const
const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

let tmp: string
let dataDir: string

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-startup-'))
  // A folder that does not exist yet, two levels deep.
  dataDir = path.join(tmp, 'nested', 'data')
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  delete process.env.OPENDEPLOY_DATABASE
  resetConfigForTests()
  resetStorageForTests()
})

afterEach(async () => {
  stopJobMonitor()
  stopAutoValidateLoop()
  resetStorageForTests()
  resetConfigForTests()
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key]
    else process.env[key] = previousEnv[key]
  }
  await rm(tmp, { recursive: true, force: true })
})

// Sample seeding is covered by lib/pipeline/sample.test.ts; these tests skip it.
const quiet = { warn: () => undefined, seedSample: async () => null }

describe('startServer', () => {
  it('creates the Data_Directory and the database, and starts the Job_Monitor (Req 1.7, 2.2, 10.10)', async () => {
    expect(existsSync(dataDir)).toBe(false)

    const result = await startServer(quiet)

    expect(existsSync(dataDir)).toBe(true)
    expect(existsSync(path.join(dataDir, DATABASE_FILE_NAME))).toBe(true)
    expect(await result.storage.environments.list()).toEqual([])
    expect(result.monitor.running).toBe(true)
  })

  it('removes stale staging folders but keeps running deployments and fresh folders (Req 15.5)', async () => {
    const now = Date.parse('2026-05-04T12:00:00.000Z')
    const storage = new MemoryStorage({ now: () => new Date(now) })
    const env = (alias: string, label: string) =>
      storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
    const source = await env('sample-dev', 'Dev')
    const target = await env('sample-qa', 'QA')
    const running = await storage.deployments.create({
      mode: 'sample',
      name: 'Release',
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'hash',
    })
    await storage.deployments.queue(running.id)
    await storage.deployments.markRunning(running.id, new Date(now).toISOString())

    const root = stagingRoot(dataDir)
    const stale = randomUUID()
    const fresh = randomUUID()
    const notStaging = 'keep-me'
    const old = new Date(now - STALE_AFTER_MS - 60_000)
    for (const name of [stale, fresh, running.id, notStaging]) await mkdir(path.join(root, name), { recursive: true })
    for (const name of [stale, running.id, notStaging]) await utimes(path.join(root, name), old, old)
    const recent = new Date(now - 60_000)
    await utimes(path.join(root, fresh), recent, recent)

    let monitorStarted = 0
    const result = await startServer({
      ...quiet,
      openStorage: () => storage,
      now: () => now,
      startMonitor: () => {
        monitorStarted += 1
        return { start() {}, stop() {}, tick: async () => {}, running: true }
      },
    })

    expect(result.removedStagingFolders).toEqual([stale])
    expect(existsSync(path.join(root, stale))).toBe(false)
    expect(existsSync(path.join(root, fresh))).toBe(true)
    expect(existsSync(path.join(root, running.id))).toBe(true)
    expect(existsSync(path.join(root, notStaging))).toBe(true)
    expect(monitorStarted).toBe(1)
  })

  it('starts the auto-validate loop, and a failure to start it only warns', async () => {
    const result = await startServer(quiet)
    expect(result.autoValidate?.running).toBe(true)

    const warnings: string[] = []
    const failed = await startServer({
      warn: (message) => void warnings.push(message),
      startAutoValidate: () => {
        throw new Error('no timer')
      },
    })
    expect(failed.autoValidate).toBeNull()
    expect(warnings).toEqual(['Could not start auto-validate.'])
  })

  it('prunes worktrees, then resumes promotions, before the Job_Monitor starts; a failure in either only warns', async () => {
    const order: string[] = []
    const warnings: string[] = []
    await startServer({
      warn: (message) => void warnings.push(message),
      pruneWorktrees: async () => void order.push('prune'),
      resumePromotions: async () => void order.push('resume'),
      startMonitor: () => {
        order.push('monitor')
        return { start() {}, stop() {}, tick: async () => {}, running: true }
      },
    })
    expect(order).toEqual(['prune', 'resume', 'monitor'])

    const result = await startServer({
      warn: (message) => void warnings.push(message),
      pruneWorktrees: async () => {
        throw new Error('prune broke')
      },
      resumePromotions: async () => {
        throw new Error('resume broke')
      },
    })
    expect(result.monitor.running).toBe(true)
    expect(warnings).toEqual(['Could not prune promotion worktrees.', 'Could not resume promotions.'])
  })

  it('throws a ConfigError naming the variable and does not create anything (Req 3.5)', async () => {
    process.env.OPENDEPLOY_DATABASE = 'postgres'
    resetConfigForTests()

    const error = await startServer(quiet).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).variable).toBe('OPENDEPLOY_DATABASE')
    expect(existsSync(dataDir)).toBe(false)
    const message = formatStartupError(error)
    expect(message).toContain('ConfigError')
    expect(message).toContain('OPENDEPLOY_DATABASE')
    expect(message).toContain('only "sqlite" is supported')
  })

  it('throws a MigrationFailedError naming the migration and does not start the Job_Monitor (Req 2.4)', async () => {
    // A table the first migration creates already exists, so migration 1 fails.
    await mkdir(dataDir, { recursive: true })
    const db = openDatabase(path.join(dataDir, DATABASE_FILE_NAME))
    db.exec('CREATE TABLE environments (id TEXT)')
    db.close()

    let monitorStarted = false
    const error = await startServer({
      ...quiet,
      startMonitor: () => {
        monitorStarted = true
        throw new Error('should not start')
      },
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(MigrationFailedError)
    expect((error as MigrationFailedError).version).toBe(1)
    expect(monitorStarted).toBe(false)
    const message = formatStartupError(error)
    expect(message).toContain('MigrationFailedError')
    expect(message).toContain(`migration 1 (${(error as MigrationFailedError).migrationName}) failed`)
  })

  it('throws a DatabaseTooNewError when the database is newer than this build (Req 2.5)', async () => {
    await mkdir(dataDir, { recursive: true })
    const db = openDatabase(path.join(dataDir, DATABASE_FILE_NAME))
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)')
    db.exec("INSERT INTO schema_migrations VALUES (9999, 'future', '2030-01-01T00:00:00.000Z')")
    db.close()

    const error = await startServer(quiet).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(DatabaseTooNewError)
    expect(formatStartupError(error)).toContain('created by a newer version')
  })
})

describe('registerNodeServer', () => {
  it('logs the named error and exits with code 1 on failure', async () => {
    const logged: string[] = []
    const exits: number[] = []

    const result = await registerNodeServer({
      ...quiet,
      loadConfig: () => parseConfig({ OPENDEPLOY_ORG_SOURCE: 'remote' }),
      logError: (message) => logged.push(message),
      exit: (code) => {
        exits.push(code)
      },
    })

    expect(result).toBeNull()
    expect(exits).toEqual([1])
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('OpenDeploy could not start.')
    expect(logged[0]).toContain('OPENDEPLOY_ORG_SOURCE')
  })

  it('does not exit when startup succeeds', async () => {
    const exits: number[] = []
    const result = await registerNodeServer({ ...quiet, exit: (code) => void exits.push(code) })

    expect(result?.monitor.running).toBe(true)
    expect(exits).toEqual([])
  })
})
