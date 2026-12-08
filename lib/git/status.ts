/**
 * Pure parser (and test serializer) for `git status --porcelain=v2 -z --branch`
 * output (R9.2, R9.5). No git is spawned here; `lib/git/repo.ts#readStatus`
 * runs the command through the Git_Runner and hands the stdout to
 * `parseStatusV2`.
 *
 * Grammar (git-status(1), "Porcelain Format Version 2"). With `-z` every header
 * and entry is NUL-terminated, and a rename/copy entry carries its original
 * path as a second NUL-terminated field:
 *
 *   # branch.oid <commit> | (initial)
 *   # branch.head <branch> | (detached)
 *   # branch.upstream <upstream>
 *   # branch.ab +<ahead> -<behind>
 *   1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
 *   2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
 *   u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
 *   ? <path>
 *   ! <path>
 */

/** Status letters git uses for the index (X) and worktree (Y) sides. `' '` is git's `.` (unchanged). */
export type StatusCode = ' ' | 'M' | 'T' | 'A' | 'D' | 'R' | 'C' | 'U' | '?' | '!'

export type FileStatus = {
  /** Relative to the Project_Root with `/` separators, exactly as git reports it. */
  path: string
  /** Staged side (X). */
  index: StatusCode
  /** Unstaged side (Y). */
  worktree: StatusCode
  kind: 'tracked' | 'untracked' | 'ignored'
  /** Original path for a rename or copy (`2` entries) only. */
  origPath?: string
}

export type WorkingTreeStatus = {
  /** Current branch name (also set on an unborn branch); null when HEAD is detached. */
  currentBranch: string | null
  upstream: string | null
  ahead: number
  behind: number
  /** false on an unborn branch (`# branch.oid (initial)`, R9.5). */
  hasCommits: boolean
  /** Tracked entries with a staged change (index code is not `' '`), sorted by path. */
  staged: FileStatus[]
  /**
   * Tracked entries with an unstaged change (worktree code is not `' '`) plus
   * every unmerged (`u`) entry, sorted by path. An entry changed on both sides
   * appears in both `staged` and `changed` with the same codes.
   */
  changed: FileStatus[]
  /** Untracked files (`?` entries), sorted by path. */
  untracked: FileStatus[]
}

export type RenderStatusOptions = {
  /** Paths to emit as `!` (ignored) entries. The parser drops these. */
  ignored?: string[]
  /** Head commit oid to emit when `hasCommits` is true. */
  headOid?: string
}

const ZERO_OID = '0000000000000000000000000000000000000000'
const PLACEHOLDER_OID = '1111111111111111111111111111111111111111'

/** Unmerged XY pairs per git-status(1); these only ever appear on `u` entries. */
const UNMERGED_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

export function isUnmerged(file: Pick<FileStatus, 'index' | 'worktree'>): boolean {
  return UNMERGED_PAIRS.has(`${file.index}${file.worktree}`)
}

function toCode(ch: string): StatusCode {
  switch (ch) {
    case '.':
      return ' '
    case 'M':
    case 'T':
    case 'A':
    case 'D':
    case 'R':
    case 'C':
    case 'U':
    case '?':
    case '!':
      return ch
    default:
      // Unknown letters from a future git: treat as a plain modification.
      return 'M'
  }
}

function fromCode(code: StatusCode): string {
  return code === ' ' ? '.' : code
}

/** Splits off the first `count` space-separated fields; the remainder (which may contain spaces) is returned last. */
function splitFields(line: string, count: number): string[] | null {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < count; i++) {
    const sp = line.indexOf(' ', start)
    if (sp < 0) return null
    out.push(line.slice(start, sp))
    start = sp + 1
  }
  out.push(line.slice(start))
  return out
}

