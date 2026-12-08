import { readFile } from 'node:fs/promises'
import { resolveProjectPath } from './path'

export type PackageDirectory = {
  /** Path relative to Project_Root, normalized with `/` separators. */
  path: string
  /** True for exactly one entry: the one `defaultPackageDir` points at. */
  default: boolean
}

export type ParsedSfdxProject = {
  packageDirectories: PackageDirectory[]
  /** The directory marked default; the first when none is marked (sf behaviour). */
  defaultPackageDir: PackageDirectory
  sourceApiVersion: string | null
}

export type ParseSfdxProjectResult =
  | { ok: true; project: ParsedSfdxProject }
  | { ok: false; reason: 'invalid_json' | 'no_package_directories' }

export type ReadSfdxProjectResult =
  | { ok: true; project: ParsedSfdxProject }
  | { ok: false; reason: 'missing' | 'invalid_json' | 'no_package_directories' }

export const SFDX_PROJECT_FILE = 'sfdx-project.json'

/** Normalizes a package directory path: `/` separators, no leading `./`, no trailing `/`. */
export function normalizePackagePath(input: string): string {
  let p = input.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  return p === '.' ? '' : p
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parses the file text. Returns a typed error rather than throwing for callers to map to R1.3. */
export function parseSfdxProject(text: string): ParseSfdxProjectResult {
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
  if (!isRecord(data) || !Array.isArray(data.packageDirectories)) {
    return { ok: false, reason: 'no_package_directories' }
  }

  const entries: { path: string; markedDefault: boolean }[] = []
  for (const entry of data.packageDirectories) {
    if (!isRecord(entry) || typeof entry.path !== 'string') continue
    const normalized = normalizePackagePath(entry.path)
    if (normalized === '') continue
    entries.push({ path: normalized, markedDefault: entry.default === true })
  }
  if (entries.length === 0) return { ok: false, reason: 'no_package_directories' }

  const markedIndex = entries.findIndex((e) => e.markedDefault)
  const defaultIndex = markedIndex === -1 ? 0 : markedIndex
  const packageDirectories = entries.map((e, i) => ({ path: e.path, default: i === defaultIndex }))
  const sourceApiVersion =
    typeof data.sourceApiVersion === 'string' && data.sourceApiVersion.trim() !== ''
      ? data.sourceApiVersion.trim()
      : null

  return {
    ok: true,
    project: {
      packageDirectories,
      defaultPackageDir: packageDirectories[defaultIndex],
      sourceApiVersion,
    },
  }
}

/** Reads and parses `<root>/sfdx-project.json` through resolveProjectPath. */
export async function readSfdxProject(root: string): Promise<ReadSfdxProjectResult> {
  let text: string
  try {
    const file = await resolveProjectPath(root, SFDX_PROJECT_FILE)
    text = await readFile(file, 'utf8')
  } catch {
    // Not present, not readable, a directory, or resolves outside the root:
    // in every case the folder has no readable sfdx-project.json (R1.3).
    return { ok: false, reason: 'missing' }
  }
  return parseSfdxProject(text)
}
