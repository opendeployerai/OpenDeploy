import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { stopAgentBackground } from '../mcp/background'
import { resetProcessChangeDetector } from '../mcp/subscriptions'
import { ConfigError, parseConfig, resetConfigForTests } from './config'
import { stopJobMonitor } from './deployments/job-monitor'
import { stopLeaseKeeper, type LeaseKeeper } from './deployments/monitor-lease'
import { stopAutoValidateLoop } from './pipeline/auto-validate'
import { STALE_AFTER_MS, stagingRoot } from './salesforce/staging'
import { startServer, formatStartupError, registerNodeServer, sweepMigrationRetention } from './startup'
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
  stopAgentBackground()
  resetProcessChangeDetector()
  await stopLeaseKeeper()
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

const fakeLease: LeaseKeeper = {
  ownerId: 'fake',
  isOwner: true,
  start: async () => undefined,
  release: async () => undefined,
  whileOwner: () => () => undefined,
}

describe('startServer', () => {
  it('creates the Data_Directory and the database, and takes the Monitor_Lease (Req 1.7, 2.2, 10.10, R4.3)', async () => {
    expect(existsSync(dataDir)).toBe(false)

    const result = await startServer(quiet)

    expect(existsSync(dataDir)).toBe(true)
    expect(existsSync(path.join(dataDir, DATABASE_FILE_NAME))).toBe(true)
    expect(await result.storage.environments.list()).toEqual([])
    expect(result.lease.isOwner).toBe(true)
    expect(await result.storage.monitorLease.get()).toMatchObject({ ownerId: result.lease.ownerId, ownerKind: 'web' })
  })

  it('stops the server when the lease cannot be taken', async () => {
    const error = await startServer({
      ...quiet,
      startLease: async () => {
        throw new Error('database unreachable')
      },
    }).catch((e: unknown) => e)
    expect((error as Error).message).toBe('database unreachable')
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
      startLease: async () => {
        monitorStarted += 1
        return fakeLease
      },
    })

    expect(result.removedStagingFolders).toEqual([stale])
    expect(existsSync(path.join(root, stale))).toBe(false)
    expect(existsSync(path.join(root, fresh))).toBe(true)
    expect(existsSync(path.join(root, running.id))).toBe(true)
    expect(existsSync(path.join(root, notStaging))).toBe(true)
    expect(monitorStarted).toBe(1)
  })

  it('starts the agent background services with the lease and storage, and a failure only warns (R23.6)', async () => {
    const calls: { lease: LeaseKeeper; storage: unknown }[] = []
    const result = await startServer({
      ...quiet,
      startLease: async () => fakeLease,
      startBackground: async (lease, storage) => {
        calls.push({ lease, storage })
        return { initialRetention: Promise.resolve(), stop: () => undefined }
      },
    })
    expect(calls).toEqual([{ lease: fakeLease, storage: result.storage }])
    expect(result.background).not.toBeNull()

    const warnings: string[] = []
    const failed = await startServer({
      ...quiet,
      warn: (message) => void warnings.push(message),
      startBackground: async () => {
        throw new Error('no timers')
      },
    })
    expect(failed.background).toBeNull()
    expect(warnings).toEqual(['Could not start the agent background services.'])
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
      startLease: async () => {
        order.push('monitor')
        return fakeLease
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
    expect(result.lease.isOwner).toBe(true)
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
      startLease: async () => {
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

describe('sweepMigrationRetention', () => {
  it('deletes comparison rows that finished more than 7 days ago (R15.18)', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000
    let clock = Date.parse('2025-01-01T00:00:00.000Z')
    const storage = new MemoryStorage({ now: () => new Date(clock) })
    const env = (label: string) =>
      storage.environments.create({ label, username: `${label}@example.com`, mode: 'cli', alias: null, orgType: 'sandbox', instanceUrl: null })
    const input = { mode: 'cli' as const, planId: null, sourceEnvId: (await env('Dev')).id, targetEnvId: (await env('QA')).id, spec: { objects: [] }, actor: 'user' as const }
    const old = await storage.dataComparisons.create(input)
    await storage.dataComparisons.update(old.id, { status: 'succeeded' })
    const active = await storage.dataComparisons.create(input)
    clock += 6 * DAY_MS
    const recent = await storage.dataComparisons.create(input)
    await storage.dataComparisons.update(recent.id, { status: 'failed' })

    const result = await sweepMigrationRetention(storage, parseConfig({ OPENDEPLOY_DATA_DIR: dataDir }), clock + 2 * DAY_MS)

    expect(result.comparisonsDeleted).toBe(1)
    expect(await storage.dataComparisons.get(old.id)).toBeNull()
    expect((await storage.dataComparisons.list('cli')).map((c) => c.id).sort()).toEqual([active.id, recent.id].sort())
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
    expect(logged[0]).toContain('OpenDeployer could not start.')
    expect(logged[0]).toContain('OPENDEPLOY_ORG_SOURCE')
  })

  it('does not exit when startup succeeds', async () => {
    const exits: number[] = []
    const result = await registerNodeServer({ ...quiet, exit: (code) => void exits.push(code) })

    expect(result?.lease.isOwner).toBe(true)
    expect(exits).toEqual([])
  })
})
