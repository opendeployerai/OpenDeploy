/**
 * CLI_Runner: runs Salesforce CLI commands as child processes and parses
 * their JSON output (Req 4.1, 4.4, 4.5, 4.6, 4.7, 4.8).
 *
 * - Spawned without a shell, with an argument list and `--json` appended.
 * - Telemetry, auto-update, and version checks are disabled; colour is off.
 * - Each command has a timeout; on expiry the whole process tree is killed.
 * - An optional AbortSignal cancels a command the same way (org-lifecycle R1.8).
 * - At most MAX_CONCURRENT_SF processes run at once.
 * - stdout and stderr are redacted before they are parsed or returned.
 */

import { spawn } from 'node:child_process'
import { killTree, trackChild } from '@/lib/desktop/server-children'
import { getSfLocation, type SfLocation } from './cli-locate'
import { redact, redactText } from './redact'

export type CliCommand = {
  /** Never includes the executable; '--json' is appended. */
  args: string[]
  timeoutMs: number
  /** A Staging_Project, checked by staging.ts. */
  cwd?: string
  /** Aborting kills the process tree; the result is a `canceled` CliError. */
  signal?: AbortSignal
  /**
   * Keep the `result` and `data` fields of a failed command's JSON on the
   * CliError as `payload`. Some commands report details only there: component
   * failures of `project deploy start`, test outcomes of `apex get test`
   * (exit code 100), and Source_Conflicts (`data`). Off by default.
   */
  keepFailurePayload?: boolean
}

export type CliErrorKind = 'not_installed' | 'timeout' | 'command_failed' | 'bad_output' | 'canceled'

export type CliError = {
  kind: CliErrorKind
  /** CLI error name, such as INVALID_TYPE. */
  name: string
  /** Already redacted. */
  message: string
  /**
   * The failed command's `result` and `data` JSON, already redacted. Present
   * only when the command set `keepFailurePayload` and the JSON had either field.
   */
  payload?: { result?: unknown; data?: unknown }
}

export type CliResult<T> = { ok: true; result: T; warnings: string[] } | { ok: false; error: CliError }

export const MAX_CONCURRENT_SF = 3

export const SF_ENV = {
  SF_DISABLE_TELEMETRY: 'true',
  SF_AUTOUPDATE_DISABLE: 'true',
  SF_SKIP_NEW_VERSION_CHECK: 'true',
  FORCE_COLOR: '0',
} as const

export const CLI_INSTALL_URL = 'https://developer.salesforce.com/tools/salesforcecli'

/* ---------------------------------------------------------------- semaphore */

let active = 0
const waiting: Array<() => void> = []

/**
 * Takes a slot. Returns false, without a slot, when `signal` aborts first
 * (including while waiting in the queue).
 */
async function acquire(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  if (active < MAX_CONCURRENT_SF) {
    active++
    return true
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      const index = waiting.indexOf(grant)
      if (index !== -1) waiting.splice(index, 1)
      resolve(false)
    }
    const grant = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }
    waiting.push(grant)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function release(): void {
  const next = waiting.shift()
  if (next) next() // the slot passes directly to the next waiter
  else active--
}

/* ----------------------------------------------------------------- helpers */

function canceled(): CliResult<never> {
  return {
    ok: false,
    error: { kind: 'canceled', name: 'SfCanceled', message: 'The Salesforce CLI command was canceled.' },
  }
}

function notInstalled(message: string): CliResult<never> {
  return {
    ok: false,
    error: {
      kind: 'not_installed',
      name: 'SfNotInstalled',
      message: redactText(`${message} Install it from ${CLI_INSTALL_URL}.`),
    },
  }
}

/** Spawn error codes that mean the command line exceeded the OS limit. */
const TOO_LONG_CODES = new Set(['ENAMETOOLONG', 'E2BIG'])

/**
 * Classifies an error from starting the CLI process (Bugfix 2.3, 3.4).
 * Only ENOENT and EACCES mean the CLI is missing or not executable; every
 * other code is a command failure that names the code, without an install hint.
 */
export function classifySpawnError(error: NodeJS.ErrnoException): CliResult<never> {
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN'
  if (code === 'ENOENT' || code === 'EACCES') {
    return notInstalled(`The Salesforce CLI could not be started (${code}).`)
  }
  const detail = (error.message ?? '').trim().replace(/\.+$/, '')
  let message = `The Salesforce CLI command could not be started (${code}): ${detail}.`
  if (TOO_LONG_CODES.has(code)) message += ' The command line was too long.'
  return {
    ok: false,
    error: { kind: 'command_failed', name: 'SfSpawnError', message: redactText(message) },
  }
}

