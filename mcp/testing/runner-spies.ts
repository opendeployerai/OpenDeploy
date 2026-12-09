// CLI_Runner and Git_Runner spies for the MCP test harness (R28.1, R26.3).
//
// `vi.mock` must be hoisted into the test file, so the harness cannot install
// the spies itself. A test file that wants them adds these two lines (the
// factories import this module lazily, so nothing here imports the runners):
//
//   vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
//   vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))
//
// `runSf` then records every command and throws (sample mode must never run
// `sf`), unless a test sets `runnerSpies.sf.impl`. `runGit` records every
// command and runs the real Git_Runner, unless a test sets `runnerSpies.git.impl`.
// The state lives on globalThis so the mocked modules and the harness share it.
//
// This module has no runtime imports.

type SfCommand = { args: string[] } & Record<string, unknown>
type GitCommand = { args: string[]; cwd: string } & Record<string, unknown>

export type RunnerSpies = {
  sf: {
    /** True once the cli-runner mock factory ran in this test file. */
    installed: boolean
    calls: SfCommand[]
    /** Replaces the default (throw). */
    impl: ((command: SfCommand) => unknown) | null
  }
  git: {
    /** True once the git runner mock factory ran in this test file. */
    installed: boolean
    calls: GitCommand[]
    /** Replaces the default (the real runGit). */
    impl: ((command: GitCommand, options?: unknown) => unknown) | null
  }
}

const KEY = Symbol.for('opendeploy.mcpTestRunnerSpies')
const holder = globalThis as typeof globalThis & { [KEY]?: RunnerSpies }

export const runnerSpies: RunnerSpies = (holder[KEY] ??= {
  sf: { installed: false, calls: [], impl: null },
  git: { installed: false, calls: [], impl: null },
})

/** Clears the recorded calls and overrides; keeps `installed`. */
export function resetRunnerSpies(): void {
  runnerSpies.sf.calls.length = 0
  runnerSpies.sf.impl = null
  runnerSpies.git.calls.length = 0
  runnerSpies.git.impl = null
}

/** The `@/lib/salesforce/cli-runner` module with `runSf` replaced by the spy. */
export function spyCliRunnerModule<M extends object>(original: M): M {
  runnerSpies.sf.installed = true
  return {
    ...original,
    runSf: async (command: SfCommand) => {
      runnerSpies.sf.calls.push(command)
      if (runnerSpies.sf.impl) return runnerSpies.sf.impl(command)
      throw new Error(`the test harness does not run sf ${command.args.join(' ')}`)
    },
  }
}

/** The `@/lib/git/runner` module with `runGit` wrapped by the spy. */
export function spyGitRunnerModule<M extends { runGit: (command: never, options?: never) => unknown }>(original: M): M {
  runnerSpies.git.installed = true
  const real = original.runGit as unknown as (command: GitCommand, options?: unknown) => unknown
  return {
    ...original,
    runGit: async (command: GitCommand, options?: unknown) => {
      runnerSpies.git.calls.push(command)
      if (runnerSpies.git.impl) return runnerSpies.git.impl(command, options)
      return real(command, options)
    },
  }
}
