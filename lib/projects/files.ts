/**
 * File browsing for the Project_Page Files tab (R5).
 *
 * Every path is resolved with `resolveProjectPath`, then realpath'd, and must lie inside the
 * real path of one Package_Directory (R5.9). `listDir('')` lists the Package_Directories
 * themselves. Paths in results are relative to the Project_Root with `/` separators.
 *
 * Highlighting (the `html` field of a FileView) is added by the route through
 * `lib/projects/highlight.ts`; this module only reads and classifies.
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { componentIdToFiles, filePathToComponentId } from './component-map'
import { ProjectPathError, resolveProjectPath } from './path'
import type { LocalChange, LocalChangeClass } from './snapshot'
import { readSfdxProject, type PackageDirectory } from './sfdx-project'
import type { LocalProject } from './types'

/** Files above this size are not read for display (R5.8). */
export const MAX_VIEW_BYTES = 2 * 1024 * 1024
/** How many leading bytes `classifyContent` inspects for binary data (R5.8). */
export const SNIFF_BYTES = 8 * 1024
/** Default and maximum number of search results (R5.3). */
export const SEARCH_LIMIT = 200

export type FileEntry = {
  name: string
  /** Root-relative, `/` separators. */
  path: string
  kind: 'dir' | 'file'
  size?: number
  changeKind?: LocalChangeClass
}

export type ContentKind = 'text' | 'binary' | 'too_large'

export type SourceLanguage =
  | 'apex'
  | 'html'
  | 'javascript'
  | 'typescript'
  | 'css'
  | 'xml'
  | 'json'
  | 'yaml'
  | 'markdown'
  | 'text'

export type FileComponent = {
  type: string
  fullName: string
  displayName: string
  namespace: string | null
  /** Root-relative paths of every file of the component, sorted. */
  files: string[]
}

export type FileView = {
  path: string
  size: number
  kind: ContentKind
  language: SourceLanguage
  /** Highlighted HTML; filled in by the route (task: highlight.ts), never here. */
  html?: string
  /** The file text, only when `kind` is `text`. */
  text?: string
  changeKind?: LocalChangeClass
  component?: FileComponent
}

export type FilesErrorCode = 'not_a_project' | 'outside_package' | 'not_found' | 'not_a_directory' | 'not_a_file'

/** Rejection with a stable code the routes map to HTTP statuses. */
export class FilesError extends Error {
  constructor(
    readonly code: FilesErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'FilesError'
  }
}

export type FilesOptions = {
  /** Local_Changes of the project, used for change marks (R5.4). */
  changes?: readonly Pick<LocalChange, 'files'>[]
  /** Namespace-aware naming for `component`; defaults to the full name and no namespace. */
  nameOf?: (type: string, fullName: string) => { displayName: string; namespace: string | null }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * `too_large` above 2 MB; `binary` when the first 8 KB holds a NUL byte or is not valid
 * UTF-8; otherwise `text` (R5.8). `bytes` is the start of the file (or all of it) and `size`
 * the file's full size. A multi-byte sequence cut at the 8 KB boundary is not invalid.
 */
export function classifyContent(bytes: Buffer, size: number): ContentKind {
  if (size > MAX_VIEW_BYTES) return 'too_large'
  const head = bytes.subarray(0, SNIFF_BYTES)
  if (head.includes(0)) return 'binary'
  const truncated = head.length < bytes.length || head.length < size
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: truncated })
  } catch {
    return 'binary'
  }
  return 'text'
}

const EXTENSION_LANGUAGES: Record<string, SourceLanguage> = {
  '.cls': 'apex',
  '.trigger': 'apex',
  '.page': 'html',
  '.component': 'html',
  '.html': 'html',
  '.js': 'javascript',
  '.ts': 'typescript',
  '.css': 'css',
  '.xml': 'xml',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.md': 'markdown',
}

