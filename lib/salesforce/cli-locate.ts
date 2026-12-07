/**
 * Finds the Salesforce CLI so the CLI_Runner can spawn it without a shell
 * (design key decision 7, Req 4.1, 4.8).
 *
 * On Windows `sf` is a `.cmd` (or `.ps1`) shim that Node refuses to spawn
 * without a shell, so shims are resolved to the CLI's JavaScript entry point
 * and run with the current Node executable:
 * - npm installs:            `<shim dir>/node_modules/@salesforce/cli/bin/run.js`
 * - the Salesforce installer: `<shim dir>/../client/bin/run.js`
 *
 * `OPENDEPLOY_SF_PATH` overrides discovery. The result is cached per process.
 */

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { getConfig } from '@/lib/config'

/** How to start the CLI: `spawn(executable, [...prefixArgs, ...commandArgs])`. */
export type SfLocation = {
  executable: string
  prefixArgs: string[]
}

export type LocateOptions = {
  /** OPENDEPLOY_SF_PATH; null to search PATH. */
  sfPath: string | null
  /** The PATH environment variable. */
  pathEnv: string | undefined
  platform: NodeJS.Platform
  /** Node executable used to run JavaScript entry points. */
  nodePath: string
  /** Returns true when a regular file exists at the path. Injectable for tests. */
  isFile?: (file: string) => boolean
}

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const SHIM_EXTENSIONS = new Set(['.cmd', '.ps1', '.bat'])

function defaultIsFile(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile()
  } catch {
    return false
  }
}

/** Entry points to try for a shim, in order. */
export function shimEntryCandidates(shimPath: string): string[] {
  const dir = path.dirname(shimPath)
  return [
    path.join(/*turbopackIgnore: true*/ dir, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js'),
    path.join(/*turbopackIgnore: true*/ dir, '..', 'client', 'bin', 'run.js'),
  ]
}

/** Turns a found file into a spawnable location, or null when a shim has no entry point. */
function toLocation(file: string, options: LocateOptions, isFile: (f: string) => boolean): SfLocation | null {
  const ext = path.extname(file).toLowerCase()
  if (JS_EXTENSIONS.has(ext)) {
    return { executable: options.nodePath, prefixArgs: [path.resolve(/*turbopackIgnore: true*/ file)] }
  }
  if (SHIM_EXTENSIONS.has(ext) || (options.platform === 'win32' && ext === '')) {
    for (const candidate of shimEntryCandidates(file)) {
      if (isFile(candidate)) return { executable: options.nodePath, prefixArgs: [path.resolve(/*turbopackIgnore: true*/ candidate)] }
    }
    // A Windows shim cannot be spawned without a shell, and an extensionless
    // file on Windows is not executable.
    if (options.platform === 'win32') return null
  }
  // A native executable (sf.exe) or a Unix script with a shebang.
  return { executable: path.resolve(/*turbopackIgnore: true*/ file), prefixArgs: [] }
}

/** Candidate file names for `sf` in one PATH directory. */
function pathCandidates(dir: string, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return ['sf.cmd', 'sf.ps1', 'sf.exe'].map((name) => path.join(/*turbopackIgnore: true*/ dir, name))
  }
  return [path.join(/*turbopackIgnore: true*/ dir, 'sf')]
}

/** Pure discovery. Returns null when the CLI cannot be found (Req 4.8). */
export function locateSf(options: LocateOptions): SfLocation | null {
  const isFile = options.isFile ?? defaultIsFile

  if (options.sfPath !== null) {
    if (!isFile(options.sfPath)) return null
    return toLocation(options.sfPath, options, isFile)
  }

  const delimiter = options.platform === 'win32' ? ';' : ':'
  const dirs = (options.pathEnv ?? '')
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir !== '')

  for (const dir of dirs) {
    for (const candidate of pathCandidates(dir, options.platform)) {
      if (!isFile(candidate)) continue
      const location = toLocation(candidate, options, isFile)
      if (location) return location
    }
  }
  return null
}

let cached: SfLocation | null | undefined

/** The process-wide CLI location, discovered once. Null when the CLI is not installed. */
export function getSfLocation(): SfLocation | null {
  if (cached === undefined) {
    cached = locateSf({
      sfPath: getConfig().sfPath,
      pathEnv: process.env.PATH ?? process.env.Path,
      platform: process.platform,
      nodePath: process.execPath,
    })
  }
  return cached
}

/** Test helper: forget the cached location so the next lookup searches again. */
export function resetSfLocationForTests(): void {
  cached = undefined
}
