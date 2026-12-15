/**
 * Server startup, run once per server start from `instrumentation.ts` in the
 * Node.js runtime (design key decision 5).
 *
 * 1. Load and validate the OPENDEPLOY_* configuration (Req 3.5).
 * 2. Create the Data_Directory (Req 1.7).
 * 3. Open storage, which creates the Local_Database and applies pending
 *    migrations (Req 2.2–2.5).
 * 4. Remove staging folders older than 24 hours that belong to no running
 *    deployment (Req 15.5). Then apply the data migration retention periods:
 *    Error_Files and Rollback data older than 30 days, Comparison_Workspaces
 *    older than 7 days (bulk-data-migration R13.9, R15.18). A failure here is
 *    logged and does not stop the server.
 * 5. Prune stale promotion worktrees, then resume every promotion left in the
 *    middle of a step (`pruneAtStartup` and `resumeAll`, R14, R15). A failure
 *    here is logged and does not stop the server.
 * 6. Start the LeaseKeeper (`ownerKind: 'web'`). While this process owns the
 *    Monitor_Lease it runs the Job_Monitor, which resumes tracking stored job
 *    ids (Req 10.10, R4.3 to R4.8).
 *
 *    Then start the agent background services (`startAgentBackground`): the
 *    approval and Agent_Job sweeps as lease-owner duties, the audit retention
 *    sweep at start and every 24 h (R23.6), and the change detector. A
 *    failure here is logged and does not stop the server.
 *
 * 7. Start the auto-validate loop (R18). It fetches and records offers only for
 *    stages that have auto-validate on, never validates or deploys by itself,
 *    and a failure to start it is logged and does not stop the server.
 *
 * In `sample` mode, seed the sample Git repository (R16); it never runs in `cli`
 * mode, and a failure is logged and does not stop the server.
 *
 * Any failure in steps 1–3 or 6 stops the server. `registerNodeServer` logs a
 * message naming the cause (the invalid variable, the failed migration, or the
 * too-new database) and exits the process with code 1. Exiting is used rather
 * than rethrowing because a rejected `register()` is not guaranteed to stop
 * `next start`: Next.js reports it as a failed instrumentation hook, and
 * depending on the version the server can keep listening and fail each request.
 * A failure to delete one stale staging folder is logged and does not stop
 * the server.
 */

import { mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { startAgentBackground, type AgentBackground } from '../mcp/background'
import { ConfigError, getConfig, type AppConfig } from './config'
import { sweepWorkspaces, type SweepResult } from './data-migration/workspace'
import { startLeaseKeeper, type LeaseKeeper } from './deployments/monitor-lease'
import { createAutoValidatePoller, startAutoValidateLoop, type AutoValidateLoop, type AutoValidatePoller } from './pipeline/auto-validate'
import { createPromotionRunner } from './pipeline/promotion-runner'
import { seedSampleGit, type SampleSeedResult } from './pipeline/sample'
import { createWorktreeManager } from './pipeline/worktree'
import { isStagingName, removeStagingProject, selectStaleFolders, stagingRoot } from './salesforce/staging'
import { DatabaseTooNewError, getStorage, MigrationFailedError, type Storage } from './storage'

export type StartupDeps = {
  loadConfig?: () => AppConfig
  openStorage?: () => Storage
  /**
   * Starts the LeaseKeeper, which runs the Job_Monitor only while this process
   * owns the Monitor_Lease (R4.3 to R4.8). Defaults to the process-wide keeper
   * with `ownerKind: 'web'`. A rejection stops the server.
   */
  startLease?: (storage: Storage) => Promise<LeaseKeeper>
  /**
   * Starts the auto-validate loop (R18). It only fetches and records offers, and
   * does nothing unless a stage has auto-validate on. Defaults to the shared loop.
   */
  startAutoValidate?: (storage: Storage) => AutoValidateLoop
  /** Prunes stale promotion worktrees. Defaults to the worktree manager's `pruneAtStartup`. */
  pruneWorktrees?: (storage: Storage, config: AppConfig) => Promise<void>
  /** Resumes interrupted promotions. Defaults to the Promotion_Runner's `resumeAll`. */
  resumePromotions?: (storage: Storage, config: AppConfig) => Promise<void>
  /**
   * Starts the agent background services (approval and job sweeps while the
   * lease is owned, the audit retention sweep, the change detector; R23.6).
   * Defaults to `startAgentBackground`. A failure only warns.
   */
  startBackground?: (lease: LeaseKeeper, storage: Storage, config: AppConfig) => Promise<AgentBackground>
  /**
   * The data migration retention sweep: Error_Files and Rollback data older
   * than 30 days, and Comparison_Workspaces older than 7 days (bulk-data-migration
   * R13.9, R15.18). Defaults to `sweepMigrationRetention`. A failure only warns.
   */
  sweepMigrations?: (storage: Storage, config: AppConfig, now: number) => Promise<SweepResult>
  /** Seeds the sample-mode Git repository (R16). Defaults to `seedSampleGit`, which only acts in `sample` mode. */
  seedSample?: (storage: Storage, config: AppConfig) => Promise<SampleSeedResult | null>
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Warnings that do not stop the server. */
  warn?: (message: string, error?: unknown) => void
}

export type StartupResult = {
  config: AppConfig
  storage: Storage
  /** The Monitor_Lease keeper; the Job_Monitor runs while `lease.isOwner`. */
  lease: LeaseKeeper
  /** The agent background services, or null when they could not start. */
  background: AgentBackground | null
  /** The auto-validate loop, or null when it could not start. */
  autoValidate: AutoValidateLoop | null
  /** The sample-mode Git seeding outcome, or null when it was not attempted or threw. */
  sampleGit: SampleSeedResult | null
  /** Names of the staging folders deleted at startup. */
  removedStagingFolders: string[]
  /** What the data migration retention sweep deleted, or null when it threw. */
  migrationSweep: SweepResult | null
}

/**
 * Runs the data migration retention sweep over the Data_Directory, deleting
 * `run_records` of runs that finished before the 30-day cutoff (R13.9), and
 * Comparison_Workspaces and the `data_comparisons` rows of comparisons that
 * finished before the 7-day cutoff (R15.18). A comparison a copy_missing run
 * references keeps its row, so the run history keeps its link.
 */
export function sweepMigrationRetention(
  storage: Storage,
  config: AppConfig,
  now: number,
  warn: (message: string, error?: unknown) => void = () => undefined,
): Promise<SweepResult> {
  return sweepWorkspaces({
    dataDir: config.dataDir,
    now,
    warn,
    store: {
      deleteRunRecordsBefore: (cutoff) => storage.runRecords.deleteForRunsFinishedBefore(cutoff.toISOString()),
      deleteComparisonsBefore: (cutoff) => storage.dataComparisons.deleteFinishedBefore(cutoff.toISOString()),
    },
  })
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/** Staging folders (UUID-named directories) with their modification times. Empty when `staging` is missing. */
async function listStagingFolders(root: string): Promise<{ name: string; mtimeMs: number }[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const folders: { name: string; mtimeMs: number }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isStagingName(entry.name)) continue
    try {
      const info = await stat(path.join(root, entry.name))
      folders.push({ name: entry.name, mtimeMs: info.mtimeMs })
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  return folders
}

/** Deletes stale staging folders that no running deployment uses (Req 15.5). Returns the deleted names. */
export async function cleanStaleStaging(
  dataDir: string,
  storage: Storage,
  now: number,
  warn: (message: string, error?: unknown) => void = () => undefined,
): Promise<string[]> {
  const root = stagingRoot(dataDir)
  const folders = await listStagingFolders(root)
  if (folders.length === 0) return []
  const runningIds = new Set((await storage.deployments.listRunning()).map((deployment) => deployment.id))
  const removed: string[] = []
  for (const name of selectStaleFolders(folders, runningIds, now)) {
    try {
      await removeStagingProject(root, name)
      removed.push(name)
    } catch (error) {
      warn(`Could not delete the stale staging folder ${path.join(root, name)}.`, error)
    }
  }
  return removed
}

/** Runs every startup step. Throws the named error of the first step that fails. */
export async function startServer(deps: StartupDeps = {}): Promise<StartupResult> {
  const loadConfig = deps.loadConfig ?? getConfig
  const openStorage = deps.openStorage ?? getStorage
  const startLease = deps.startLease ?? ((s: Storage) => startLeaseKeeper({ ownerKind: 'web', storage: () => s }))
  const now = deps.now ?? Date.now
  const warn = deps.warn ?? ((message, error) => console.warn(`[opendeploy] ${message}`, error ?? ''))

  const prune =
    deps.pruneWorktrees ??
    ((s: Storage, c: AppConfig) => createWorktreeManager({ storage: () => s, dataDir: () => c.dataDir, warn }).pruneAtStartup())
  const resume =
    deps.resumePromotions ??
    ((s: Storage, c: AppConfig) =>
      createPromotionRunner({
        storage: () => s,
        worktrees: () => createWorktreeManager({ storage: () => s, dataDir: () => c.dataDir, warn }),
        warn,
      }).resumeAll())

  const config = loadConfig()
  await mkdir(config.dataDir, { recursive: true })
  const storage = openStorage()
  const removedStagingFolders = await cleanStaleStaging(config.dataDir, storage, now(), warn).catch((error) => {
    warn('Could not clean the staging folder.', error)
    return [] as string[]
  })
  // Before the lease starts the MigrationExecutor, so no run is writing to the folders being swept.
  const sweep = deps.sweepMigrations ?? ((s: Storage, c: AppConfig, at: number) => sweepMigrationRetention(s, c, at, warn))
  const migrationSweep = await sweep(storage, config, now()).catch((error) => {
    warn('Could not apply the data migration retention periods.', error)
    return null
  })
  // Prune first so only worktrees of live promotions remain, then resume those promotions.
  await prune(storage, config).catch((error) => warn('Could not prune promotion worktrees.', error))
  await resume(storage, config).catch((error) => warn('Could not resume promotions.', error))
  // Sample mode only: seed the sample repository, its Remote, Pipeline, and stories (R16.1-R16.3).
  const seed =
    deps.seedSample ??
    ((s: Storage, c: AppConfig) =>
      seedSampleGit({ storage: () => s, mode: () => c.orgSource, dataDir: () => c.dataDir }))
  const sampleGit = await seed(storage, config).catch((error) => {
    warn('Could not seed the sample version control repository.', error)
    return null
  })
  if (sampleGit?.status === 'failed') warn(`Could not seed the sample version control repository. ${sampleGit.message}`)
  const lease = await startLease(storage)
  const startBackground =
    deps.startBackground ??
    ((l: LeaseKeeper, s: Storage, c: AppConfig) => startAgentBackground({ keeper: l, storage: s, mode: () => c.orgSource }))
  const background = await startBackground(lease, storage, config).catch((error) => {
    warn('Could not start the agent background services.', error)
    return null
  })
  let autoValidate: AutoValidateLoop | null = null
  let shared: AutoValidatePoller | undefined
  try {
    autoValidate = deps.startAutoValidate
      ? deps.startAutoValidate(storage)
      : startAutoValidateLoop({ poller: () => (shared ??= createAutoValidatePoller({ storage: () => storage, warn })) })
  } catch (error) {
    warn('Could not start auto-validate.', error)
  }
  return { config, storage, lease, background, autoValidate, sampleGit, removedStagingFolders, migrationSweep }
}

/** A one-line message naming why the server could not start. */
export function formatStartupError(error: unknown): string {
  const prefix = 'OpenDeployer could not start.'
  if (error instanceof ConfigError) {
    return `${prefix} ${error.name}: invalid environment variable ${error.variable}. ${error.message}`
  }
  if (error instanceof MigrationFailedError) {
    return `${prefix} ${error.name}: migration ${error.version} (${error.migrationName}) failed. ${error.message}`
  }
  if (error instanceof DatabaseTooNewError) {
    return `${prefix} ${error.name}: ${error.message}`
  }
  if (error instanceof Error) {
    return `${prefix} ${error.name}: ${error.message}`
  }
  return `${prefix} ${String(error)}`
}

export type RegisterDeps = StartupDeps & {
  logError?: (message: string) => void
  exit?: (code: number) => never | void
}

/**
 * The Node.js `register()` body: runs startup and, on failure, logs the named
 * error and exits the process with code 1 so `next start` and `next dev` stop.
 */
export async function registerNodeServer(deps: RegisterDeps = {}): Promise<StartupResult | null> {
  const logError = deps.logError ?? ((message) => console.error(message))
  const exit = deps.exit ?? ((code: number) => process.exit(code))
  try {
    return await startServer(deps)
  } catch (error) {
    logError(formatStartupError(error))
    exit(1)
    return null
  }
}
