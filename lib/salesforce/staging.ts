import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Staging folders older than this are removed at startup (Req 15.5). */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** The minimal Salesforce DX project file written into every Staging_Project. */
export const SFDX_PROJECT_JSON = {
  packageDirectories: [{ path: 'force-app', default: true }],
  sourceApiVersion: '62.0',
} as const

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Thrown when a staging folder name or resolved path is not allowed (Req 15.2, 15.3). */
export class StagingPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StagingPathError'
  }
}

export function isStagingName(name: string): boolean {
  return UUID_PATTERN.test(name)
}

/** `<dataDir>/staging`, where every Staging_Project lives (Req 15.1). */
export function stagingRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'staging')
}

/**
 * Resolves a Staging_Project folder inside `root`. The name must be a UUID (a deployment id or a
 * generated one), and the result must sit strictly inside `root`. Throws `StagingPathError` otherwise.
 */
export function resolveStagingPath(root: string, name: string): string {
  if (typeof name !== 'string' || !isStagingName(name)) {
    throw new StagingPathError('Staging folder names must be a deployment id or a generated UUID.')
  }
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, name)
  const relative = path.relative(resolvedRoot, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new StagingPathError('Staging folder path is outside the staging folder.')
  }
  return resolved
}

/**
 * Creates `<root>/<name>` with a minimal `sfdx-project.json` and every package directory it
 * declares, and returns its path. Current Salesforce CLI versions fail a retrieve when a declared
 * package directory is missing.
 */
export async function createStagingProject(root: string, name: string): Promise<string> {
  const dir = resolveStagingPath(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'sfdx-project.json'), JSON.stringify(SFDX_PROJECT_JSON), 'utf8')
  for (const pkg of SFDX_PROJECT_JSON.packageDirectories) {
    await mkdir(path.join(dir, pkg.path), { recursive: true })
  }
  return dir
}

/** Deletes `<root>/<name>` and everything in it. Missing folders are ignored. */
export async function removeStagingProject(root: string, name: string): Promise<void> {
  const dir = resolveStagingPath(root, name)
  // Windows can briefly report ENOTEMPTY/EBUSY while files are still being released; retry.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/** Names of folders older than 24 hours that belong to no running deployment (Req 15.5). */
export function selectStaleFolders(
  folders: { name: string; mtimeMs: number }[],
  runningIds: Set<string>,
  now: number,
): string[] {
  return folders
    .filter((folder) => now - folder.mtimeMs > STALE_AFTER_MS && !runningIds.has(folder.name))
    .map((folder) => folder.name)
}
