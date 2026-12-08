/**
 * Version control mode (design "Version control mode", R7, R12.4, R24).
 *
 * The one module that turns Version_Control on or off for a Local_Project and
 * that writes a Git_Identity. Three ways to turn it on:
 * - `init`: the Project_Root is not a Git_Repository yet → `git init -b main`
 *   and an initial commit on `main` (R7.2). The commit needs an identity, so when
 *   none is effective and the caller supplied none, nothing is touched and an
 *   `identity_required` result names the missing values (R24.1, R24.2).
 * - `adopt`: the Project_Root is already the top level of a Git_Repository → no
 *   reinit; the Main_Branch is read from the repository (R7.3).
 * - `clone`: a remote URL plus an empty destination under a chosen parent →
 *   `git clone`, then the folder is registered as a Local_Project and the
 *   redacted Remote URL is stored (R7.4, R8.7).
 *
 * `disable` flips the flag only: `.git`, the files, the Retrieve_Snapshot, Git
 * settings, and pipeline data stay, so a later `adopt` finds everything intact
 * (R7.5, R7.6, R12.4). Every change is per project (R7.7).
 *
 * Identity is written only with `git config --local` (R24.3, R24.4). Every Git
 * action on a registered project holds its Project_Lock (R14.11). Nothing here
 * throws for expected failures; each result is typed.
 */

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import { getProjectLock, type ProjectBusy, type ProjectLock } from '@/lib/projects/lock'
import { isInsideStaging, ProjectPathError, realProjectRoot } from '@/lib/projects/path'
import {
  createProjectRegistry,
  describeLabelRule,
  projectFolderName,
  validateProjectLabel,
  type ProjectRegistry,
} from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { getStorage, type OrgSourceMode, type Storage } from '@/lib/storage'
import { redactRemoteUrl } from './redact'
import { CREDENTIALS_NOTE, listBranches, listRemotes } from './repo'
import { validateRemoteUrl } from './refs'
import { runGit, type GitError, type GitRunOptions, type GitRunResult } from './runner'

/* ------------------------------------------------------------------ types */

export const DEFAULT_MAIN_BRANCH = 'main'
export const INITIAL_COMMIT_MESSAGE = 'Initial commit'
export const DEFAULT_REMOTE_NAME = 'origin'

export type GitIdentityInput = { name: string; email: string }

export type EnableVcInput =
  /** R7.2. `identity` answers the prompt when no effective identity exists (R24.2). */
  | { kind: 'init'; projectId: string; identity?: GitIdentityInput }
  | { kind: 'adopt'; projectId: string } // R7.3
  | { kind: 'clone'; parentDir: string; label: string; remoteUrl: string } // R7.4 + register

export type IdentityField = 'name' | 'email'

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type IdentityRule = 'empty_name' | 'bad_email'

export type VcFailure =
  | Fail<'project_unknown'>
  | Fail<'unavailable'> // Project_Root missing or no longer a Salesforce DX project (R1.7)
  | (Fail<'git_failed'> & { gitError: GitError })

export type EnableVcFailure =
  | VcFailure
  | ProjectBusy
  | Fail<'not_empty'> // clone destination already contains files (R1.5)
  | Fail<'already_repo'> // init on a folder that is already a Git_Repository
  | Fail<'not_a_repo'> // adopt on a folder that is not the top level of a Git_Repository
  | Fail<'invalid_remote'> // remote URL rejected by validateRemoteUrl
  | Fail<'invalid_label'>
  | Fail<'invalid_path'>
  | Fail<'register_failed'> // cloned, but the folder could not be registered
  | Fail<IdentityRule> // supplied identity failed validation (R24.5)
  | (Fail<'identity_required'> & { missing: IdentityField[] }) // R24.2

export type EnableVcResult = { ok: true; projectId: string; mainBranch: string } | EnableVcFailure

export type DisableVcResult = { ok: true } | VcFailure | ProjectBusy

export type IdentityResult = { ok: true; name: string | null; email: string | null } | VcFailure

export type SetIdentityResult = { ok: true } | Fail<IdentityRule> | VcFailure | ProjectBusy

