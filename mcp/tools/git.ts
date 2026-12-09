// Version_Control tools: get_repository_status ... push_branch (R13).
//
// Every tool names a Local_Project by its label, runs Git only through the
// Git_Runner (`ctx.services.repo`, or `runGit` for the commit of exactly the
// given paths), and holds the project's Project_Lock for the whole action, so a
// second caller gets `project_busy` naming the holder (R4.9, R4.10, R9.6).
//
// Protected branches (R9.5). `switch_branch` and `create_branch` name the
// branch they would move to, so the guard runs in `authorize` from their
// `branch` TargetRef (`create_branch` only refuses when the new branch is
// itself an Environment_Branch: branching off one does not change it).
// `commit_files`, `pull_branch`, and `push_branch` change the current branch,
// which only Git knows, so their handlers read it inside the Project_Lock and
// refuse with the same `protected_branch` denial. Both paths use
// `BRANCH_GUARDED_TOOLS` and `classifyBranch`, and both run at every level.
//
// The tools declare `needs: ['git']` and answer `not_available` while that
// area is not wired (R17.5).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import type { FileStatus, RepoError, WorkingTreeStatus } from '@/lib/git/repo'
import { runGit } from '@/lib/git/runner'
import { isUnmerged } from '@/lib/git/status'
import { getProjectLock, type ProjectLock } from '@/lib/projects/lock'
import type { LocalProject } from '@/lib/projects/types'
import type { OrgSourceMode } from '@/lib/storage/types'
import { resolveReadablePath } from '../access/file-allow-list'
import { BRANCH_GUARDED_TOOLS, classifyBranch } from '../access/protected-branches'
import { addresses } from '../addresses'
import type { ErrorSource } from '../errors'
import { buildSummary } from '../results'
import { type AnyToolDefinition, defineTool, type HandlerResult, type ToolContext } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

/** The Remote used when a project stores none and the call names none. */
const DEFAULT_REMOTE = 'origin'
/** Entries per list in `get_repository_status`, so a large tree stays under the result cap. */
export const STATUS_LIST_MAX = 200
/** Paths per `commit_files` call. */
export const COMMIT_PATHS_MAX = 500

/** The verb each guarded tool's `protected_branch` message uses; matches the pipeline's wording. */
const GUARD_ACTION: Record<string, string> = {
  commit_files: 'commit',
  pull_branch: 'pull into',
  push_branch: 'push',
}

// --- Shared input and output fragments ----------------------------------------

const ProjectLabel = z.string().min(1).max(200).describe('The Local_Project label, from list_projects')
const BranchName = z.string().min(1).max(250)
const RemoteName = z.string().min(1).max(100)

const FileItem = z.object({
  /** Relative to the Project_Root with `/` separators. */
  path: z.string(),
  /** Git's staged-side status letter; a space means unchanged. */
  index: z.string(),
  /** Git's unstaged-side status letter; a space means unchanged. */
  worktree: z.string(),
  /** The original path of a rename or copy. */
  origPath: z.string().optional(),
})

const Truncation = z.object({ fields: z.array(z.string()), fullAt: z.string() })

// --- Dependencies -----------------------------------------------------------------

