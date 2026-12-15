/**
 * Migration_Workspace and Comparison_Workspace folders (design: Workspace).
 *
 * - Roots are `<dataDir>/migrations` and `<dataDir>/comparisons`. A workspace
 *   folder is named only from its Migration_Run or Data_Comparison UUID
 *   (R13.6, R15.17).
 * - `assertInWorkspace` resolves real paths, following symbolic links one
 *   segment at a time, and refuses anything outside the workspace folder.
 * - On Linux and macOS, folders get mode 0700 and files mode 0600. On Windows
 *   the Data_Directory is under the user profile and no ACL change is made
 *   (R13.7).
 * - At Final_Status a run keeps only `errors/`; a Dry_Run keeps nothing
 *   (R13.8, R6.5).
 * - The startup sweep deletes Error_Files and `run_records` older than 30 days
 *   and comparison folders older than 7 days (R13.9, R15.18). `run_records`
 *   are deleted through an injected `RetentionStore`.
 */

import { createWriteStream, type WriteStream } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readlink, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { getConfig } from '../config'

export const DIR_MODE = 0o700
export const FILE_MODE = 0o600

/** Error_Files and `run_records` older than this are deleted at startup (R13.9). */
export const RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Data_Comparison results older than this are deleted at startup (R15.18). */
export const COMPARISON_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** The subfolder of a Migration_Workspace that holds its Error_Files. */
export const ERRORS_DIR = 'errors'
/**
 * The subfolder of a Migration_Workspace that holds the lookup sidecars: per
 * object, the source ids of the In_Plan_Lookups that loaded records still
 * lack, so a Retry_Run can fill them (R9.2, R10.6). Sidecars hold Salesforce
 * ids only, never field values, and are kept and swept with the Error_Files.
 */
export const LOOKUPS_DIR = 'lookups'

/** Folders a Migration_Workspace keeps at Final_Status until the retention sweep (R13.8, R13.9). */
const KEPT_DIRS: readonly string[] = [ERRORS_DIR, LOOKUPS_DIR]

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_SYMLINKS = 40

export type WorkspaceKind = 'migration' | 'comparison'

/** A workspace folder. `dir` is `<root>/<id>`; nothing is created until `ensureWorkspace`. */
export type Workspace = {
  kind: WorkspaceKind
  id: string
  /** Absolute `<dataDir>/migrations` or `<dataDir>/comparisons`. */
  root: string
  /** Absolute `<root>/<id>`. */
  dir: string
}

/** Thrown when a workspace name or file path is not allowed (R13.6, R15.17). */
export class WorkspacePathError extends Error {
  readonly code = 'workspace_path' as const
  constructor(message: string) {
    super(message)
    this.name = 'WorkspacePathError'
  }
}

/** True when `name` can name a workspace folder: a run or comparison UUID. */
export function isWorkspaceName(name: unknown): name is string {
  return typeof name === 'string' && UUID_PATTERN.test(name)
}

/** True where folder and file modes are applied (Linux and macOS, not Windows). */
export function appliesFileModes(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

export function migrationsRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'migrations')
}

export function comparisonsRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'comparisons')
}

function workspace(kind: WorkspaceKind, root: string, id: string): Workspace {
  if (!isWorkspaceName(id)) {
    throw new WorkspacePathError(`A ${kind} workspace name must be a ${kind === 'migration' ? 'Migration_Run' : 'Data_Comparison'} id.`)
  }
  return { kind, id, root, dir: path.join(root, id) }
}

/** The Migration_Workspace `<dataDir>/migrations/<runId>`. Throws `WorkspacePathError` for a non-UUID id. */
export function migrationWorkspace(runId: string, dataDir: string = getConfig().dataDir): Workspace {
  return workspace('migration', migrationsRoot(dataDir), runId)
}

/** The Comparison_Workspace `<dataDir>/comparisons/<comparisonId>`. Throws `WorkspacePathError` for a non-UUID id. */
export function comparisonWorkspace(comparisonId: string, dataDir: string = getConfig().dataDir): Workspace {
  return workspace('comparison', comparisonsRoot(dataDir), comparisonId)
}