export type IdentityValidation = { ok: true; name: string; email: string } | Fail<IdentityRule>

export interface VersionControlService {
  /** Turns VC on one of three ways. Sets projects.version_control on success (R7.1–R7.4). */
  enable(input: EnableVcInput): Promise<EnableVcResult>
  /** Flips the flag only; never touches `.git`, files, or stored data (R7.5, R7.6, R12.4). */
  disable(projectId: string): Promise<DisableVcResult>
  /** Effective user.name/user.email for the repository, so a global identity counts (R24.1). */
  readIdentity(projectId: string): Promise<IdentityResult>
  /** Validates, then writes the identity with `git config --local` only (R24.3–R24.5). */
  setIdentity(projectId: string, name: string, email: string): Promise<SetIdentityResult>
}

export type VersionControlDeps = {
  storage?: () => Storage
  /** Which mode's projects to use. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** Data_Directory holding the `staging` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  registry?: () => ProjectRegistry
  lock?: () => ProjectLock
  /** Whether `file://` remote URLs are allowed. Defaults to sample mode only (R16.1). */
  allowFileRemote?: () => boolean
}

/* ----------------------------------------------------------- pure helpers */

/**
 * Accepts when the name is non-empty after trimming and the email contains
 * exactly one `@` (R24.5). Returns the trimmed values to write.
 */
export function validateIdentity(name: string, email: string): IdentityValidation {
  const trimmedName = typeof name === 'string' ? name.trim() : ''
  if (trimmedName === '') return { ok: false, reason: 'empty_name', message: 'Enter a name for Git commits.' }
  const rawEmail = typeof email === 'string' ? email : ''
  if (rawEmail.split('@').length !== 2) {
    return { ok: false, reason: 'bad_email', message: 'The email must contain exactly one "@".' }
  }
  return { ok: true, name: trimmedName, email: rawEmail.trim() }
}

/**
 * The config commands that persist a Git_Identity: always `--local`, never
 * `--global` or `--system` (R24.3, R24.4, Property 16). The `--` ends the
 * options, so a value that looks like a flag is stored as text.
 */
export function identityConfigCommands(name: string, email: string): string[][] {
  return [
    ['config', '--local', '--', 'user.name', name],
    ['config', '--local', '--', 'user.email', email],
  ]
}

/* ----------------------------------------------------------------- helpers */

const fail = <R extends string>(reason: R, message: string): Fail<R> => ({ ok: false, reason, message })

function gitFailed(error: GitError, prefix?: string): Fail<'git_failed'> & { gitError: GitError } {
  let message = error.message.trim() || 'The Git command failed.'
  if (error.kind === 'auth_failed') message = `${message}\n${CREDENTIALS_NOTE}`
  if (prefix) message = `${prefix} ${message}`
  return { ok: false, reason: 'git_failed', message, gitError: error }
}

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a)
  const y = path.resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

function isWithinPath(base: string, target: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
  const rel = path.relative(norm(base), norm(target))
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
}

function git(cwd: string, args: string[], options?: GitRunOptions): Promise<GitRunResult> {
  return runGit({ args, cwd, class: args[0] === 'clone' ? 'network' : 'local' }, options)
}

/** One config value, or null when it is unset (git exits 1 with no output). */
async function readConfig(
  cwd: string,
  args: string[],
  options?: GitRunOptions,
): Promise<{ ok: true; value: string | null } | { ok: false; error: GitError }> {
  const res = await git(cwd, args, options)
  if (res.ok) return { ok: true, value: res.stdout.trim() || null }
  if (res.error.kind === 'command_failed' || res.error.kind === 'not_a_repo') return { ok: true, value: null }
  return { ok: false, error: res.error }
}

type RepoState = { kind: 'none' } | { kind: 'top' } | { kind: 'nested'; top: string } | { kind: 'error'; error: GitError }