const byPath = (a: FileStatus, b: FileStatus): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/** Parses `git status --porcelain=v2 -z --branch` stdout into a Working_Tree_Status. */
export function parseStatusV2(text: string): WorkingTreeStatus {
  const status: WorkingTreeStatus = {
    currentBranch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: true,
    staged: [],
    changed: [],
    untracked: [],
  }

  const records = text.split('\0')
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec === '') continue

    if (rec.startsWith('# ')) {
      const header = rec.slice(2)
      const sp = header.indexOf(' ')
      const key = sp < 0 ? header : header.slice(0, sp)
      const value = sp < 0 ? '' : header.slice(sp + 1)
      if (key === 'branch.oid') {
        status.hasCommits = value !== '(initial)'
      } else if (key === 'branch.head') {
        status.currentBranch = value === '(detached)' ? null : value
      } else if (key === 'branch.upstream') {
        status.upstream = value
      } else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value)
        if (m) {
          status.ahead = Number(m[1])
          status.behind = Number(m[2])
        }
      }
      // Other headers (e.g. `# stash <n>`) are not part of the model.
      continue
    }

    const type = rec[0]
    if (type === '1' || type === '2') {
      const fields = splitFields(rec, type === '1' ? 8 : 9)
      if (!fields || fields[1].length !== 2) continue
      const xy = fields[1]
      const file: FileStatus = {
        path: fields[fields.length - 1],
        index: toCode(xy[0]),
        worktree: toCode(xy[1]),
        kind: 'tracked',
      }
      if (type === '2') {
        // The original path is the next NUL-terminated record.
        i++
        file.origPath = records[i] ?? ''
      }
      if (file.index !== ' ') status.staged.push({ ...file })
      if (file.worktree !== ' ') status.changed.push({ ...file })
    } else if (type === 'u') {
      const fields = splitFields(rec, 10)
      if (!fields || fields[1].length !== 2) continue
      const xy = fields[1]
      status.changed.push({
        path: fields[10],
        index: toCode(xy[0]),
        worktree: toCode(xy[1]),
        kind: 'tracked',
      })
    } else if (type === '?' && rec[1] === ' ') {
      status.untracked.push({ path: rec.slice(2), index: '?', worktree: '?', kind: 'untracked' })
    }
    // `!` (ignored) entries and anything unrecognized are dropped.
  }

  status.staged.sort(byPath)
  status.changed.sort(byPath)
  status.untracked.sort(byPath)
  if (status.upstream === null) {
    status.ahead = 0
    status.behind = 0
  }
  return status
}

/**
 * Serializes a Working_Tree_Status back to `--porcelain=v2 -z --branch` text.
 * Used by tests; modes and object ids are placeholders. `parseStatusV2` of the
 * result equals the input for well-formed models (sorted lists, an entry in
 * both `staged` and `changed` carries the same codes, `ahead`/`behind` are 0
 * without an upstream).
 */
export function renderStatusV2(status: WorkingTreeStatus, opts: RenderStatusOptions = {}): string {
  const out: string[] = []
  out.push(`# branch.oid ${status.hasCommits ? (opts.headOid ?? PLACEHOLDER_OID) : '(initial)'}`)
  out.push(`# branch.head ${status.currentBranch ?? '(detached)'}`)
  if (status.upstream !== null) {
    out.push(`# branch.upstream ${status.upstream}`)
    out.push(`# branch.ab +${status.ahead} -${status.behind}`)
  }

  // Merge tracked entries by path: one porcelain line per file.
  const tracked = new Map<string, FileStatus>()
  for (const f of [...status.staged, ...status.changed]) {
    if (!tracked.has(f.path)) tracked.set(f.path, f)
  }
  const sorted = [...tracked.values()].sort(byPath)
  for (const f of sorted) {
    const xy = `${fromCode(f.index)}${fromCode(f.worktree)}`
    if (isUnmerged(f)) {
      out.push(`u ${xy} N... 100644 100644 100644 100644 ${PLACEHOLDER_OID} ${PLACEHOLDER_OID} ${PLACEHOLDER_OID} ${f.path}`)
    } else if (f.origPath !== undefined) {
      const score = f.index === 'C' ? 'C100' : 'R100'
      out.push(`2 ${xy} N... 100644 100644 100644 ${PLACEHOLDER_OID} ${PLACEHOLDER_OID} ${score} ${f.path}`)
      out.push(f.origPath)
    } else {
      const mH = f.index === 'A' ? '000000' : '100644'
      const hH = f.index === 'A' ? ZERO_OID : PLACEHOLDER_OID
      out.push(`1 ${xy} N... ${mH} 100644 100644 ${hH} ${PLACEHOLDER_OID} ${f.path}`)
    }
  }
  for (const f of [...status.untracked].sort(byPath)) out.push(`? ${f.path}`)
  for (const p of opts.ignored ?? []) out.push(`! ${p}`)

  return out.map((r) => `${r}\0`).join('')
}
