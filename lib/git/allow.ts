/**
 * Argument allow-list for the Git_Runner (R8.8).
 *
 * Every GitCommand passes `checkGitArgs` before `runGit` spawns anything. The
 * check is default-deny on the subcommand (the first arg must be in
 * ALLOWED_SUBCOMMANDS) and then scans *every* argument for forbidden
 * subcommands and forbidden flags, so a dangerous token cannot hide later in
 * the list. Pure: no I/O, never throws.
 *
 * `args` here are the command's own arguments, before the runner prepends its
 * fixed `-c core.quotepath=off -c color.ui=false` base flags.
 */

/** The only subcommands the runner may spawn. */
export const ALLOWED_SUBCOMMANDS = [
  'init',
  'clone',
  'config',
  'rev-parse',
  'status',
  'branch',
  'switch',
  'add',
  'restore',
  'commit',
  'diff',
  'fetch',
  'pull',
  'push',
  'for-each-ref',
  'check-ref-format',
  // Read-only history and remote inspection/configuration.
  'log',
  'remote',
  // Reads one file at HEAD for the Source_Viewer diff (`show HEAD:./<path>`).
  'show',
  // Used by the pipeline engine (Part 2b): promotion merges, ancestry checks, internal worktrees.
  'merge',
  'merge-base',
  'rev-list',
  'worktree',
] as const

export type AllowedSubcommand = (typeof ALLOWED_SUBCOMMANDS)[number]

/**
 * Flags that must never appear on any git command, anywhere in args (R8.8).
 * `--discard-changes` is the work-discarding mode of `switch` named in the
 * design rationale.
 */
export const FORBIDDEN_FLAGS = [
  '--force',
  '-f',
  '--force-with-lease',
  '--hard',
  '--squash',
  '-D', // forced branch deletion
  '--delete', // branch / remote-branch deletion
  '--discard-changes',
] as const

/** Subcommands that must never be spawned at all (R8.8). Rejected at any position. */
export const FORBIDDEN_SUBCOMMANDS = [
  'reset',
  'rebase',
  'filter-branch',
  'clean',
  'gc',
  'reflog',
  'stash',
] as const

/**
 * Dangerous modes of otherwise-allowed subcommands: forced branch creation or
 * renames that move an existing branch pointer, and `restore` of the working
 * tree (which discards uncommitted edits).
 */
const SUBCOMMAND_FORBIDDEN_ARGS: Partial<Record<AllowedSubcommand, readonly string[]>> = {
  switch: ['-C', '--force-create'],
  branch: ['-C', '-M'],
  worktree: ['-B'],
  restore: ['-W', '--worktree'],
}

export type AllowCheck =
  | { ok: true }
  | {
      ok: false
      reason: 'subcommand_not_allowed' | 'forbidden_subcommand' | 'forbidden_flag'
      detail: string
    }

const allowedSet: ReadonlySet<string> = new Set(ALLOWED_SUBCOMMANDS)
const forbiddenSubSet: ReadonlySet<string> = new Set(FORBIDDEN_SUBCOMMANDS)
const forbiddenFlagSet: ReadonlySet<string> = new Set(FORBIDDEN_FLAGS)
const forbiddenLongFlags = FORBIDDEN_FLAGS.filter((f) => f.startsWith('--'))
const forbiddenShortLetters = FORBIDDEN_FLAGS.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1])

/**
 * True when `arg` is, or is a spelling git would accept for, a forbidden flag:
 * - an exact entry of FORBIDDEN_FLAGS;
 * - a long flag with an attached value (`--force-with-lease=origin/main`);
 * - an abbreviated long flag, since git's option parser accepts unambiguous
 *   prefixes (`--forc` for `--force`, `--har` for `--hard`);
 * - a bundle of short flags containing a forbidden letter (`-fu`, `-dD`).
 * The bare `--` separator is never a flag.
 */
export function isForbiddenFlag(arg: string): boolean {
  if (forbiddenFlagSet.has(arg)) return true
  if (arg.startsWith('--')) {
    const name = arg.slice(2).split('=', 1)[0]
    if (name.length === 0) return false
    return forbiddenLongFlags.some((flag) => flag.slice(2).startsWith(name))
  }
  if (/^-[A-Za-z0-9]{2,}/.test(arg)) {
    // Short-flag bundle such as `-fu`; check only the leading letters.
    const letters = /^-([A-Za-z0-9]+)/.exec(arg)?.[1] ?? ''
    return forbiddenShortLetters.some((letter) => letters.includes(letter))
  }
  return false
}

/** Pure check applied to every GitCommand before spawn (R8.8). */
export function checkGitArgs(args: string[]): AllowCheck {
  const sub = args[0]
  if (sub === undefined || !allowedSet.has(sub)) {
    if (sub !== undefined && forbiddenSubSet.has(sub)) {
      return { ok: false, reason: 'forbidden_subcommand', detail: sub }
    }
    return { ok: false, reason: 'subcommand_not_allowed', detail: sub ?? '(none)' }
  }

  for (const arg of args) {
    if (forbiddenSubSet.has(arg)) {
      return { ok: false, reason: 'forbidden_subcommand', detail: arg }
    }
    if (isForbiddenFlag(arg)) {
      return { ok: false, reason: 'forbidden_flag', detail: arg }
    }
  }

  const modeArgs = SUBCOMMAND_FORBIDDEN_ARGS[sub as AllowedSubcommand]
  if (modeArgs) {
    const bad = args.slice(1).find((arg) => modeArgs.includes(arg.split('=', 1)[0]))
    if (bad !== undefined) {
      return { ok: false, reason: 'forbidden_flag', detail: `${sub} ${bad}` }
    }
  }

  // `git restore` without --staged rewrites working-tree files and discards edits.
  // OpenDeployer only uses it to unstage (`restore --staged -- <paths>`).
  if (sub === 'restore' && !args.some((arg) => arg === '--staged' || arg === '-S')) {
    return { ok: false, reason: 'forbidden_flag', detail: 'restore requires --staged' }
  }

  return { ok: true }
}