// ---------------------------------------------------------------------------
// Containment

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Strips the `\\?\` prefix that Windows link targets can carry. */
function stripNamespace(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  return p
}

function segments(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s !== '')
}

/**
 * The real path of `input` (absolute, or relative to `base`), resolving every
 * symbolic link one segment at a time. Segments that do not exist yet are
 * appended as given. On POSIX, `..` after a link goes to the link target's
 * parent, as the kernel does; on Windows, Node normalizes `..` before any file
 * system call, so the path is normalized first.
 */
async function realPathOf(base: string, input: string): Promise<string> {
  let raw = input
  if (process.platform === 'win32') raw = path.resolve(base, raw)
  else if (!path.isAbsolute(raw)) raw = `${base}${path.sep}${raw}`

  const parsed = path.parse(raw)
  let current = parsed.root
  let pending = segments(raw.slice(parsed.root.length))
  let links = 0
  while (pending.length > 0) {
    const segment = pending.shift() as string
    if (segment === '.') continue
    if (segment === '..') {
      current = path.dirname(current)
      continue
    }
    const next = path.join(current, segment)
    let info
    try {
      info = await lstat(next)
    } catch (error) {
      if (!isMissing(error)) throw error
      current = next
      continue
    }
    if (!info.isSymbolicLink()) {
      current = next
      continue
    }
    if (++links > MAX_SYMLINKS) throw new WorkspacePathError('The path has too many symbolic links.')
    let target = stripNamespace(await readlink(next))
    if (process.platform === 'win32') target = path.resolve(current, target)
    const targetParsed = path.parse(target)
    if (path.isAbsolute(target)) current = targetParsed.root
    pending = [...segments(target.slice(targetParsed.root.length)), ...pending]
  }
  return current
}

function isInside(parent: string, child: string, allowEqual: boolean): boolean {
  const relative = path.relative(parent, child)
  if (relative === '') return allowEqual
  return !path.isAbsolute(relative) && segments(relative)[0] !== '..'
}

function checkInput(p: unknown): string {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) {
    throw new WorkspacePathError('The file path is not valid.')
  }
  // A drive-relative path such as `C:file` resolves against that drive's current folder.
  if (process.platform === 'win32' && !path.isAbsolute(p) && path.parse(p).root !== '') {
    throw new WorkspacePathError('The file path is outside the workspace folder.')
  }
  return p
}

/**
 * Returns the real path of `p` when it is the workspace folder or inside it,
 * and throws `WorkspacePathError` otherwise. A relative `p` is taken from the
 * workspace folder. The workspace folder itself must resolve inside its root,
 * so a linked workspace folder is refused too (R13.6, R15.17).
 */
export async function assertInWorkspace(ws: Workspace, p: string): Promise<string> {
  const input = checkInput(p)
  if (!isWorkspaceName(ws.id) || path.basename(ws.dir) !== ws.id || path.dirname(path.resolve(ws.dir)) !== path.resolve(ws.root)) {
    throw new WorkspacePathError('The workspace folder is not valid.')
  }
  const root = await realPathOf(path.resolve(ws.root), path.resolve(ws.root))
  const dir = await realPathOf(root, ws.id)
  if (!isInside(root, dir, false)) throw new WorkspacePathError('The workspace folder is outside its root folder.')
  const resolved = await realPathOf(dir, input)
  if (!isInside(dir, resolved, true)) throw new WorkspacePathError('The file path is outside the workspace folder.')
  return resolved
}

/** `assertInWorkspace` for `<dir>/<...parts>`. */
export function workspacePath(ws: Workspace, ...parts: string[]): Promise<string> {
  return assertInWorkspace(ws, path.join(ws.dir, ...parts))
}

// ---------------------------------------------------------------------------
// Folders and files

async function makeDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  // `mkdir` applies the umask; set the mode exactly.
  if (appliesFileModes()) await chmod(dir, DIR_MODE)
}

/**
 * Creates the root, the workspace folder, and each `subdirs` folder with mode
 * 0700 on Linux and macOS (R13.7). Returns the workspace folder's real path.
 */
export async function ensureWorkspace(ws: Workspace, ...subdirs: string[]): Promise<string> {
  await makeDir(ws.root)
  await makeDir(ws.dir)
  for (const sub of subdirs) await makeDir(await workspacePath(ws, sub))
  return assertInWorkspace(ws, ws.dir)
}

/** Writes a workspace file with mode 0600 on Linux and macOS. Creates its parent folder. Returns its real path. */
export async function writeWorkspaceFile(ws: Workspace, relativePath: string, data: string | Uint8Array): Promise<string> {
  const file = await assertInWorkspace(ws, relativePath)
  await makeDir(path.dirname(file))
  // Recheck after creating folders, so a link created meanwhile is not followed.
  const checked = await assertInWorkspace(ws, file)
  await writeFile(checked, data, { mode: FILE_MODE })
  if (appliesFileModes()) await chmod(checked, FILE_MODE)
  return checked
}

/** Opens a write stream on a workspace file with mode 0600 on Linux and macOS. Creates its parent folder. */
export async function createWorkspaceWriteStream(
  ws: Workspace,
  relativePath: string,
  flags: 'w' | 'a' = 'w',
): Promise<{ path: string; stream: WriteStream }> {
  const file = await assertInWorkspace(ws, relativePath)
  await makeDir(path.dirname(file))
  const checked = await assertInWorkspace(ws, file)
  const stream = createWriteStream(checked, { flags, mode: FILE_MODE })
  await new Promise<void>((resolve, reject) => {
    stream.once('open', () => resolve())
    stream.once('error', reject)
  })
  if (appliesFileModes()) await chmod(checked, FILE_MODE)
  return { path: checked, stream }
}

/**
 * Sets 0700 on every folder and 0600 on every file in the workspace, for files
 * the Salesforce_CLI wrote (exports and bulk results). Links are not followed.
 * Does nothing on Windows.
 */
export async function restrictWorkspaceModes(ws: Workspace): Promise<void> {
  if (!appliesFileModes()) return
  const dir = await assertInWorkspace(ws, ws.dir)
  const walk = async (folder: string): Promise<void> => {
    await chmod(folder, DIR_MODE)
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) await chmod(full, FILE_MODE)
    }
  }
  try {
    await walk(dir)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

async function removePath(p: string): Promise<void> {
  // Windows can briefly report ENOTEMPTY/EBUSY while files are still being released; retry.
  await rm(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/** Deletes the whole workspace folder. A missing folder is ignored. */
export async function removeWorkspace(ws: Workspace): Promise<void> {
  const dir = await assertInWorkspace(ws, ws.dir)
  await removePath(dir)
}

/**
 * Cleanup when a Migration_Run reaches a Final_Status. A run keeps only its
 * Error_Files in `errors/` and its id-only lookup sidecars in `lookups/`, and
 * deletes its exported, transformed, pending, and result files (R13.8); Rollback data is in the Local_Database and is not
 * touched. A Dry_Run deletes its whole workspace (R6.5).
 */
export async function cleanupAtFinalStatus(ws: Workspace, options: { dryRun: boolean }): Promise<void> {
  if (ws.kind !== 'migration') throw new WorkspacePathError('Only a Migration_Workspace has a Final_Status cleanup.')
  if (options.dryRun) {
    await removeWorkspace(ws)
    return
  }
  const dir = await assertInWorkspace(ws, ws.dir)
  let entries
  try {
    entries = await readdir(dir)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  for (const name of entries) {
    if (KEPT_DIRS.includes(name)) continue
    await removePath(path.join(dir, name))
  }
}

// ---------------------------------------------------------------------------
// Startup retention sweep

/** Deletes Rollback data and, optionally, comparison rows. Wired to the storage repositories. */
export type RetentionStore = {
  /** Deletes `run_records` rows recorded before `cutoff`. Returns the number deleted. */
  deleteRunRecordsBefore(cutoff: Date): Promise<number> | number
  /** Deletes Data_Comparison results finished before `cutoff`. Returns the number deleted. */
  deleteComparisonsBefore?(cutoff: Date): Promise<number> | number
}

export type SweepOptions = {
  dataDir?: string
  store: RetentionStore
  /** Milliseconds since the epoch. Defaults to `Date.now()`. */
  now?: number
  /** Failures that do not stop the sweep. */
  warn?: (message: string, error?: unknown) => void
}

export type SweepResult = {
  /** Real paths of deleted Error_Files. */
  removedErrorFiles: string[]
  /** Real paths of deleted lookup sidecars (`lookups/`), swept with the Error_Files. */
  removedLookupFiles: string[]
  /** Ids of Migration_Workspaces deleted because they had nothing left. */
  removedMigrationWorkspaces: string[]
  /** Ids of deleted Comparison_Workspaces. */
  removedComparisonWorkspaces: string[]
  runRecordsDeleted: number
  comparisonsDeleted: number
}

async function listWorkspaceFolders(root: string): Promise<{ id: string; mtimeMs: number }[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const folders: { id: string; mtimeMs: number }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isWorkspaceName(entry.name)) continue
    try {
      folders.push({ id: entry.name, mtimeMs: (await stat(path.join(root, entry.name))).mtimeMs })
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  return folders
}

async function removeIfEmpty(dir: string): Promise<boolean> {
  try {
    await rmdir(dir)
    return true
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || isMissing(error)) return false
    throw error
  }
}

/**
 * Runs once when the OpenDeploy server starts. Deletes Error_Files older than
 * 30 days, Migration_Workspaces left empty and older than 30 days, `run_records`
 * older than 30 days (R13.9), and Comparison_Workspaces and comparison results
 * older than 7 days (R15.18). A failure on one folder is passed to `warn`.
 */
export async function sweepWorkspaces(options: SweepOptions): Promise<SweepResult> {
  const dataDir = options.dataDir ?? getConfig().dataDir
  const now = options.now ?? Date.now()
  const warn = options.warn ?? (() => undefined)
  const runCutoff = now - RUN_RETENTION_MS
  const comparisonCutoff = now - COMPARISON_RETENTION_MS
  const result: SweepResult = {
    removedErrorFiles: [],
    removedLookupFiles: [],
    removedMigrationWorkspaces: [],
    removedComparisonWorkspaces: [],
    runRecordsDeleted: 0,
    comparisonsDeleted: 0,
  }

  for (const folder of await listWorkspaceFolders(migrationsRoot(dataDir))) {
    const ws = migrationWorkspace(folder.id, dataDir)
    try {
      let emptied = false
      for (const [sub, removed] of [
        [ERRORS_DIR, result.removedErrorFiles],
        [LOOKUPS_DIR, result.removedLookupFiles],
      ] as const) {
        const subDir = await workspacePath(ws, sub)
        let names: string[] = []
        try {
          names = await readdir(subDir)
        } catch (error) {
          if (!isMissing(error)) throw error
        }
        for (const name of names) {
          const file = await workspacePath(ws, sub, name)
          const info = await lstat(file)
          if (!info.isFile() || info.mtimeMs >= runCutoff) continue
          await rm(file, { force: true })
          removed.push(file)
        }
        if (names.length > 0 && (await removeIfEmpty(subDir))) emptied = true
      }
      // Every kept file expired: the run is older than 30 days and its folder can go once empty.
      if (emptied || folder.mtimeMs < runCutoff) {
        if (await removeIfEmpty(await assertInWorkspace(ws, ws.dir))) result.removedMigrationWorkspaces.push(folder.id)
      }
    } catch (error) {
      warn(`Could not apply retention to the migration workspace ${ws.dir}.`, error)
    }
  }

  try {
    result.runRecordsDeleted = await options.store.deleteRunRecordsBefore(new Date(runCutoff))
  } catch (error) {
    warn('Could not delete Rollback data older than 30 days.', error)
  }

  for (const folder of await listWorkspaceFolders(comparisonsRoot(dataDir))) {
    if (folder.mtimeMs >= comparisonCutoff) continue
    const ws = comparisonWorkspace(folder.id, dataDir)
    try {
      await removeWorkspace(ws)
      result.removedComparisonWorkspaces.push(folder.id)
    } catch (error) {
      warn(`Could not delete the comparison workspace ${ws.dir}.`, error)
    }
  }

  if (options.store.deleteComparisonsBefore) {
    try {
      result.comparisonsDeleted = await options.store.deleteComparisonsBefore(new Date(comparisonCutoff))
    } catch (error) {
      warn('Could not delete Data_Comparison results older than 7 days.', error)
    }
  }

  return result
}