/** Whether `root` is the top level of a Git_Repository, inside one, or neither. */
async function repoState(root: string, options?: GitRunOptions): Promise<RepoState> {
  const res = await git(root, ['rev-parse', '--show-toplevel'], options)
  if (!res.ok) return res.error.kind === 'not_a_repo' ? { kind: 'none' } : { kind: 'error', error: res.error }
  const top = res.stdout.trim()
  if (top === '') return { kind: 'none' } // e.g. inside a .git folder
  let realTop = top
  try {
    realTop = await realProjectRoot(top)
  } catch {
    // Keep git's spelling; the comparison below then simply fails.
  }
  return samePath(realTop, root) ? { kind: 'top' } : { kind: 'nested', top: realTop }
}

/**
 * The Main_Branch of an existing repository: the stored one when it still
 * exists, else the current branch (unborn included), else `main`/`master`, else
 * the first branch (R7.3).
 */
async function readMainBranch(root: string, stored: string | null): Promise<string> {
  const branches = await listBranches(root)
  if (!branches.ok) return stored ?? DEFAULT_MAIN_BRANCH
  const names = branches.value.map((b) => b.name)
  if (stored !== null && names.includes(stored)) return stored
  const current = branches.value.find((b) => b.current)?.name
  if (current) return current
  for (const candidate of [DEFAULT_MAIN_BRANCH, 'master']) if (names.includes(candidate)) return candidate
  return names[0] ?? DEFAULT_MAIN_BRANCH
}

/** The Remote to remember: `origin` when present, else the first, with its URL redacted (R8.7). */
async function readRemote(root: string): Promise<{ remoteName: string | null; remoteUrl: string | null }> {
  const remotes = await listRemotes(root)
  if (!remotes.ok || remotes.value.length === 0) return { remoteName: null, remoteUrl: null }
  const chosen = remotes.value.find((r) => r.name === DEFAULT_REMOTE_NAME) ?? remotes.value[0]
  const url = chosen.fetchUrl ?? chosen.pushUrl
  return { remoteName: chosen.name, remoteUrl: url === null ? null : redactRemoteUrl(url) }
}

/** True when both identity values are set in the repository's own local config. */
async function hasLocalIdentity(root: string): Promise<boolean> {
  const name = await readConfig(root, ['config', '--local', '--get', 'user.name'])
  const email = await readConfig(root, ['config', '--local', '--get', 'user.email'])
  return name.ok && email.ok && name.value !== null && email.value !== null
}

/** Effective identity (local, then global): what a commit would use (R24.1). */
async function effectiveIdentity(
  root: string,
): Promise<{ ok: true; name: string | null; email: string | null } | { ok: false; error: GitError }> {
  const name = await readConfig(root, ['config', '--get', 'user.name'])
  if (!name.ok) return name
  const email = await readConfig(root, ['config', '--get', 'user.email'])
  if (!email.ok) return email
  return { ok: true, name: name.value, email: email.value }
}

/** Writes a validated identity with `git config --local` (R24.3). */
async function writeIdentity(root: string, name: string, email: string): Promise<GitError | null> {
  for (const args of identityConfigCommands(name, email)) {
    const res = await git(root, args)
    if (!res.ok) return res.error
  }
  return null
}

function missingFields(identity: { name: string | null; email: string | null }): IdentityField[] {
  const missing: IdentityField[] = []
  if (identity.name === null) missing.push('name')
  if (identity.email === null) missing.push('email')
  return missing
}

function describeMissing(missing: IdentityField[]): string {
  const what = missing.length === 2 ? 'name and email' : missing[0]
  return `Git needs your ${what} before the first commit. Enter them to continue; they are saved to this project's local Git config only.`
}

/* ----------------------------------------------------------------- service */