export type GitToolDeps = {
  /** The Project_Lock; defaults to the database-backed process-wide lock shared with the Web_App. */
  lock?: () => ProjectLock
  /** Which mode's projects a label names; defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
}

type Fail = { ok: false; failure: ErrorSource }

const failWith = (failure: ErrorSource): Fail => ({ ok: false, failure })

function gitFailure(error: RepoError, operation: string, remote?: string): Fail {
  return failWith({ from: 'git', error, operation, ...(remote ? { remote } : {}) })
}

/** Files git lists (tab-indented) in a "would be overwritten" refusal. */
export function filesFromGitMessage(message: string): string[] {
  return message
    .split(/\r?\n/)
    .filter((line) => /^\t\S/.test(line))
    .map((line) => line.trim())
}

function toFileItem(file: FileStatus): z.infer<typeof FileItem> {
  return { path: file.path, index: file.index, worktree: file.worktree, ...(file.origPath ? { origPath: file.origPath } : {}) }
}

/** The effective identity fields a commit would miss (local, then global config) (R13.4). */
async function missingIdentity(root: string): Promise<{ ok: true; missing: ('name' | 'email')[] } | Fail> {
  const missing: ('name' | 'email')[] = []
  for (const [field, key] of [
    ['name', 'user.name'],
    ['email', 'user.email'],
  ] as const) {
    const res = await runGit({ args: ['config', '--get', key], cwd: root, class: 'local' })
    if (res.ok) {
      if (res.stdout.trim() === '') missing.push(field)
    } else if (res.error.kind === 'command_failed') {
      // `config --get` exits 1 when the key is unset.
      missing.push(field)
    } else {
      return gitFailure(res.error, 'config')
    }
  }
  return { ok: true, missing }
}

/**
 * `git commit --only -- <paths>`: commits exactly these root-relative paths, so
 * anything else already staged stays staged and out of the commit (R13.3).
 */
async function commitOnly(root: string, relPaths: readonly string[], message: string): Promise<{ ok: true; sha: string } | Fail> {
  const specs = relPaths.map((rel) => `:(literal)${rel}`)
  const res = await runGit({ args: ['commit', '--only', `--message=${message}`, '--', ...specs], cwd: root, class: 'local' })
  if (!res.ok) return gitFailure(res.error, 'commit')
  const head = await runGit({ args: ['rev-parse', '--verify', '--quiet', 'HEAD'], cwd: root, class: 'local' })
  const sha = head.ok ? head.stdout.trim() : ''
  if (sha === '') return gitFailure({ kind: 'command_failed', message: 'The commit was created but HEAD could not be read.' }, 'commit')
  return { ok: true, sha }
}

// --- The tools ----------------------------------------------------------------------

/**
 * Builds the Git tools. Production uses `gitTools`; tests pass their own
 * Project_Lock and mode so the lock and the projects live in a test storage.
 */
export function createGitTools(deps: GitToolDeps = {}): AnyToolDefinition[] {
  const lock = deps.lock ?? getProjectLock
  const mode = deps.mode ?? (() => getConfig().orgSource)

  /**
   * Resolves the project, requires Version_Control on, and runs `fn` inside
   * the Project_Lock (R4.9). A held lock gives `project_busy` with the holder (R4.10).
   */
  async function inProject<T>(
    ctx: ToolContext,
    label: string,
    operation: string,
    fn: (project: LocalProject) => Promise<HandlerResult<T>>,
  ): Promise<HandlerResult<T>> {
    const projects = await ctx.services.storage.projects.list({ mode: mode() })
    const project = projects.find((p) => p.label === label) ?? projects.find((p) => p.id === label)
    if (!project) {
      // The pipeline has checked the label; only a removal between the two reads gets here.
      return failWith({ from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'project', label } })
    }
    if (!project.versionControl) {
      return failWith({
        from: 'story',
        failure: { ok: false, reason: 'vc_off', message: `Version control is off for project ${project.label}.` },
        projectLabel: project.label,
      })
    }
    const held = await lock().withLock(project.id, `git.${operation}`, () => fn(project))
    if (!held.ok) return failWith({ from: 'project_busy', busy: held, projectLabel: project.label })
    return held.value
  }

  /**
   * The protected-branch guard for tools that change the current branch
   * (R9.5). Returns the denial, or null when the branch may be changed.
   */
  async function guardCurrentBranch(ctx: ToolContext, project: LocalProject, tool: string, status: WorkingTreeStatus): Promise<Fail | null> {
    if (!BRANCH_GUARDED_TOOLS.has(tool)) return null
    const branch = status.currentBranch
    if (branch === null) return null
    const kind = await classifyBranch(project.id, branch, { storage: () => ctx.services.storage })
    if (kind !== 'environment-branch') return null
    return failWith({
      from: 'denial',
      denial: { code: 'protected_branch', errorCode: 'protected_branch', branch },
      action: GUARD_ACTION[tool],
    })
  }

  async function readStatusOrFail(ctx: ToolContext, root: string, operation: string): Promise<{ ok: true; status: WorkingTreeStatus } | Fail> {
    const status = await ctx.services.repo.readStatus(root)
    return status.ok ? { ok: true, status: status.value } : gitFailure(status.error, operation)
  }

  const projectAddress = (project: LocalProject) => addresses().project(project.id)

  // --- get_repository_status ---

  const StatusOutput = z.object({
    project: z.string(),
    /** The current branch (also on an unborn branch); null when HEAD is detached. */
    branch: z.string().nullable(),
    upstream: z.string().nullable(),
    ahead: z.number().int(),
    behind: z.number().int(),
    hasCommits: z.boolean(),
    staged: z.array(FileItem),
    changed: z.array(FileItem),
    untracked: z.array(z.string()),
    /** Files with an unresolved merge conflict. */
    conflicted: z.array(z.string()),
    counts: z.object({ staged: z.number().int(), changed: z.number().int(), untracked: z.number().int() }),
    /** True when a list was cut at STATUS_LIST_MAX entries; `counts` has the full sizes. */
    shortened: z.boolean(),
    address: z.string(),
  })

  const getRepositoryStatus = defineTool({
    name: 'get_repository_status',
    title: 'Get repository status',
    description:
      "Reads a Local_Project's Git status: current branch, upstream with ahead and behind counts, and the staged, " +
      `changed, untracked, and conflicted files (at most ${STATUS_LIST_MAX} per list, with full counts). ` +
      'Changes nothing (reads the local Git_Repository). Cannot start an Approval_Request.',
    group: 'git',
    category: 'read',
    needs: ['git'],
    input: z.object({ project: ProjectLabel }),
    output: StatusOutput,
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) => {
      const where = out.branch ? `on ${out.branch}` : 'with a detached HEAD'
      const sync = out.upstream ? `, ${out.ahead} ahead and ${out.behind} behind ${out.upstream}` : ', no upstream'
      const status = `${out.project} is ${where}${sync}: ${out.counts.staged} staged, ${out.counts.changed} changed, ${out.counts.untracked} untracked`
      const nextAction =
        out.conflicted.length > 0
          ? 'resolve the conflicted files, then call commit_files'
          : out.counts.changed + out.counts.untracked + out.counts.staged > 0
            ? 'call commit_files with the paths to commit'
            : out.ahead > 0
              ? 'call push_branch'
              : undefined
      return buildSummary({ status, nextAction, detail: out.conflicted.length > 0 ? `Conflicts: ${out.conflicted.join(', ')}` : undefined })
    },
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'status', async (project) => {
        const read = await readStatusOrFail(ctx, project.root, 'status')
        if (!read.ok) return read
        const s = read.status
        const shortened = [s.staged, s.changed, s.untracked].some((list) => list.length > STATUS_LIST_MAX)
        return {
          ok: true,
          value: {
            project: project.label,
            branch: s.currentBranch,
            upstream: s.upstream,
            ahead: s.ahead,
            behind: s.behind,
            hasCommits: s.hasCommits,
            staged: s.staged.slice(0, STATUS_LIST_MAX).map(toFileItem),
            changed: s.changed.slice(0, STATUS_LIST_MAX).map(toFileItem),
            untracked: s.untracked.slice(0, STATUS_LIST_MAX).map((f) => f.path),
            conflicted: s.changed.filter(isUnmerged).slice(0, STATUS_LIST_MAX).map((f) => f.path),
            counts: { staged: s.staged.length, changed: s.changed.length, untracked: s.untracked.length },
            shortened,
            address: projectAddress(project),
          },
        }
      }),
  })

  // --- list_branches ---

  const listBranches = defineTool({
    name: 'list_branches',
    title: 'List branches',
    description:
      "Lists a Local_Project's local branches with the current one, each branch's upstream, and whether it is an " +
      'Environment_Branch of the pipeline (agents cannot commit to, pull into, push, or switch to those). ' +
      'Changes nothing (reads the local Git_Repository). Cannot start an Approval_Request.',
    group: 'git',
    category: 'read',
    needs: ['git'],
    input: z.object({ project: ProjectLabel }),
    output: z.object({
      project: z.string(),
      current: z.string().nullable(),
      branches: z.array(
        z.object({ name: z.string(), current: z.boolean(), upstream: z.string().nullable(), environmentBranch: z.boolean() }),
      ),
      address: z.string(),
    }),
    annotations: READ_LOCAL,
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status: `${out.branches.length} branch${out.branches.length === 1 ? '' : 'es'} in ${out.project}; current: ${out.current ?? 'detached HEAD'}`,
        detail: out.branches.map((b) => `${b.name}${b.current ? ' (current)' : ''}${b.environmentBranch ? ' [environment]' : ''}`).join(', '),
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'branches', async (project) => {
        const listed = await ctx.services.repo.listBranches(project.root)
        if (!listed.ok) return gitFailure(listed.error, 'branch')
        const kinds = await Promise.all(
          listed.value.map((b) => classifyBranch(project.id, b.name, { storage: () => ctx.services.storage })),
        )
        const branches = listed.value.map((b, i) => ({ ...b, environmentBranch: kinds[i] === 'environment-branch' }))
        return {
          ok: true,
          value: {
            project: project.label,
            current: branches.find((b) => b.current)?.name ?? null,
            branches,
            address: projectAddress(project),
          },
        }
      }),
  })

  // --- get_file_diff ---

  const getFileDiff = defineTool({
    name: 'get_file_diff',
    title: 'Get file diff',
    description:
      'Returns the Git diff of one file in a Local_Project: unstaged changes by default, or the staged changes ' +
      'when staged is true. Files inside .git and files whose name starts with .env are refused. ' +
      'Changes nothing (reads the local Git_Repository). Cannot start an Approval_Request.',
    group: 'git',
    category: 'read',
    needs: ['git'],
    input: z.object({
      project: ProjectLabel,
      path: z.string().min(1).max(1000).describe('File path relative to the Project_Root'),
      staged: z.boolean().optional().describe('Diff the staged version instead of the working tree; default false'),
    }),
    output: z.object({
      project: z.string(),
      path: z.string(),
      staged: z.boolean(),
      /** Unified diff text; empty when the file has no changes on that side. */
      patch: z.string(),
      empty: z.boolean(),
      truncated: Truncation.optional(),
    }),
    annotations: READ_LOCAL,
    truncatable: ['patch'],
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status: out.empty
          ? `No ${out.staged ? 'staged' : 'unstaged'} changes in ${out.path}`
          : `${out.staged ? 'Staged' : 'Unstaged'} diff of ${out.path} in ${out.project}`,
        nextAction: out.empty && !out.staged ? 'call get_file_diff with staged true, or get_repository_status' : undefined,
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'diff', async (project) => {
        // A deleted file still has a diff, so only the allow-list refusal stops the call (R9.8, R9.9).
        const decision = await resolveReadablePath(project, input.path)
        if (!decision.ok && decision.reason === 'path_not_allowed') {
          return failWith({ from: 'path', decision, path: input.path })
        }
        const staged = input.staged === true
        const diff = await ctx.services.repo.diffFile(project.root, input.path, { staged })
        if (!diff.ok) return gitFailure(diff.error, 'diff')
        return { ok: true, value: { project: project.label, path: input.path, staged, patch: diff.value, empty: diff.value.trim() === '' } }
      }),
  })

  // --- commit_files ---

  const commitFiles = defineTool({
    name: 'commit_files',
    title: 'Commit files',
    description:
      'Stages exactly the given files of a Local_Project and commits them, and only them, on the current branch ' +
      'with the given message; other staged files stay staged and out of the commit. Each path must be an ' +
      'existing file inside the Project_Root (no folders, deleted files, .git, or .env files). Refused on an ' +
      'Environment_Branch and when the Git identity is not set. Changes the Git_Repository (a new commit). ' +
      'Cannot start an Approval_Request.',
    group: 'git',
    category: 'write-local',
    needs: ['git'],
    input: z.object({
      project: ProjectLabel,
      paths: z.array(z.string().min(1).max(1000)).min(1).max(COMMIT_PATHS_MAX).describe('File paths relative to the Project_Root'),
      message: z.string().min(1).max(10_000).describe('The commit message'),
    }),
    output: z.object({
      project: z.string(),
      branch: z.string().nullable(),
      commit: z.string(),
      /** The given paths that had changes and are in the commit. */
      files: z.array(z.string()),
      address: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status: `Committed ${out.files.length} file${out.files.length === 1 ? '' : 's'} to ${out.branch ?? 'a detached HEAD'} in ${out.project} as ${out.commit.slice(0, 12)}`,
        nextAction: 'call push_branch to share the commit',
        detail: out.files.join(', '),
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'commit', async (project) => {
        if (input.message.trim() === '') {
          return gitFailure({ kind: 'empty_message', message: 'A commit message is required.' }, 'commit')
        }

        // Every path: inside the Project_Root, allowed, an existing file (R13.3, R9.7, R9.9).
        const root = path.resolve(project.root)
        const rels: string[] = []
        for (const [index, requested] of input.paths.entries()) {
          const decision = await resolveReadablePath(project, requested)
          if (!decision.ok) return failWith({ from: 'path', decision, path: requested })
          const info = await stat(decision.absolutePath)
          if (!info.isFile()) {
            return failWith({ from: 'input', issues: [{ path: ['paths', index], message: `${requested} is a folder; name files only` }] })
          }
          const rel = path.relative(root, decision.absolutePath).split(path.sep).join('/')
          if (!rels.includes(rel)) rels.push(rel)
        }

        // Guard and identity before anything is touched (R9.5, R13.4).
        const before = await readStatusOrFail(ctx, project.root, 'commit')
        if (!before.ok) return before
        const denied = await guardCurrentBranch(ctx, project, 'commit_files', before.status)
        if (denied) return denied
        const identity = await missingIdentity(project.root)
        if (!identity.ok) return identity
        if (identity.missing.length > 0) {
          return failWith({ from: 'git_identity', projectLabel: project.label, missing: identity.missing })
        }

        const staged = await ctx.services.repo.stage(project.root, rels)
        if (!staged.ok) return gitFailure(staged.error, 'add')
        const after = await readStatusOrFail(ctx, project.root, 'commit')
        if (!after.ok) return after
        const stagedPaths = new Set(after.status.staged.map((f) => f.path))
        const files = rels.filter((rel) => stagedPaths.has(rel))
        if (files.length === 0) {
          return gitFailure({ kind: 'nothing_staged', message: 'None of the given files has changes to commit.' }, 'commit')
        }

        const committed = await commitOnly(project.root, files, input.message)
        if (!committed.ok) return committed
        return {
          ok: true,
          value: { project: project.label, branch: after.status.currentBranch, commit: committed.sha, files, address: projectAddress(project) },
        }
      }),
  })

  // --- create_branch ---

  const createBranch = defineTool({
    name: 'create_branch',
    title: 'Create branch',
    description:
      'Creates a new branch from the current one in a Local_Project and switches to it; uncommitted changes come ' +
      'along. Refused when the name is an Environment_Branch of the pipeline. Changes the Git_Repository (a new ' +
      'branch and the checkout). Cannot start an Approval_Request.',
    group: 'git',
    category: 'write-local',
    needs: ['git'],
    input: z.object({ project: ProjectLabel, name: BranchName.describe('The new branch name, for example feature/invoice-fix') }),
    output: z.object({ project: z.string(), branch: z.string(), from: z.string().nullable(), address: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    // Branching off an Environment_Branch leaves it unchanged; only a new branch
    // that is itself an Environment_Branch would be changed next (R9.5).
    targets: (input) => [
      { scope: 'project', label: input.project },
      { scope: 'branch', project: input.project, name: input.name },
    ],
    summarize: (out) =>
      buildSummary({
        status: `Created ${out.branch}${out.from ? ` from ${out.from}` : ''} in ${out.project} and switched to it`,
        nextAction: 'change files, then call commit_files',
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'create_branch', async (project) => {
        const before = await readStatusOrFail(ctx, project.root, 'switch')
        if (!before.ok) return before
        const created = await ctx.services.repo.createBranch(project.root, input.name)
        if (!created.ok) return gitFailure(created.error, 'switch')
        return {
          ok: true,
          value: { project: project.label, branch: input.name, from: before.status.currentBranch, address: projectAddress(project) },
        }
      }),
  })

  // --- switch_branch ---

  const switchBranch = defineTool({
    name: 'switch_branch',
    title: 'Switch branch',
    description:
      'Switches a Local_Project to an existing branch. Never discards work: when uncommitted changes would be ' +
      'overwritten it refuses with working_tree_dirty and lists the files. Refused for an Environment_Branch of ' +
      'the pipeline. Changes the Git_Repository (the checkout and project files). Cannot start an Approval_Request.',
    group: 'git',
    category: 'write-local',
    needs: ['git'],
    input: z.object({ project: ProjectLabel, branch: BranchName.describe('An existing branch, from list_branches') }),
    output: z.object({ project: z.string(), branch: z.string(), previous: z.string().nullable(), address: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    targets: (input) => [
      { scope: 'project', label: input.project },
      { scope: 'branch', project: input.project, name: input.branch },
    ],
    summarize: (out) =>
      buildSummary({
        status:
          out.previous === out.branch ? `${out.project} is already on ${out.branch}` : `Switched ${out.project} from ${out.previous ?? 'a detached HEAD'} to ${out.branch}`,
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'switch', async (project) => {
        const before = await readStatusOrFail(ctx, project.root, 'switch')
        if (!before.ok) return before
        const switched = await ctx.services.repo.switchBranch(project.root, input.branch)
        if (!switched.ok) {
          const error = switched.error
          if (error.kind === 'dirty_tree' && !error.files) {
            return gitFailure({ ...error, files: filesFromGitMessage(error.message) }, 'switch')
          }
          return gitFailure(error, 'switch')
        }
        return {
          ok: true,
          value: { project: project.label, branch: switched.value.branch, previous: before.status.currentBranch, address: projectAddress(project) },
        }
      }),
  })

  // --- fetch_remote ---

  const fetchRemote = defineTool({
    name: 'fetch_remote',
    title: 'Fetch remote',
    description:
      "Fetches a Remote of a Local_Project (the project's saved Remote, or origin, unless remote is given) and " +
      'reports the remote-tracking refs it updated. Contacts the Remote. Changes only remote-tracking refs in ' +
      'the Git_Repository; no branch or file changes. Cannot start an Approval_Request.',
    group: 'git',
    category: 'write-local',
    needs: ['git'],
    input: z.object({ project: ProjectLabel, remote: RemoteName.optional().describe('The Remote name; default the saved Remote or origin') }),
    output: z.object({
      project: z.string(),
      remote: z.string(),
      updatedRefs: z.array(z.object({ flag: z.string(), summary: z.string(), from: z.string(), to: z.string() })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status:
          out.updatedRefs.length === 0
            ? `Fetched ${out.remote} for ${out.project}; nothing new`
            : `Fetched ${out.remote} for ${out.project}; ${out.updatedRefs.length} ref${out.updatedRefs.length === 1 ? '' : 's'} updated`,
        nextAction: out.updatedRefs.length > 0 ? 'call get_repository_status, then pull_branch if the branch is behind' : undefined,
        detail: out.updatedRefs.map((r) => `${r.to} ${r.summary}`).join(', '),
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'fetch', async (project) => {
        const remote = input.remote ?? (await ctx.services.storage.projectGit.get(project.id))?.remoteName ?? DEFAULT_REMOTE
        const fetched = await ctx.services.repo.fetch(project.root, remote)
        if (!fetched.ok) return gitFailure(fetched.error, 'fetch', remote)
        return { ok: true, value: { project: project.label, remote, updatedRefs: fetched.value.updatedRefs } }
      }),
  })

  // --- pull_branch ---

  const pullBranch = defineTool({
    name: 'pull_branch',
    title: 'Pull branch',
    description:
      'Fast-forwards the current branch of a Local_Project from its upstream. Never merges or rebases: a diverged ' +
      'branch fails with git_failed (non_fast_forward), a conflict with merge_conflict and the files, and ' +
      'uncommitted changes that would be overwritten with working_tree_dirty. Refused on an Environment_Branch. ' +
      'Contacts the Remote. Changes the Git_Repository and project files. Cannot start an Approval_Request.',
    group: 'git',
    category: 'write-local',
    needs: ['git'],
    input: z.object({ project: ProjectLabel }),
    output: z.object({ project: z.string(), branch: z.string(), before: z.string().nullable(), after: z.string(), updated: z.boolean() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status: out.updated
          ? `Pulled ${out.branch} in ${out.project} to ${out.after.slice(0, 12)}`
          : `${out.branch} in ${out.project} is already up to date`,
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'pull', async (project) => {
        const before = await readStatusOrFail(ctx, project.root, 'pull')
        if (!before.ok) return before
        const denied = await guardCurrentBranch(ctx, project, 'pull_branch', before.status)
        if (denied) return denied
        const pulled = await ctx.services.repo.pull(project.root)
        if (!pulled.ok) {
          const error = pulled.error
          const remote = before.status.upstream?.split('/')[0]
          if (error.kind === 'dirty_tree' && !error.files) {
            return gitFailure({ ...error, files: filesFromGitMessage(error.message) }, 'pull', remote)
          }
          return gitFailure(error, 'pull', remote)
        }
        return {
          ok: true,
          value: {
            project: project.label,
            branch: before.status.currentBranch ?? '',
            before: pulled.value.before,
            after: pulled.value.after,
            updated: pulled.value.updated,
          },
        }
      }),
  })

  // --- push_branch ---

  const pushBranch = defineTool({
    name: 'push_branch',
    title: 'Push branch',
    description:
      'Pushes only the current branch of a Local_Project to its configured upstream. When the branch has no ' +
      'upstream, pass remote to push it there and set the upstream. Never forces. Refused on an ' +
      'Environment_Branch. Contacts the Remote. Changes the Remote and the upstream setting. Cannot start an ' +
      'Approval_Request.',
    group: 'git',
    category: 'write-remote',
    needs: ['git'],
    input: z.object({
      project: ProjectLabel,
      remote: RemoteName.optional().describe('The Remote to set as upstream when the branch has none; ignored when an upstream is set'),
    }),
    output: z.object({ project: z.string(), branch: z.string(), upstream: z.string().nullable(), setUpstream: z.boolean() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    targets: (input) => [{ scope: 'project', label: input.project }],
    summarize: (out) =>
      buildSummary({
        status: `Pushed ${out.branch} in ${out.project} to ${out.upstream ?? 'its Remote'}${out.setUpstream ? ' and set it as the upstream' : ''}`,
      }),
    handler: (input, ctx) =>
      inProject(ctx, input.project, 'push', async (project) => {
        const before = await readStatusOrFail(ctx, project.root, 'push')
        if (!before.ok) return before
        const denied = await guardCurrentBranch(ctx, project, 'push_branch', before.status)
        if (denied) return denied
        const pushed = await ctx.services.repo.push(project.root, input.remote ? { setUpstream: { remote: input.remote } } : {})
        const remote = before.status.upstream?.split('/')[0] ?? input.remote
        if (!pushed.ok) return gitFailure(pushed.error, 'push', remote)
        return {
          ok: true,
          value: { project: project.label, branch: pushed.value.branch, upstream: pushed.value.upstream, setUpstream: pushed.value.setUpstream },
        }
      }),
  })

  return [getRepositoryStatus, listBranches, getFileDiff, commitFiles, createBranch, switchBranch, fetchRemote, pullBranch, pushBranch]
}

export const gitTools: AnyToolDefinition[] = createGitTools()
