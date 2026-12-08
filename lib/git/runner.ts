/**
 * Git_Runner: runs one `git` command as a child process (design "Git_Runner",
 * R8.1, R8.2, R8.5, R8.6, R8.7, R8.8).
 *
 * - The argument list passes `checkGitArgs` before anything is spawned (R8.8).
 * - The working directory must sit inside an allowed root: a registered
 *   Project_Root or that project's `<dataDir>/worktrees/<projectId>/` folder by
 *   default (R8.2). Clone passes its parent folder explicitly.
 * - Spawned without a shell, with the fixed `-c core.quotepath=off -c color.ui=false`
 *   base flags prepended after the allow-list check (R8.1).
 * - A non-interactive environment overlay: no credential prompts, `LC_ALL=C`
 *   for parseable messages, and no optional locks for `status` (R8.8).
 * - 30 s for local commands and 300 s for network commands; on expiry the whole
 *   process tree is killed (R8.5).
 * - At most MAX_CONCURRENT_GIT processes run at once, independent of the CLI_Runner.
 * - stdout and stderr are redacted before they are interpreted or returned (R8.7).
 * - Never throws; every failure is a typed GitError (R8.6).
 */

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import { isSafeWorktreeSegment, projectWorktreesDir } from '@/lib/pipeline/worktree-paths'
import { resolveProjectPath } from '@/lib/projects/path'
import { getStorage } from '@/lib/storage'
import type { Storage } from '@/lib/storage/types'
import { checkGitArgs } from './allow'
import { getGitLocation, type GitLocation } from './locate'
import { redactGitText } from './redact'

export type GitCommandClass = 'local' | 'network' // network = clone, fetch, pull, push

export type GitCommand = {
  /** The subcommand and its arguments, without the executable or base flags. Validated against the allow-list. */
  args: string[]
  /**
   * Must resolve inside an allowed root (R8.2): a registered Project_Root, or
   * that project's `<dataDir>/worktrees/<projectId>/` folder, by default. For
   * clone, the caller passes the target's parent as `allowedRoots`.
   */
  cwd: string
  /** 'local' → 30 s, 'network' → 300 s unless overridden (R8.5). */
  class: GitCommandClass
  timeoutMs?: number
}

export type GitRunOptions = {
  /**
   * Replaces the registered-root lookup for this call. Used by clone, whose
   * target is not registered yet, so its empty parent folder is checked instead.
   */
  allowedRoots?: readonly string[]
}

export type GitErrorKind =
  | 'not_installed' // git not found (R8.1)
  | 'not_allowed' // the allow-list rejected the arguments before spawn (R8.8)
  | 'bad_cwd' // cwd outside every allowed root, or not an existing folder (R8.2)
  | 'timeout' // exceeded the command timeout (R8.5)
  | 'auth_failed' // remote rejected credentials (R11.4)
  | 'not_a_repo' // cwd is not a Git_Repository
  | 'conflict' // merge/pull produced conflicts (R11.5, R21)
  | 'non_fast_forward' // pull/push not a fast-forward (R11)
  | 'dirty_tree' // switch/operation refused by uncommitted changes (R10.7)
  | 'command_failed' // any other non-zero exit (R8.6)

/** `message` is already redacted. */
export type GitError = { kind: GitErrorKind; message: string }

export type GitRunResult =
  | { ok: true; stdout: string; stderr: string; warnings: string[] }
  | { ok: false; error: GitError }

export const MAX_CONCURRENT_GIT = 3
export const LOCAL_TIMEOUT_MS = 30_000
export const NETWORK_TIMEOUT_MS = 300_000
export const GIT_INSTALL_URL = 'https://git-scm.com/downloads'

/** Prepended to every command after the allow-list check, so paths come back verbatim and without colour. */
export const GIT_BASE_FLAGS = ['-c', 'core.quotepath=off', '-c', 'color.ui=false'] as const

/** Fixed non-interactive overlay on the inherited environment. */
export const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  LC_ALL: 'C',
} as const

/**
 * Inherited variables that would point git at a different repository, index,
 * or object store than the checked `cwd`, so they are removed (R8.2).
 */
const REPO_REDIRECT_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
] as const

/**
 * Inherited variables that make git ask a program for credentials. An IDE
 * terminal (VS Code, Kiro) points these at its own credential dialog, which
 * would pop up and hold the command until it times out instead of failing
 * with `auth_failed` (R8.8, R11.4). The Local_User's own `credential.helper`
 * and `core.askPass` live in git config, not the environment, so they still work.
 */