export function createVersionControlService(deps: VersionControlDeps = {}): VersionControlService {
  const storage = deps.storage ?? getStorage
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const registry = deps.registry ?? (() => createProjectRegistry({ storage, mode, dataDir }))
  const lock = deps.lock ?? getProjectLock
  const allowFileRemote = deps.allowFileRemote ?? (() => mode() === 'sample')

  /** The project of the current mode, checked to be available. */
  async function availableProject(projectId: string): Promise<{ ok: true; project: LocalProject } | VcFailure> {
    const reg = registry()
    const project = await reg.get(projectId)
    if (!project) return fail('project_unknown', 'That project does not exist.')
    const availability = await reg.availability(project)
    if (!availability.available) {
      const message =
        availability.reason === 'missing_root'
          ? `The project folder ${project.root} is missing.`
          : `The project folder ${project.root} is no longer a Salesforce DX project.`
      return fail('unavailable', message)
    }
    return { ok: true, project }
  }

  /** Turns the flag on and records the Git settings (R7.1). */
  async function markEnabled(
    project: LocalProject,
    settings: { mainBranch: string; remoteName: string | null; remoteUrl: string | null; identitySet: boolean },
  ): Promise<void> {
    await storage().projectGit.save({
      projectId: project.id,
      remoteName: settings.remoteName,
      remoteUrl: settings.remoteUrl === null ? null : redactRemoteUrl(settings.remoteUrl),
      mainBranch: settings.mainBranch,
      identitySet: settings.identitySet,
      updatedAt: new Date().toISOString(),
    })
    await storage().projects.setVersionControl(project.id, true)
  }

  async function enableInit(project: LocalProject, identity: GitIdentityInput | undefined): Promise<EnableVcResult> {
    const root = project.root
    const state = await repoState(root)
    if (state.kind === 'error') return gitFailed(state.error)
    if (state.kind === 'top') {
      return fail('already_repo', 'The project folder is already a Git repository. Adopt it instead.')
    }

    // Identity first, before anything is written (R24.1, R24.2, R24.5).
    let supplied: { name: string; email: string } | null = null
    if (identity !== undefined) {
      const valid = validateIdentity(identity.name, identity.email)
      if (!valid.ok) return valid
      supplied = { name: valid.name, email: valid.email }
    } else {
      const effective = await effectiveIdentity(root)
      if (!effective.ok) return gitFailed(effective.error)
      const missing = missingFields(effective)
      if (missing.length > 0) return { ok: false, reason: 'identity_required', message: describeMissing(missing), missing }
    }

    const init = await git(root, ['init', '-b', DEFAULT_MAIN_BRANCH])
    if (!init.ok) return gitFailed(init.error)

    const leftover = 'Git was initialized in the project folder, but the initial commit was not made; adopt the repository after fixing this.'
    if (supplied !== null) {
      const error = await writeIdentity(root, supplied.name, supplied.email)
      if (error) return gitFailed(error, leftover)
    }
    const add = await git(root, ['add', '--all'])
    if (!add.ok) return gitFailed(add.error, leftover)
    const commit = await git(root, ['commit', '--allow-empty', `--message=${INITIAL_COMMIT_MESSAGE}`])
    if (!commit.ok) return gitFailed(commit.error, leftover)

    await markEnabled(project, {
      mainBranch: DEFAULT_MAIN_BRANCH,
      remoteName: null,
      remoteUrl: null,
      identitySet: await hasLocalIdentity(root),
    })
    return { ok: true, projectId: project.id, mainBranch: DEFAULT_MAIN_BRANCH }
  }

  async function enableAdopt(project: LocalProject): Promise<EnableVcResult> {
    const root = project.root
    const state = await repoState(root)
    if (state.kind === 'error') return gitFailed(state.error)
    if (state.kind === 'none') {
      return fail('not_a_repo', 'The project folder is not a Git repository. Initialize one instead.')
    }
    if (state.kind === 'nested') {
      return fail(
        'not_a_repo',
        `The project folder is inside the Git repository at ${state.top}, not at its top level. Initialize a repository in the project folder instead.`,
      )
    }
    const stored = await storage().projectGit.get(project.id)
    const mainBranch = await readMainBranch(root, stored?.mainBranch ?? null)
    const remote = await readRemote(root)
    await markEnabled(project, { mainBranch, ...remote, identitySet: await hasLocalIdentity(root) })
    return { ok: true, projectId: project.id, mainBranch }
  }

  async function enableClone(input: Extract<EnableVcInput, { kind: 'clone' }>): Promise<EnableVcResult> {
    const remoteUrl = typeof input.remoteUrl === 'string' ? input.remoteUrl.trim() : ''
    const urlCheck = validateRemoteUrl(remoteUrl, { allowFile: allowFileRemote() })
    if (!urlCheck.ok) return fail('invalid_remote', urlCheck.reason)

    const projects = await storage().projects.list({ mode: mode() })
    const label = validateProjectLabel(input.label, projects.map((p) => p.label))
    if (!label.ok) return fail('invalid_label', describeLabelRule(label.rule))
    const folder = projectFolderName(label.label)
    if (folder === null) {
      return fail('invalid_label', 'The label cannot be used as a folder name. Choose another label.')
    }

    let parent: string
    try {
      parent = await realProjectRoot(input.parentDir)
    } catch (error) {
      return fail('invalid_path', error instanceof ProjectPathError ? error.message : 'The folder path is not valid.')
    }
    const target = path.join(parent, folder)
    if (isInsideStaging(target, dataDir())) {
      return fail('invalid_path', 'A project cannot live inside the staging folder.')
    }
    const owner = projects.find((p) => samePath(p.root, target) || isWithinPath(p.root, target))
    if (owner) return fail('invalid_path', `The folder is inside the project "${owner.label}" (${owner.root}).`)

    // R1.5: an existing destination must be an empty folder.
    try {
      const info = await stat(target)
      if (!info.isDirectory() || (await readdir(target)).length > 0) {
        return fail('not_empty', `The folder ${target} already contains files.`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return fail('invalid_path', `The folder ${target} cannot be read.`)
      }
    }

    // The target is not registered yet, so the runner checks the parent instead.
    const clone = await git(parent, ['clone', '--', remoteUrl, target], { allowedRoots: [parent] })
    if (!clone.ok) return gitFailed(clone.error)

    const registered = await registry().register({ root: target, label: label.label })
    if (!registered.ok) {
      return fail('register_failed', `${registered.message} The cloned folder was left at ${target}.`)
    }
    const project = registered.project
    const mainBranch = await readMainBranch(project.root, null)
    await markEnabled(project, {
      mainBranch,
      remoteName: DEFAULT_REMOTE_NAME,
      remoteUrl,
      identitySet: await hasLocalIdentity(project.root),
    })
    return { ok: true, projectId: project.id, mainBranch }
  }

  return {
    async enable(input) {
      if (input.kind === 'clone') return enableClone(input)
      const found = await availableProject(input.projectId)
      if (!found.ok) return found
      const held = await lock().withLock(found.project.id, `git.vc.${input.kind}`, () =>
        input.kind === 'init' ? enableInit(found.project, input.identity) : enableAdopt(found.project),
      )
      return held.ok ? held.value : held
    },

    async disable(projectId) {
      const project = await registry().get(projectId)
      if (!project) return fail('project_unknown', 'That project does not exist.')
      const held = await lock().withLock(project.id, 'git.vc.off', () =>
        storage().projects.setVersionControl(project.id, false),
      )
      return held.ok ? { ok: true } : held
    },

    async readIdentity(projectId) {
      const found = await availableProject(projectId)
      if (!found.ok) return found
      const identity = await effectiveIdentity(found.project.root)
      return identity.ok ? identity : gitFailed(identity.error)
    },

    async setIdentity(projectId, name, email) {
      const valid = validateIdentity(name, email)
      if (!valid.ok) return valid
      const found = await availableProject(projectId)
      if (!found.ok) return found
      const project = found.project
      const held = await lock().withLock(project.id, 'git.identity', async (): Promise<SetIdentityResult> => {
        const error = await writeIdentity(project.root, valid.name, valid.email)
        if (error) return gitFailed(error)
        const settings = await storage().projectGit.get(project.id)
        if (settings) {
          await storage().projectGit.save({ ...settings, identitySet: true, updatedAt: new Date().toISOString() })
        }
        return { ok: true }
      })
      return held.ok ? held.value : held
    },
  }
}

let defaultService: VersionControlService | null = null

/** The service for the running app, using the configured storage, mode, and Project_Lock. */
export function getVersionControlService(): VersionControlService {
  defaultService ??= createVersionControlService()
  return defaultService
}
