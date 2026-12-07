/**
 * Server startup, run once per server start from `instrumentation.ts` in the
 * Node.js runtime (design key decision 5).
 *
 * 1. Load and validate the OPENDEPLOY_* configuration (Req 3.5).
 * 2. Create the Data_Directory (Req 1.7).
 * 3. Open storage, which creates the Local_Database and applies pending
 *    migrations (Req 2.2–2.5).
 * 4. Remove staging folders older than 24 hours that belong to no running
 *    deployment (Req 15.5).
 * 5. Start the Job_Monitor, which resumes tracking stored job ids (Req 10.10).
 *
 * Any failure in steps 1–3 or 5 stops the server. `registerNodeServer` logs a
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

import { ConfigError, getConfig, type AppConfig } from './config'
import { startJobMonitor, type JobMonitor } from './deployments/job-monitor'
import { isStagingName, removeStagingProject, selectStaleFolders, stagingRoot } from './salesforce/staging'
import { DatabaseTooNewError, getStorage, MigrationFailedError, type Storage } from './storage'

export type StartupDeps = {
  loadConfig?: () => AppConfig
  openStorage?: () => Storage
  startMonitor?: () => JobMonitor
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Warnings that do not stop the server. */
  warn?: (message: string, error?: unknown) => void
}

export type StartupResult = {
  config: AppConfig
  storage: Storage
  monitor: JobMonitor
  /** Names of the staging folders deleted at startup. */
  removedStagingFolders: string[]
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
  const startMonitor = deps.startMonitor ?? (() => startJobMonitor())
  const now = deps.now ?? Date.now
  const warn = deps.warn ?? ((message, error) => console.warn(`[opendeploy] ${message}`, error ?? ''))

  const config = loadConfig()
  await mkdir(config.dataDir, { recursive: true })
  const storage = openStorage()
  const removedStagingFolders = await cleanStaleStaging(config.dataDir, storage, now(), warn).catch((error) => {
    warn('Could not clean the staging folder.', error)
    return [] as string[]
  })
  const monitor = startMonitor()
  return { config, storage, monitor, removedStagingFolders }
}

/** A one-line message naming why the server could not start. */
export function formatStartupError(error: unknown): string {
  const prefix = 'OpenDeploy could not start.'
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