const ASKPASS_VARS = ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE'] as const
const ASKPASS_PREFIX = 'VSCODE_GIT_'

const STRIPPED_VARS: ReadonlySet<string> = new Set([...REPO_REDIRECT_VARS, ...ASKPASS_VARS])

/** True for an inherited variable that `gitEnv` removes. Case-insensitive, as Windows environment names are. */
function isStrippedVar(name: string): boolean {
  const upper = name.toUpperCase()
  return STRIPPED_VARS.has(upper) || upper.startsWith(ASKPASS_PREFIX)
}

/**
 * The environment for one command: `process.env` without repository-redirect
 * and askpass variables, plus the overlay, and `GIT_OPTIONAL_LOCKS=0` for `status`.
 */
export function gitEnv(
  args: readonly string[],
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(base)) {
    if (!isStrippedVar(name)) env[name] = value
  }
  Object.assign(env, GIT_ENV)
  if (args[0] === 'status') env.GIT_OPTIONAL_LOCKS = '0'
  return env
}

/* ------------------------------------------------------------ containment */

/** Returns the folders a command's `cwd` may sit in. */
export type GitRootsResolver = () => Promise<readonly string[]>

/**
 * The allowed roots for one storage and Data_Directory: every registered
 * Project_Root, in both modes, and each registered project's Promotion_Worktree
 * folder `<dataDir>/worktrees/<projectId>/` (amended R8.2). Containment is still
 * checked per root by `resolveProjectPath`, so a cwd in another project's
 * worktree folder, or in `<dataDir>/worktrees` itself, is rejected.
 */
export async function gitRootsFor(storage: Pick<Storage, 'projects'>, dataDir: string): Promise<string[]> {
  const [cli, sample] = await Promise.all([
    storage.projects.list({ mode: 'cli' }),
    storage.projects.list({ mode: 'sample' }),
  ])
  const projects = [...cli, ...sample]
  const worktreeFolders = projects
    .filter((project) => isSafeWorktreeSegment(project.id))
    .map((project) => projectWorktreesDir(dataDir, project.id))
  return [...projects.map((project) => project.root), ...worktreeFolders]
}

/** The default allowed roots: `gitRootsFor` the process-wide storage and configured Data_Directory (R8.2). */
export async function registeredGitRoots(): Promise<string[]> {
  return gitRootsFor(getStorage(), getConfig().dataDir)
}

let rootsResolver: GitRootsResolver = registeredGitRoots

/** Replaces the allowed-roots lookup (tests, Part 2b wiring). `null` restores the default. */
export function setGitRootsResolver(resolver: GitRootsResolver | null): void {
  rootsResolver = resolver ?? registeredGitRoots
}

/** The resolved `cwd` when it lies inside one of `roots` (lexically and by real path), else null. */
async function containedCwd(cwd: string, roots: readonly string[]): Promise<string | null> {
  if (typeof cwd !== 'string' || cwd === '' || !path.isAbsolute(cwd)) return null
  for (const root of roots) {
    try {
      return await resolveProjectPath(root, cwd)
    } catch {
      // Outside this root (or an invalid root); try the next one.
    }
  }
  return null
}

/* ---------------------------------------------------------------- semaphore */

let active = 0
const waiting: Array<() => void> = []

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT_GIT) {
    active++
    return
  }
  await new Promise<void>((resolve) => waiting.push(resolve))
}

function release(): void {
  const next = waiting.shift()
  if (next) next() // the slot passes directly to the next waiter
  else active--
}

/* ----------------------------------------------------------------- helpers */

function failure(kind: GitErrorKind, message: string): GitRunResult {
  return { ok: false, error: { kind, message: redactGitText(message) } }
}

function notInstalled(message: string): GitRunResult {
  return failure('not_installed', `${message} Install it from ${GIT_INSTALL_URL}.`)
}

/**
 * Kills the process and its children: taskkill /T /F on Windows, SIGKILL to the
 * group elsewhere. The same approach as the CLI_Runner's process-tree kill.
 */
function killTree(pid: number | undefined, fallback: () => void): void {
  if (pid === undefined) {
    fallback()
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.on('error', fallback)
    killer.on('exit', (code) => {
      if (code !== 0) fallback()
    })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL') // the child leads its own process group (detached)
  } catch {
    fallback()
  }
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
}

