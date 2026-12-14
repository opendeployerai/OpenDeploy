/**
 * User stories (design "User stories", R17.3, R19).
 *
 * A User_Story is one piece of work with its own Feature_Branch. `create`
 * validates the title (R19.2), requires a Pipeline (R19.1) and a Main_Branch
 * with at least one commit (R19.4), allocates the next per-project `US-NNNN`
 * id (R19.1), and creates `feature/<id>` from the Main_Branch tip (R19.3). The
 * Deployment_Assistant's `createUserStory` tool calls the same `create`, so the
 * screen and assistant rules are identical (R17.3).
 *
 * Every Git action holds the Project_Lock (R14.11), so two concurrent creates
 * cannot allocate the same id or race on the branch. Nothing here throws for an
 * expected failure; each result is typed.
 *
 * Order of work inside the lock, and what a failure leaves behind:
 * 1. Validate (title, project, pipeline, start stage, Main_Branch commit). No
 *    writes happen before all checks pass.
 * 2. Predict the next id from the stored stories (max + 1, the same rule
 *    storage uses). Only `create` writes stories and it holds the lock, so the
 *    prediction equals what storage will allocate.
 * 3. Create the branch with `git branch feature/<id> <main tip sha>`. This does
 *    not switch the Local_User's checkout and so works on a dirty tree; the
 *    commit flow (10.2) switches to the branch when it commits.
 * 4. Insert the story.
 *
 * Branch first, story second: if the branch cannot be created, nothing has
 * been stored and the result is `git_error`, so there is nothing to roll back.
 * Storage has no story delete, and a story without a branch would break every
 * later commit and promotion, so the story is never written before its branch
 * exists. If the insert fails after the branch was created, the branch is
 * deleted with the safe `git branch -d` (it points at the Main_Branch tip and
 * holds no work). If that cleanup is refused, the branch is left in place; the
 * next `create` predicts the same id, finds the leftover branch, and adopts it
 * when it still points at the Main_Branch tip with no story owning it. A
 * leftover branch that has moved (someone committed to it) is never adopted or
 * deleted; `create` reports `branch_exists` instead.
 *
 * Story commits (R19.5–R19.10, R24.2), inside the Project_Lock:
 * - Refusals that need no Git come first (empty message, empty selection,
 *   unknown story), then the Git_Identity check (R24.2), then the
 *   deleted-component check against the current checkout (R19.9). None of
 *   these moves the checkout.
 * - The switch to `feature/<id>` never forces. Uncommitted changes carry over
 *   when Git allows it; when Git refuses (the switch would overwrite them) the
 *   result is `dirty_conflict` with the files Git named, and nothing changes.
 * - After the switch the selection is measured again against the Feature_Branch
 *   (that is what the commit is relative to). A refusal at this point switches
 *   back to the original branch.
 * - Staging and committing use `git add` then `git commit --only -- <paths>`, so
 *   the commit holds exactly the selected components' files; anything else the
 *   Local_User had staged stays staged and out of the commit.
 * - commitFromOrg refuses before the switch when any selected component has a
 *   file with uncommitted changes (R19.7), then runs the Project_Retrieve into
 *   the Feature_Branch checkout and commits the retrieved components (R19.6).
 * - After a commit the ids are unioned into the change list (R19.8) and the
 *   branch is pushed when a Remote exists (R19.10). A failed push is reported
 *   in `push` and does not undo the commit.
 */

import path from 'node:path'
import { getProjectLock, type ProjectBusy, type ProjectLock } from '@/lib/projects/lock'
import { featureBranchName, isValidBranchName } from '@/lib/git/refs'
import {
  listRemotes,
  push as gitPush,
  readStatus,
  stage,
  switchBranch,
  type RepoError,
  type WorkingTreeStatus,
} from '@/lib/git/repo'
import { runGit, type GitError, type GitRunResult } from '@/lib/git/runner'
import { DEFAULT_REMOTE_NAME, type IdentityField } from '@/lib/git/vc-mode'
import { foldWorkingTree } from '@/lib/projects/local-changes'
import { resolveProjectPath } from '@/lib/projects/path'
import { getProjectRetrieveService, type ProjectRetrieveService } from '@/lib/projects/retrieve'
import { readSfdxProject, type PackageDirectory } from '@/lib/projects/sfdx-project'
import { componentOf, listPackageFiles, type LocalChange } from '@/lib/projects/snapshot'
import type { LocalProject } from '@/lib/projects/types'
import { getStorage, type Storage } from '@/lib/storage'
import type { Pipeline, PipelineStage, StoryChangeId, UserStory } from './types'

