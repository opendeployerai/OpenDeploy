/**
 * Baseline and current text of one file for the Source_Viewer diff (R4.3, R5.7).
 *
 * With Version_Control on, the baseline is the file at HEAD (`git show HEAD:<path>`). With it
 * off, the baseline is the Retrieve_Snapshot. The snapshot stores one sha256 per file, not the
 * contents, so its baseline text is known only when the file is unchanged (same hash) or did not
 * exist at the retrieve. A changed file's snapshot baseline is reported as `unavailable`.
 *
 * The path must lie in a Package_Directory (R5.9); a deleted file is contained through its
 * deepest existing folder.
 */
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { readFileAtHead, type RepoError, type RepoResult } from '@/lib/git/repo'
import { getStorage, type Storage } from '@/lib/storage'
import {
  classifyContent,
  FilesError,
  languageForPath,
  MAX_VIEW_BYTES,
  resolvePackagePath,
  type SourceLanguage,
} from './files'
import type { LocalChangeClass } from './snapshot'
import type { LocalProject } from './types'

/** One side of the diff. `text` is set only for `state: 'text'`. */
export type DiffSide =
  | { state: 'text'; text: string }
  /** The file does not exist on this side. */
  | { state: 'absent' }
  | { state: 'binary'; size: number }
  | { state: 'too_large'; size: number }
  /** The baseline holds only a hash, and it differs from the current file. */
  | { state: 'unavailable'; message: string }

export type FileDiffBaseline =
  | { kind: 'retrieve_snapshot'; sourceLabel: string; finishedAt: string }
  | { kind: 'git_head' }

export type FileDiff = {
  path: string
  language: SourceLanguage
  baseline: FileDiffBaseline
  before: DiffSide
  after: DiffSide
  /** Absent when the file is unchanged. */
  changeKind?: LocalChangeClass
}

export type FileDiffResult =
  | { ok: true; diff: FileDiff }
  /** Version_Control off and no Retrieve_Snapshot yet. */
  | { ok: false; reason: 'no_baseline'; message: string }
  | { ok: false; reason: 'git_error'; error: RepoError }

export const SNAPSHOT_CONTENT_UNAVAILABLE =
  'The retrieve snapshot records a hash of each file, not its contents, so the earlier version cannot be shown.'

export type FileDiffDeps = {
  storage?: () => Storage
  readAtHead?: (root: string, file: string) => Promise<RepoResult<string | null>>
}

const stripBom = (text: string): string => text.replace(/^\uFEFF/, '')

function sideOfBytes(bytes: Buffer): DiffSide {
  const kind = classifyContent(bytes, bytes.length)
  if (kind === 'text') return { state: 'text', text: stripBom(bytes.toString('utf8')) }
  return { state: kind, size: bytes.length }
}

/** Git output arrives as decoded text; NUL marks binary content (R5.8). */
function sideOfGitText(text: string): DiffSide {
  const size = Buffer.byteLength(text, 'utf8')
  if (size > MAX_VIEW_BYTES) return { state: 'too_large', size }
  if (text.includes('\0')) return { state: 'binary', size }
  return { state: 'text', text: stripBom(text) }
}

/** Equal text on both sides. Binary or large sides cannot be compared here, so they count as different. */
function sameSide(a: DiffSide, b: DiffSide): boolean {
  return a.state === 'text' && b.state === 'text' && a.text === b.text
}

function changeKindOf(before: DiffSide, after: DiffSide): LocalChangeClass | undefined {
  if (before.state === 'absent' && after.state === 'absent') return undefined
  if (before.state === 'absent') return 'added'
  if (after.state === 'absent') return 'deleted'
  return sameSide(before, after) ? undefined : 'modified'
}

/** The diff of one root-relative file against the project's baseline. Throws `FilesError` for bad paths. */
export async function readFileDiff(project: LocalProject, relPath: string, deps: FileDiffDeps = {}): Promise<FileDiffResult> {
  const storage = deps.storage ?? getStorage
  const readAtHead = deps.readAtHead ?? readFileAtHead
  const file = await resolvePackagePath(project, relPath)

  // Large files are not read for display, only hashed when a snapshot needs it.
  let size = 0
  let currentBytes: Buffer | null = null
  if (file.exists) {
    const info = await stat(file.absolute)
    if (!info.isFile()) throw new FilesError('not_a_file', 'The path is not a file.')
    size = info.size
    if (size <= MAX_VIEW_BYTES) currentBytes = await readFile(file.absolute)
  }
  const after: DiffSide = !file.exists
    ? { state: 'absent' }
    : currentBytes === null
      ? { state: 'too_large', size }
      : sideOfBytes(currentBytes)
  const language = languageForPath(file.path)

  if (project.versionControl) {
    const head = await readAtHead(project.root, file.path)
    if (!head.ok) return { ok: false, reason: 'git_error', error: head.error }
    const before: DiffSide = head.value === null ? { state: 'absent' } : sideOfGitText(head.value)
    if (before.state === 'absent' && after.state === 'absent') throw new FilesError('not_found', 'The file was not found.')
    const changeKind = changeKindOf(before, after)
    return {
      ok: true,
      diff: { path: file.path, language, baseline: { kind: 'git_head' }, before, after, ...(changeKind ? { changeKind } : {}) },
    }
  }

  const snapshot = await storage().retrieveSnapshots.get(project.id)
  if (!snapshot) {
    return { ok: false, reason: 'no_baseline', message: 'There is no baseline to compare against yet. Retrieve from an org to record one.' }
  }
  const baseline: FileDiffBaseline = {
    kind: 'retrieve_snapshot',
    sourceLabel: snapshot.sourceLabel,
    finishedAt: snapshot.finishedAt,
  }
  const recorded = snapshot.files.find((f) => f.path === file.path)
  let before: DiffSide
  let changeKind: LocalChangeClass | undefined
  if (!recorded) {
    if (!file.exists) throw new FilesError('not_found', 'The file was not found.')
    before = { state: 'absent' }
    changeKind = 'added'
  } else if (!file.exists) {
    before = { state: 'unavailable', message: SNAPSHOT_CONTENT_UNAVAILABLE }
    changeKind = 'deleted'
  } else {
    const hashed = currentBytes ?? (await readFile(file.absolute))
    const same = createHash('sha256').update(hashed).digest('hex') === recorded.sha256
    before = same ? after : { state: 'unavailable', message: SNAPSHOT_CONTENT_UNAVAILABLE }
    changeKind = same ? undefined : 'modified'
  }
  return {
    ok: true,
    diff: { path: file.path, language, baseline, before, after, ...(changeKind ? { changeKind } : {}) },
  }
}