/** Source language from the file name (R5.5). Unknown extensions are plain text. */
export function languageForPath(filePath: string): SourceLanguage {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? ''
  const lower = base.toLowerCase()
  if (lower.endsWith('-meta.xml')) return 'xml'
  const ext = path.extname(lower)
  return Object.hasOwn(EXTENSION_LANGUAGES, ext) ? EXTENSION_LANGUAGES[ext] : 'text'
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function changeMarks(options: FilesOptions | undefined): Map<string, LocalChangeClass> {
  const marks = new Map<string, LocalChangeClass>()
  for (const change of options?.changes ?? []) {
    for (const file of change.files) marks.set(file.path.replace(/\\/g, '/'), file.class)
  }
  return marks
}

// ---------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------

type PackageRoot = { dir: PackageDirectory; real: string }

async function packageRoots(project: LocalProject): Promise<PackageRoot[]> {
  const parsed = await readSfdxProject(project.root)
  if (!parsed.ok) throw new FilesError('not_a_project', 'The project folder is not a Salesforce DX project.')
  const roots: PackageRoot[] = []
  for (const dir of parsed.project.packageDirectories) {
    try {
      const lexical = await resolveProjectPath(project.root, dir.path)
      roots.push({ dir, real: await realpath(lexical) })
    } catch {
      // A missing Package_Directory, or one that escapes the root, contains nothing.
    }
  }
  return roots
}

function containing(roots: readonly PackageRoot[], real: string): PackageRoot | null {
  // Prefer the deepest match when package directories nest.
  let best: PackageRoot | null = null
  for (const root of roots) {
    if (isWithin(root.real, real) && (!best || root.real.length > best.real.length)) best = root
  }
  return best
}

type Resolved = { rel: string; real: string; pkg: PackageRoot }

/** Resolves a root-relative path and requires its real path inside a Package_Directory (R5.9). */
async function resolveInPackage(project: LocalProject, roots: readonly PackageRoot[], rel: string): Promise<Resolved> {
  let lexical: string
  try {
    lexical = await resolveProjectPath(project.root, rel)
  } catch (error) {
    if (error instanceof ProjectPathError) throw new FilesError('outside_package', 'The path is outside the project.')
    throw error
  }
  let real: string
  try {
    real = await realpath(lexical)
  } catch (error) {
    if (isMissing(error)) throw new FilesError('not_found', 'The file was not found.')
    throw error
  }
  const pkg = containing(roots, real)
  if (!pkg) throw new FilesError('outside_package', 'The path is outside the package directories.')
  return { rel: toPosix(path.relative(path.resolve(project.root), lexical)), real, pkg }
}

/** Realpath of the deepest existing ancestor of `abs`, with the missing tail appended. */
async function realpathExisting(abs: string): Promise<string> {
  const missing: string[] = []
  let current = abs
  for (;;) {
    try {
      const real = await realpath(current)
      return missing.length === 0 ? real : path.join(real, ...missing.reverse())
    } catch (error) {
      if (!isMissing(error)) throw error
      const parent = path.dirname(current)
      if (parent === current) return abs
      missing.push(path.basename(current))
      current = parent
    }
  }
}

export type PackagePath = {
  /** Root-relative, `/` separators. */
  path: string
  /** Real path when the file exists; the lexical absolute path otherwise. */
  absolute: string
  exists: boolean
}

/**
 * Contains `relPath` in a Package_Directory whether or not it exists (R5.9), for the diff of a
 * deleted file. An existing path is judged by its real path; a missing one by the real path of
 * its deepest existing ancestor. Throws `FilesError` (`outside_package`, `not_a_project`).
 */
export async function resolvePackagePath(project: LocalProject, relPath: string): Promise<PackagePath> {
  const roots = await packageRoots(project)
  try {
    const found = await resolveInPackage(project, roots, relPath)
    return { path: found.rel, absolute: found.real, exists: true }
  } catch (error) {
    if (!(error instanceof FilesError) || error.code !== 'not_found') throw error
  }
  let lexical: string
  try {
    lexical = await resolveProjectPath(project.root, relPath)
  } catch (error) {
    if (error instanceof ProjectPathError) throw new FilesError('outside_package', 'The path is outside the project.')
    throw error
  }
  if (!containing(roots, await realpathExisting(lexical))) {
    throw new FilesError('outside_package', 'The path is outside the package directories.')
  }
  return { path: toPosix(path.relative(path.resolve(project.root), lexical)), absolute: lexical, exists: false }
}

/** Kind of a directory entry; symlinks count only when their target stays inside a package. */
async function entryKind(
  abs: string,
  entry: Dirent,
  roots: readonly PackageRoot[],
): Promise<{ kind: 'dir' | 'file'; real: string } | null> {
  if (entry.isDirectory()) return { kind: 'dir', real: abs }
  if (entry.isFile()) return { kind: 'file', real: abs }
  if (!entry.isSymbolicLink()) return null
  try {
    const real = await realpath(abs)
    if (!containing(roots, real)) return null
    const info = await stat(real)
    if (info.isDirectory()) return { kind: 'dir', real }
    if (info.isFile()) return { kind: 'file', real }
  } catch {
    // Dangling link.
  }
  return null
}

const byEntry = (a: FileEntry, b: FileEntry): number =>
  a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The entries of one folder (R5.1, R5.2), folders first, then by name. `relDir = ''` lists the
 * Package_Directories. Files of a Local_Change carry its `changeKind`; deleted files of the
 * folder are listed too so the tree can mark them (R5.4).
 */
export async function listDir(project: LocalProject, relDir: string, options?: FilesOptions): Promise<FileEntry[]> {
  const roots = await packageRoots(project)
  if (relDir === '' || relDir === '.' || relDir === '/') {
    return roots
      .map((r): FileEntry => ({ name: r.dir.path, path: r.dir.path, kind: 'dir' }))
      .sort(byEntry)
  }
  const dir = await resolveInPackage(project, roots, relDir)
  const info = await stat(dir.real)
  if (!info.isDirectory()) throw new FilesError('not_a_directory', 'The path is not a folder.')

  const marks = changeMarks(options)
  const entries: FileEntry[] = []
  for (const entry of await readdir(dir.real, { withFileTypes: true })) {
    const abs = path.join(dir.real, entry.name)
    const kind = await entryKind(abs, entry, roots)
    if (!kind) continue
    const rel = `${dir.rel}/${entry.name}`
    if (kind.kind === 'dir') {
      entries.push({ name: entry.name, path: rel, kind: 'dir' })
    } else {
      const size = (await stat(kind.real)).size
      const changeKind = marks.get(rel)
      entries.push({ name: entry.name, path: rel, kind: 'file', size, ...(changeKind ? { changeKind } : {}) })
    }
  }
  const present = new Set(entries.map((e) => e.path))
  for (const [file, cls] of marks) {
    if (cls !== 'deleted' || present.has(file)) continue
    const slash = file.lastIndexOf('/')
    if (slash > 0 && file.slice(0, slash) === dir.rel) {
      entries.push({ name: file.slice(slash + 1), path: file, kind: 'file', changeKind: 'deleted' })
    }
  }
  return entries.sort(byEntry)
}

/**
 * Up to `limit` file paths whose base name or root-relative path contains `query`, ignoring
 * case (R5.3). Walks the Package_Directories breadth-first and skips `node_modules` and
 * dot-folders.
 */
export async function searchFiles(project: LocalProject, query: string, limit = SEARCH_LIMIT): Promise<string[]> {
  const needle = query.trim().toLowerCase()
  const max = Math.max(0, Math.min(Math.floor(limit), SEARCH_LIMIT))
  if (needle === '' || max === 0) return []
  const roots = await packageRoots(project)
  const results: string[] = []
  const seenFiles = new Set<string>()
  const visited = new Set<string>()
  const queue: { real: string; rel: string }[] = roots.map((r) => ({ real: r.real, rel: r.dir.path }))

  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current.real)) continue
    visited.add(current.real)
    let entries: Dirent[]
    try {
      entries = await readdir(current.real, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = `${current.rel}/${entry.name}`
      const kind = await entryKind(path.join(current.real, entry.name), entry, roots)
      if (!kind) continue
      if (kind.kind === 'dir') {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        queue.push({ real: kind.real, rel })
      } else if (
        !seenFiles.has(rel) &&
        (entry.name.toLowerCase().includes(needle) || rel.toLowerCase().includes(needle))
      ) {
        seenFiles.add(rel)
        results.push(rel)
        if (results.length >= max) return results
      }
    }
  }
  return results
}