export type { StoryChangeId, UserStory } from './types'

/**
 * The stages a new User_Story can start in: every stage except the
 * Production_Stage, in pipeline order (pipeline-project-ux-and-org-tracking
 * R2.9). In a branching pipeline this includes side lanes such as a hotfix
 * stage; the first one is the default (R19.1).
 */
export function startingStages(pipeline: Pipeline): PipelineStage[] {
  return [...pipeline.stages]
    .filter((s) => s.destinationStageId !== null)
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/* ------------------------------------------------------------------ types */

/** Maximum title length in characters (R19.2). Matches the storage check. */
export const STORY_TITLE_MAX = 80

export const STORY_ID_PREFIX = 'US-'

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type TitleRule = 'empty' | 'too_long'

export type TitleValidation = { ok: true; title: string } | (Fail<'invalid_title'> & { rule: TitleRule })

export type CreateStoryFailure =
  | (Fail<'invalid_title'> & { rule: TitleRule }) // R19.2
  | Fail<'no_pipeline'> // R19.1: stories exist only in a project with a Pipeline
  | Fail<'main_missing_commit'> // R19.4
  | Fail<'project_unknown'>
  | Fail<'vc_off'> // Version_Control is off, so there is no repository to branch in
  | Fail<'invalid_stage'> // startStageId is not a stage of the project's Pipeline
  | Fail<'branch_exists'> // a moved `feature/<id>` without a story (see module notes)
  | (Fail<'git_error'> & { gitError?: GitError })
  | ProjectBusy

export type CreateStoryResult = { ok: true; story: UserStory } | CreateStoryFailure

export type CreateStoryInput = { projectId: string; title: string; startStageId?: string }

export type CommitStoryFailure =
  | Fail<'empty_message'> // R10.3 reused
  | Fail<'nothing_selected'> // no selected component has a change to commit
  | (Fail<'deleted_selected'> & { ids: StoryChangeId[] }) // R19.9
  /** Files with uncommitted changes that the retrieve (R19.7) or the branch switch would overwrite. */
  | (Fail<'dirty_conflict'> & { files: string[] })
  | (Fail<'identity_required'> & { missing: IdentityField[] }) // R24.2
  | Fail<'project_unknown'>
  | Fail<'project_unavailable'>
  | Fail<'vc_off'>
  | Fail<'story_unknown'>
  /** commitFromOrg only: the Project_Retrieve was refused or failed; `retrieveReason` is its own reason. */
  | (Fail<'retrieve_failed'> & { retrieveReason: string })
  | (Fail<'git_error'> & { gitError?: RepoError })
  | ProjectBusy

/** What happened to the Feature_Branch push after a successful commit (R19.10). */
export type StoryPushOutcome =
  | { status: 'pushed'; remote: string }
  | { status: 'no_remote' }
  /** The commit stands; only the push failed (message is redacted by the Git_Runner). */
  | { status: 'failed'; message: string }

export type CommitStoryResult =
  | {
      ok: true
      story: UserStory
      /** The `Type:FullName` ids this commit added to the story (R19.8). */
      committed: StoryChangeId[]
      sha: string
      branch: string
      push: StoryPushOutcome
    }
  | CommitStoryFailure

export type CommitLocalInput = { projectId: string; storyId: string; componentIds: StoryChangeId[]; message: string }

export type CommitFromOrgInput = {
  projectId: string
  storyId: string
  sourceEnvId: string
  changeIds: string[]
  message: string
}

export interface StoryService {
  /** A project's stories in id order (R17.1, R17.2). */
  list(projectId: string): Promise<UserStory[]>
  /** Allocates the next `US-NNNN`, creates feature/<id> from the Main_Branch tip (R19.1–R19.4). */
  create(input: CreateStoryInput): Promise<CreateStoryResult>
  /**
   * Commits selected Local_Changes to the story's Feature_Branch (R19.5): switch to
   * feature/<id>, stage only the selected components' changed files, commit them
   * with a message beginning with the story id, add the ids to the change list
   * (R19.8), and push when a Remote is configured (R19.10).
   */
  commitLocal(input: CommitLocalInput): Promise<CommitStoryResult>
  /** Same as commitLocal, but runs a Project_Retrieve of the selected org Changes first (R19.6, R19.7). */
  commitFromOrg(input: CommitFromOrgInput): Promise<CommitStoryResult>
}

export type StoryServiceDeps = {
  storage?: () => Storage
  lock?: () => ProjectLock
  /** The Project_Retrieve used by commitFromOrg. */
  retrieve?: () => ProjectRetrieveService
}

/* ----------------------------------------------------------- pure helpers */

/**
 * Accepts when the trimmed title is 1 to 80 characters and returns the
 * trimmed title to store; otherwise names the broken rule (R19.2, Property 30).
 * Length is counted in UTF-16 code units, the same as the storage check.
 */
export function validateStoryTitle(title: string): TitleValidation {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  if (trimmed.length === 0) {
    return { ok: false, reason: 'invalid_title', rule: 'empty', message: 'Enter a title for the user story.' }
  }
  if (trimmed.length > STORY_TITLE_MAX) {
    return {
      ok: false,
      reason: 'invalid_title',
      rule: 'too_long',
      message: `A user story title can be at most ${STORY_TITLE_MAX} characters; this one has ${trimmed.length}.`,
    }
  }
  return { ok: true, title: trimmed }
}

/** `US-0001` for 1. Numbers past 9999 keep all their digits. */
export function formatStoryId(n: number): string {
  return `${STORY_ID_PREFIX}${String(n).padStart(4, '0')}`
}

/** The next story id for a project: one more than the highest existing `US-<digits>` (never reused). */
export function nextStoryId(existingIds: Iterable<string>): string {
  let max = 0
  for (const id of existingIds) {
    const m = /^US-(\d+)$/.exec(id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return formatStoryId(max + 1)
}

/**
 * The commit message for a story commit: the trimmed message, prefixed with
 * `<id>: ` unless it already begins with the story id as a word (R19.5).
 */
export function storyCommitMessage(storyId: string, message: string): string {
  const text = message.trim()
  if (text === storyId) return text
  if (text.startsWith(storyId) && /^[\s:\-–—,.)\]]/.test(text.slice(storyId.length))) return text
  return `${storyId}: ${text}`
}

/**
 * Files of a Working_Tree_Status with uncommitted changes (staged, changed, or
 * untracked, including a rename's original path) that belong to one of
 * `componentIds`. These are the files a retrieve of those components could
 * overwrite (R19.7). Sorted. Pure.
 */
export function uncommittedFilesOf(status: WorkingTreeStatus, componentIds: Iterable<string>): string[] {
  const wanted = new Set(componentIds)
  const out = new Set<string>()
  for (const f of [...status.staged, ...status.changed, ...status.untracked]) {
    for (const p of [f.path, f.origPath]) {
      if (p && wanted.has(componentOf(p).id)) out.add(p)
    }
  }
  return [...out].sort()
}

/* ----------------------------------------------------------------- helpers */

const fail = <R extends string>(reason: R, message: string): Fail<R> => ({ ok: false, reason, message })

function gitError(error: GitError, prefix: string): Fail<'git_error'> & { gitError: GitError } {
  const detail = error.message.trim()
  return { ok: false, reason: 'git_error', message: detail ? `${prefix} ${detail}` : prefix, gitError: error }
}

function git(root: string, args: string[]): Promise<GitRunResult> {
  return runGit({ args, cwd: root, class: 'local' })
}

/** The commit a local branch points at, or null when the branch does not exist or is unborn. */
async function branchTip(root: string, branch: string): Promise<{ ok: true; sha: string | null } | { ok: false; error: GitError }> {
  const res = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  if (res.ok) return { ok: true, sha: res.stdout.trim() || null }
  // `--verify --quiet` exits 1 with no output for a missing ref.
  if (res.error.kind === 'command_failed') return { ok: true, sha: null }
  return { ok: false, error: res.error }
}

function mainMissingMessage(mainBranch: string): string {
  return `The main branch "${mainBranch}" needs at least one commit before you can create a user story.`
}

function repoFail(error: RepoError, prefix: string): Fail<'git_error'> & { gitError: RepoError } {
  const detail = error.message.trim()
  return { ok: false, reason: 'git_error', message: detail ? `${prefix} ${detail}` : prefix, gitError: error }
}

/** One effective config value (local, then global), or null when unset (`config --get` exits 1). */
async function configValue(root: string, key: string): Promise<{ ok: true; value: string | null } | { ok: false; error: GitError }> {
  const res = await git(root, ['config', '--get', key])
  if (res.ok) return { ok: true, value: res.stdout.trim() || null }
  if (res.error.kind === 'command_failed') return { ok: true, value: null }
  return { ok: false, error: res.error }
}

/** The identity fields a commit would be missing (R24.1, R24.2). */
async function missingIdentity(root: string): Promise<{ ok: true; missing: IdentityField[] } | { ok: false; error: GitError }> {
  const missing: IdentityField[] = []
  for (const [field, key] of [['name', 'user.name'], ['email', 'user.email']] as const) {
    const res = await configValue(root, key)
    if (!res.ok) return res
    if (res.value === null) missing.push(field)
  }
  return { ok: true, missing }
}

function identityMessage(missing: IdentityField[]): string {
  const what = missing.length === 2 ? 'name and email' : missing[0]
  return `Git needs your ${what} before committing. Enter them to continue; they are saved to this project's local Git config only.`
}

/** `:(literal)` pathspecs for root-relative paths, each contained in the Project_Root. */
async function literalSpecs(root: string, paths: readonly string[]): Promise<string[] | null> {
  const base = path.resolve(root)
  const out: string[] = []
  for (const p of paths) {
    try {
      const rel = path.relative(base, await resolveProjectPath(base, p)).split(path.sep).join('/')
      if (rel === '') return null
      out.push(`:(literal)${rel}`)
    } catch {
      return null
    }
  }
  return out
}

/**
 * Commits exactly `paths` with `git commit --only`, so anything else already
 * staged stays staged and out of this commit (R19.5). Returns the new HEAD.
 */
async function commitOnly(root: string, paths: string[], message: string): Promise<{ ok: true; sha: string } | { ok: false; error: RepoError }> {
  const specs = await literalSpecs(root, paths)
  if (specs === null) return { ok: false, error: { kind: 'invalid_path', message: 'A file path is outside the project folder.' } }
  const res = await git(root, ['commit', '--only', `--message=${message}`, '--', ...specs])
  if (!res.ok) return { ok: false, error: { kind: res.error.kind, message: res.error.message } }
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  const sha = head.ok ? head.stdout.trim() : ''
  if (sha === '') return { ok: false, error: { kind: 'command_failed', message: 'The commit was created but HEAD could not be read.' } }
  return { ok: true, sha }
}

/** Files git lists (tab-indented) in a "would be overwritten" refusal. */
function filesFromGitMessage(message: string): string[] {
  return message
    .split(/\r?\n/)
    .filter((line) => /^\t\S/.test(line))
    .map((line) => line.trim())
}

/**
 * Pushes the current (Feature_) branch when a Remote is configured (R19.10). The
 * first push sets the upstream on `origin`, or on the first Remote when there is
 * no `origin`. A failed push never undoes the commit.
 */
async function pushFeature(root: string): Promise<StoryPushOutcome> {
  const remotes = await listRemotes(root)
  if (!remotes.ok) return { status: 'failed', message: remotes.error.message }
  if (remotes.value.length === 0) return { status: 'no_remote' }
  const remote = remotes.value.find((r) => r.name === DEFAULT_REMOTE_NAME)?.name ?? remotes.value[0].name
  let res = await gitPush(root)
  if (!res.ok && res.error.kind === 'no_upstream') res = await gitPush(root, { setUpstream: { remote } })
  if (!res.ok) return { status: 'failed', message: res.error.message }
  const pushedTo = res.value.upstream?.split('/', 1)[0] ?? remote
  return { status: 'pushed', remote: pushedTo }
}

/** Components of the working tree against HEAD (Version_Control on, R4.2). */
async function workingTreeChanges(
  root: string,
  packageDirs: PackageDirectory[],
): Promise<{ ok: true; status: WorkingTreeStatus; changes: LocalChange[] } | { ok: false; error: RepoError }> {
  const status = await readStatus(root)
  if (!status.ok) return status
  const present = await listPackageFiles(root, packageDirs)
  return { ok: true, status: status.value, changes: foldWorkingTree(status.value, packageDirs, present) }
}

/** Selected ids that name a real component (not an `unknown:<path>` file), deduplicated. */
function selectedIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== '' && !id.startsWith('unknown:')))]
}