/** The most telling line: the first `fatal:`/`error:` line, else the first line. */
function headline(text: string): string {
  const all = lines(text)
  return all.find((line) => /^(fatal|error):/i.test(line.trim())) ?? all[0] ?? ''
}

/** `LC_ALL=C` message fragments mapped to error kinds, checked in order. */
const CLASSIFIERS: ReadonlyArray<[GitErrorKind, RegExp]> = [
  ['auth_failed', /could not read Username|could not read Password|Authentication failed|terminal prompts disabled/i],
  ['not_a_repo', /not a git repository/i],
  ['conflict', /CONFLICT|Automatic merge failed/],
  ['non_fast_forward', /Not possible to fast-forward|non-fast-forward/i],
  ['dirty_tree', /would be overwritten|Your local changes/i],
]

/**
 * Picks a GitErrorKind for a non-zero exit from redacted output. Merge prints its
 * CONFLICT lines on stdout, so stdout is checked after stderr.
 */
export function classifyGitFailure(exitCode: number | null, stderr: string, stdout = ''): GitError {
  const combined = `${stderr}\n${stdout}`
  for (const [kind, pattern] of CLASSIFIERS) {
    if (pattern.test(combined)) {
      const message = stderr.trim() || stdout.trim()
      return { kind, message }
    }
  }
  const message = headline(stderr) || headline(stdout) || `git exited with code ${exitCode ?? 'unknown'}.`
  return { kind: 'command_failed', message }
}

function warningsOf(stderr: string): string[] {
  return lines(stderr).filter((line) => /^warning:/i.test(line.trim()))
}

/* ------------------------------------------------------------------ runner */

function spawnGit(location: GitLocation, command: GitCommand, cwd: string, timeoutMs: number): Promise<GitRunResult> {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32'
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(location.executable, [...location.prefixArgs, ...GIT_BASE_FLAGS, ...command.args], {
        shell: false,
        windowsHide: true,
        // A separate process group lets the timeout kill grandchildren too. On
        // Windows, taskkill /T walks the tree instead, and detached would open a console.
        detached: !isWindows,
        cwd,
        env: gitEnv(command.args) as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve(notInstalled(`Git could not be started: ${(error as Error).message}.`))
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => (stdout += chunk))
    child.stderr?.on('data', (chunk: string) => (stderr += chunk))

    const finish = (result: GitRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid, () => child.kill('SIGKILL'))
    }, timeoutMs)

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EACCES') {
        finish(notInstalled(`Git could not be started (${error.code}).`))
      } else {
        finish(failure('command_failed', error.message))
      }
    })

    child.on('close', (code) => {
      if (timedOut) {
        finish(failure('timeout', `The Git command timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s.`))
        return
      }
      const out = redactGitText(stdout)
      const err = redactGitText(stderr)
      if (code === 0) {
        finish({ ok: true, stdout: out, stderr: err, warnings: warningsOf(err) })
      } else {
        finish({ ok: false, error: classifyGitFailure(code, err, out) })
      }
    })
  })
}

/** Runs one git command. Never throws; every failure is a GitError (R8.1, R8.2, R8.5, R8.6, R8.7, R8.8). */
export async function runGit(command: GitCommand, options: GitRunOptions = {}): Promise<GitRunResult> {
  try {
    const args = Array.isArray(command?.args) ? command.args : []
    if (!args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) {
      return failure('not_allowed', 'That Git operation is not allowed.')
    }
    const check = checkGitArgs(args)
    if (!check.ok) return failure('not_allowed', `That Git operation is not allowed (${check.detail}).`)

    const roots = options.allowedRoots ?? (await rootsResolver())
    const cwd = await containedCwd(command.cwd, roots)
    if (cwd === null) return failure('bad_cwd', 'The Git working folder is outside every project folder.')
    const info = await stat(cwd).catch(() => null)
    if (!info?.isDirectory()) return failure('bad_cwd', 'The Git working folder does not exist.')

    const location = getGitLocation()
    if (location === null) return notInstalled('Git is not installed or was not found.')

    const timeoutMs = command.timeoutMs ?? (command.class === 'network' ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS)

    await acquire()
    try {
      return await spawnGit(location, { ...command, args }, cwd, timeoutMs)
    } finally {
      release()
    }
  } catch (error) {
    return failure('command_failed', (error as Error)?.message ?? 'The Git command failed.')
  }
}