/**
 * Contents of one file for the Source_Viewer (R5.5, R5.6, R5.8). Large or binary files return
 * only size and kind. A file that belongs to a component carries the component's type, name,
 * and files (R5.6).
 */
export async function readFileView(project: LocalProject, relPath: string, options?: FilesOptions): Promise<FileView> {
  const roots = await packageRoots(project)
  const file = await resolveInPackage(project, roots, relPath)
  const info = await stat(file.real)
  if (!info.isFile()) throw new FilesError('not_a_file', 'The path is not a file.')

  const view: FileView = { path: file.rel, size: info.size, kind: 'too_large', language: languageForPath(file.rel) }
  if (info.size <= MAX_VIEW_BYTES) {
    const bytes = await readFile(file.real)
    view.size = bytes.length
    view.kind = classifyContent(bytes, bytes.length)
    if (view.kind === 'text') view.text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  }

  const changeKind = changeMarks(options).get(file.rel)
  if (changeKind) view.changeKind = changeKind

  const id = filePathToComponentId(toPosix(path.relative(file.pkg.real, file.real)))
  if (id) {
    const sep = id.indexOf(':')
    const type = id.slice(0, sep)
    const fullName = id.slice(sep + 1)
    const names = options?.nameOf?.(type, fullName) ?? { displayName: fullName, namespace: null }
    const files = await componentIdToFiles(
      project.root,
      roots.map((r) => r.dir),
      id,
    )
    view.component = { type, fullName, displayName: names.displayName, namespace: names.namespace, files }
  }
  return view
}