/* ----------------------------------------------------------------- service */

export function createStoryService(deps: StoryServiceDeps = {}): StoryService {
  const storage = deps.storage ?? getStorage
  const lock = deps.lock ?? getProjectLock
  const retrieve = deps.retrieve ?? getProjectRetrieveService

  async function createLocked(
    root: string,
    pipeline: Pipeline,
    input: { projectId: string; title: string; startStageId: string },
  ): Promise<CreateStoryResult> {
    const mainBranch = pipeline.mainBranch
    if (!isValidBranchName(mainBranch).ok) return fail('main_missing_commit', mainMissingMessage(mainBranch))

    // R19.4: the Feature_Branch cannot be branched from a missing or unborn Main_Branch.
    const main = await branchTip(root, mainBranch)
    if (!main.ok) return gitError(main.error, 'The main branch could not be read.')
    if (main.sha === null) return fail('main_missing_commit', mainMissingMessage(mainBranch))

    const existing = await storage().userStories.list(input.projectId)
    const id = nextStoryId(existing.map((s) => s.id))
    const branch = featureBranchName(id)

    // A leftover branch from an interrupted create is adopted only when it still
    // points at the Main_Branch tip (it then equals what we would create).
    const leftover = await branchTip(root, branch)
    if (!leftover.ok) return gitError(leftover.error, `The branch ${branch} could not be read.`)
    let created = false
    if (leftover.sha === null) {
      const res = await git(root, ['branch', branch, main.sha])
      if (!res.ok) return gitError(res.error, `The branch ${branch} could not be created.`)
      created = true
    } else if (leftover.sha !== main.sha) {
      return fail(
        'branch_exists',
        `A branch named ${branch} already exists without a user story and does not match the tip of "${mainBranch}". Rename or remove that branch with your own Git tools, then try again.`,
      )
    }

    try {
      const story = await storage().userStories.create(input)
      return { ok: true, story }
    } catch (error) {
      let note = ''
      if (created) {
        // Safe delete only: `-d` refuses to drop unmerged work. If it is refused,
        // the next create adopts the branch (see the module notes).
        const del = await git(root, ['branch', '-d', branch])
        if (!del.ok) note = ` The branch ${branch} was left in place and will be reused by the next story.`
      }
      const reason = error instanceof Error ? error.message : String(error)
      return fail('git_error', `The user story could not be saved: ${reason}.${note}`)
    }
  }

  type CommitContext = {
    project: LocalProject
    story: UserStory
    branch: string
    packageDirs: PackageDirectory[]
    message: string
    ids: string[]
  }

  /** Checks that need no Git: message, selection, project, Version_Control, story, DX project. */
  async function prepareCommit(
    input: { projectId: string; storyId: string; message: string },
    rawIds: unknown,
  ): Promise<({ ok: true } & CommitContext) | CommitStoryFailure> {
    if (typeof input.message !== 'string' || input.message.trim() === '') {
      return fail('empty_message', 'Enter a commit message.')
    }
    const ids = selectedIds(rawIds)
    if (ids.length === 0) return fail('nothing_selected', 'Select at least one component to commit.')
    const project = await storage().projects.get(input.projectId)
    if (!project) return fail('project_unknown', 'That project does not exist.')
    if (!project.versionControl) return fail('vc_off', 'Turn on version control for this project before committing to a user story.')
    const story = await storage().userStories.get(project.id, input.storyId)
    if (!story) return fail('story_unknown', 'That user story does not exist in this project.')
    const parsed = await readSfdxProject(project.root)
    if (!parsed.ok) return fail('project_unavailable', 'The project folder is missing or is no longer a Salesforce DX project.')
    return {
      ok: true,
      project,
      story,
      branch: featureBranchName(story.id),
      packageDirs: parsed.project.packageDirectories,
      message: storyCommitMessage(story.id, input.message),
      ids,
    }
  }

  /** R24.2: refuse before touching anything when the identity is incomplete. */
  async function checkIdentity(root: string): Promise<CommitStoryFailure | null> {
    const identity = await missingIdentity(root)
    if (!identity.ok) return gitError(identity.error, 'The Git identity could not be read.')
    if (identity.missing.length > 0) {
      return { ok: false, reason: 'identity_required', missing: identity.missing, message: identityMessage(identity.missing) }
    }
    return null
  }

  /** Switches to the Feature_Branch (never forcing); a refused switch lists the files git named. */
  async function switchToFeature(root: string, current: string | null, branch: string): Promise<CommitStoryFailure | null> {
    if (current === branch) return null
    const res = await switchBranch(root, branch)
    if (res.ok) return null
    if (res.error.kind === 'dirty_tree') {
      return { ok: false, reason: 'dirty_conflict', files: filesFromGitMessage(res.error.message), message: res.error.message }
    }
    return repoFail(res.error, `Could not switch to ${branch}.`)
  }

  /** Best-effort return to the branch the Local_User was on, after a refusal that followed the switch. */
  async function switchBack(root: string, original: string | null, branch: string): Promise<void> {
    if (original !== null && original !== branch) await switchBranch(root, original)
  }

  /** Stages and commits `files`, records `ids` on the story, and pushes (R19.5, R19.8, R19.10). */
  async function commitAndRecord(ctx: CommitContext, files: string[], ids: string[]): Promise<CommitStoryResult> {
    const root = ctx.project.root
    const staged = await stage(root, files)
    if (!staged.ok) return repoFail(staged.error, 'The selected files could not be staged.')
    const committed = await commitOnly(root, files, ctx.message)
    if (!committed.ok) return repoFail(committed.error, `The commit to ${ctx.branch} failed.`)
    const story = await storage().userStories.addChanges(ctx.project.id, ctx.story.id, ids)
    const push = await pushFeature(root)
    return { ok: true, story, committed: [...ids].sort(), sha: committed.sha, branch: ctx.branch, push }
  }

  async function commitLocalLocked(ctx: CommitContext): Promise<CommitStoryResult> {
    const root = ctx.project.root
    const identity = await checkIdentity(root)
    if (identity) return identity

    const wanted = new Set(ctx.ids)
    const deletedIn = (changes: LocalChange[]) => changes.filter((c) => wanted.has(c.id) && c.class === 'deleted').map((c) => c.id)
    const deletedMessage = (ids: string[]) =>
      `Deleting components is out of scope for user stories, so these deleted components cannot be committed: ${ids.join(', ')}.`

    // R19.9, checked against the current checkout before anything moves.
    const before = await workingTreeChanges(root, ctx.packageDirs)
    if (!before.ok) return repoFail(before.error, 'The working tree could not be read.')
    const deletedBefore = deletedIn(before.changes)
    if (deletedBefore.length > 0) return { ok: false, reason: 'deleted_selected', ids: deletedBefore, message: deletedMessage(deletedBefore) }

    const original = before.status.currentBranch
    const switched = await switchToFeature(root, original, ctx.branch)
    if (switched) return switched

    // Uncommitted changes carry over the switch; measure them against the Feature_Branch.
    const after = await workingTreeChanges(root, ctx.packageDirs)
    if (!after.ok) return repoFail(after.error, 'The working tree could not be read.')
    const deletedAfter = deletedIn(after.changes)
    if (deletedAfter.length > 0) {
      await switchBack(root, original, ctx.branch)
      return { ok: false, reason: 'deleted_selected', ids: deletedAfter, message: deletedMessage(deletedAfter) }
    }
    const selected = after.changes.filter((c) => wanted.has(c.id))
    const files = [...new Set(selected.flatMap((c) => c.files.map((f) => f.path)))].sort()
    if (files.length === 0) {
      await switchBack(root, original, ctx.branch)
      return fail('nothing_selected', `None of the selected components has a change to commit to ${ctx.branch}.`)
    }
    return commitAndRecord(ctx, files, selected.map((c) => c.id))
  }

  async function commitFromOrgLocked(ctx: CommitContext, sourceEnvId: string): Promise<CommitStoryResult> {
    const root = ctx.project.root
    const identity = await checkIdentity(root)
    if (identity) return identity

    const status = await readStatus(root)
    if (!status.ok) return repoFail(status.error, 'The working tree could not be read.')
    // R19.7: the retrieve rewrites the selected components' files; refuse if any is uncommitted.
    const dirty = uncommittedFilesOf(status.value, ctx.ids)
    if (dirty.length > 0) {
      return {
        ok: false,
        reason: 'dirty_conflict',
        files: dirty,
        message: `The retrieve would overwrite files with uncommitted changes: ${dirty.join(', ')}. Commit or undo those changes first.`,
      }
    }

    const original = status.value.currentBranch
    const switched = await switchToFeature(root, original, ctx.branch)
    if (switched) return switched

    const started = await retrieve().start({
      projectId: ctx.project.id,
      sourceEnvId,
      selection: { kind: 'changes', changeIds: ctx.ids },
    })
    if (!started.ok) {
      await switchBack(root, original, ctx.branch)
      if (started.reason === 'deleted_changes') {
        return {
          ok: false,
          reason: 'deleted_selected',
          ids: started.ids,
          message: `Deleting components is out of scope for user stories, so these deleted components cannot be committed: ${started.ids.join(', ')}.`,
        }
      }
      return { ok: false, reason: 'retrieve_failed', retrieveReason: started.reason, message: started.message }
    }
    const job = await started.done
    if (job.status !== 'succeeded') {
      // The retrieve restores the files it changed (R3.5), so switching back is safe.
      await switchBack(root, original, ctx.branch)
      return { ok: false, reason: 'retrieve_failed', retrieveReason: 'retrieve_failed', message: job.message ?? 'The retrieve failed.' }
    }

    // Stage only the retrieved components' files; commit those that now differ from the branch.
    const retrieved = new Set(job.componentIds)
    const after = await workingTreeChanges(root, ctx.packageDirs)
    if (!after.ok) return repoFail(after.error, 'The working tree could not be read.')
    const changed = after.changes.filter((c) => retrieved.has(c.id) && c.class !== 'deleted')
    const files = [...new Set(changed.flatMap((c) => c.files.filter((f) => f.class !== 'deleted').map((f) => f.path)))].sort()
    if (files.length === 0) {
      return fail('nothing_selected', `The retrieved components already match ${ctx.branch}; there is nothing to commit.`)
    }
    return commitAndRecord(ctx, files, changed.map((c) => c.id))
  }

  return {
    list: (projectId) => storage().userStories.list(projectId),

    async commitLocal(input) {
      const ctx = await prepareCommit(input, input.componentIds)
      if (!ctx.ok) return ctx
      const res = await lock().withLock(ctx.project.id, 'story.commit', () => commitLocalLocked(ctx))
      return res.ok ? res.value : res
    },

    async commitFromOrg(input) {
      const ctx = await prepareCommit(input, input.changeIds)
      if (!ctx.ok) return ctx
      const res = await lock().withLock(ctx.project.id, 'story.commit', () => commitFromOrgLocked(ctx, input.sourceEnvId))
      return res.ok ? res.value : res
    },

    async create(input) {
      const title = validateStoryTitle(input.title)
      if (!title.ok) return title

      const project = await storage().projects.get(input.projectId)
      if (!project) return fail('project_unknown', 'That project does not exist.')
      if (!project.versionControl) {
        return fail('vc_off', 'Turn on version control for this project before creating user stories.')
      }

      const pipeline = await storage().pipelines.get(project.id)
      if (!pipeline || pipeline.stages.length === 0) {
        return fail('no_pipeline', 'Set up a pipeline for this project before creating user stories.')
      }

      // R19.1, R2.9: the default start stage is the first offered starting
      // stage (`startingStages`). An explicit start stage may be any stage of
      // the pipeline, as before.
      const startStageId = input.startStageId ?? startingStages(pipeline)[0]?.id ?? pipeline.stages[0].id
      if (!pipeline.stages.some((s) => s.id === startStageId)) {
        return fail('invalid_stage', 'The starting stage is not a stage of this project’s pipeline.')
      }

      const res = await lock().withLock(project.id, 'story.create', () =>
        createLocked(project.root, pipeline, { projectId: project.id, title: title.title, startStageId }),
      )
      return res.ok ? res.value : res
    },
  }
}

const SERVICE_KEY = Symbol.for('opendeploy.storyService')
type ServiceHolder = { [SERVICE_KEY]?: StoryService }
const globalHolder = globalThis as ServiceHolder

/** The process-wide StoryService (kept on globalThis so dev reloads share it). */
export function getStoryService(): StoryService {
  globalHolder[SERVICE_KEY] ??= createStoryService()
  return globalHolder[SERVICE_KEY]
}