function parseJson(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Tolerate stray lines (such as Node warnings) around the JSON document.
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start === -1 || end <= start) return undefined
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

function toWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((w) => (typeof w === 'string' ? w : JSON.stringify(w)))
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? ''
}

/** Interprets a finished process. stdout and stderr are already redacted. */
export function interpretOutput<T>(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  keepFailurePayload = false,
): CliResult<T> {
  const parsed = redact(parseJson(stdout))
  const failedExit = exitCode !== 0

  if (!isRecord(parsed)) {
    if (failedExit) {
      return {
        ok: false,
        error: {
          kind: 'command_failed',
          name: 'SfCommandFailed',
          message: firstLine(stderr) || firstLine(stdout) || `The Salesforce CLI exited with code ${exitCode}.`,
        },
      }
    }
    return {
      ok: false,
      error: {
        kind: 'bad_output',
        name: 'SfBadOutput',
        message: 'The Salesforce CLI did not return JSON output.',
      },
    }
  }

  const status = typeof parsed.status === 'number' ? parsed.status : failedExit ? 1 : 0
  if (status !== 0 || failedExit) {
    const error: CliError = {
      kind: 'command_failed',
      name: asString(parsed.name, 'SfCommandFailed'),
      message: asString(parsed.message, firstLine(stderr) || `The Salesforce CLI exited with code ${exitCode}.`),
    }
    if (keepFailurePayload && (parsed.result !== undefined || parsed.data !== undefined)) {
      error.payload = {}
      if (parsed.result !== undefined) error.payload.result = parsed.result
      if (parsed.data !== undefined) error.payload.data = parsed.data
    }
    return { ok: false, error }
  }

  return { ok: true, result: parsed.result as T, warnings: toWarnings(parsed.warnings) }
}

/* ------------------------------------------------------------------ runner */

export type SpawnFn = typeof spawn

/** Optional dependencies for runSf; tests may inject a fake `spawn`. */
export type RunSfOptions = {
  spawn?: SpawnFn
}

function spawnSf<T>(location: SfLocation, command: CliCommand, spawnFn: SpawnFn): Promise<CliResult<T>> {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32'
    let child: ReturnType<typeof spawn>
    try {
      child = spawnFn(location.executable, [...location.prefixArgs, ...command.args, '--json'], {
        shell: false,
        windowsHide: true,
        // A separate process group lets the timeout kill grandchildren too. On
        // Windows, taskkill /T walks the tree instead, and detached would open a console.
        detached: !isWindows,
        cwd: command.cwd,
        env: { ...process.env, ...SF_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve(classifySpawnError(error as NodeJS.ErrnoException))
      return
    }
    trackChild(child) // stopped on Server_Process shutdown (R8.7)

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => (stdout += chunk))
    child.stderr?.on('data', (chunk: string) => (stderr += chunk))

    const finish = (result: CliResult<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      command.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const timer = setTimeout(() => {
      if (aborted) return
      timedOut = true
      killTree(child.pid, () => child.kill('SIGKILL'))
    }, command.timeoutMs)

    // Same tree kill as a timeout; the result is reported once the process closes.
    const onAbort = () => {
      if (settled || timedOut || aborted) return
      aborted = true
      killTree(child.pid, () => child.kill('SIGKILL'))
    }
    command.signal?.addEventListener('abort', onAbort, { once: true })
    if (command.signal?.aborted) onAbort()

    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(aborted ? canceled() : classifySpawnError(error))
    })

    child.on('close', (code) => {
      if (aborted) {
        finish(canceled())
        return
      }
      if (timedOut) {
        finish({
          ok: false,
          error: {
            kind: 'timeout',
            name: 'SfTimeout',
            message: `The Salesforce CLI command timed out after ${Math.round(command.timeoutMs / 1000)} s.`,
          },
        })
        return
      }
      finish(interpretOutput<T>(code, redactText(stdout), redactText(stderr), command.keepFailurePayload === true))
    })
  })
}

/** Runs one `sf` command. Never throws; every failure is a CliError. */
export async function runSf<T>(command: CliCommand, options: RunSfOptions = {}): Promise<CliResult<T>> {
  const location = getSfLocation()
  if (location === null) return notInstalled('The Salesforce CLI (sf) is not installed or was not found.')

  if (!(await acquire(command.signal))) return canceled()
  try {
    if (command.signal?.aborted) return canceled()
    // Resolved per call so module mocks of node:child_process still apply.
    return await spawnSf<T>(location, command, options.spawn ?? spawn)
  } finally {
    release()
  }
}
