// `opendeploy mcp`: the MCP_Server on the Stdio_Transport (R1.2 to R1.6,
// R1.10, R4.1, R4.2, R16.8, R16.9, R23.6; design "stdio start-up").
//
// Start-up, in order:
//   1. Protect stdout (R1.3): `protectStdout` sends console output and stray
//      stdout writes to stderr; the transport gets the real stdout. The CLI
//      calls it before importing this module, so it also covers import time.
//   2. Load the OPENDEPLOY_* configuration, as the Web_App does (R1.4). A
//      ConfigError names the variable on stderr and exits 1.
//   3. Create the Data_Directory and open storage: WAL, 5 s busy timeout,
//      pending migrations (R1.4, R4.2). DatabaseTooNewError and
//      MigrationFailedError print their message and exit 1 (R1.5).
//   4. Seed the sample repository in sample mode, start the LeaseKeeper
//      (`ownerKind: 'mcp-stdio'`) and the agent background services. Promotion
//      resumption and auto-validate stay with the Web_App.
//   5. Connect a StdioServerTransport through `handle.connect`, so the
//      protocol floor applies; a refused revision gets one stderr line.
//   6. Shut down on stdin close, SIGINT, SIGTERM, or a closed transport
//      (R1.10): close the transport, stop the background services, give local
//      retrieve and compare jobs the 10 s grace (R16.9), release the
//      Monitor_Lease and every Project_Lock, close the database, exit 0. Org
//      jobs keep running and the next lease owner tracks them (R16.8). A
//      second signal during shutdown exits at once with code 1.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).

import { mkdir } from 'node:fs/promises'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Readable, Writable } from 'node:stream'
import { ConfigError, getConfig, type AppConfig } from '@/lib/config'
import { startLeaseKeeper, stopLeaseKeeper, type LeaseKeeper } from '@/lib/deployments/monitor-lease'
import { seedSampleGit, type SampleSeedResult } from '@/lib/pipeline/sample'
import { releaseAllProjectLocks } from '@/lib/projects/lock'
import { closeStorage, DatabaseTooNewError, getStorage, MigrationFailedError, type Storage } from '@/lib/storage'
import { installApprovalRecheckHook } from './approvals/recheck-hook'
import { startAgentBackground } from './background'
import { SHUTDOWN_GRACE_MS, type AgentJobService } from './jobs/service'
import { createMcpServer, refusalMessage, type CreateMcpServerOptions, type McpServerHandle } from './server'
import { getMcpServices } from './services'
import { protectStdout, type StdoutSink } from './stdout-guard'

export const STDIO_LOG_PREFIX = 'opendeploy-mcp:'

/** Exit code of a second signal during shutdown. */
export const FORCED_EXIT_CODE = 1

export type ShutdownSignal = 'SIGINT' | 'SIGTERM'
export type ShutdownReason = 'stdin closed' | 'transport closed' | ShutdownSignal

/** The parts of `process.stdin` the entry and the SDK transport use. */
export type StdinLike = {
  on(event: string, listener: (...args: never[]) => void): unknown
  off(event: string, listener: (...args: never[]) => void): unknown
  listenerCount(event: string): number
  pause(): unknown
}

export type SignalSource = {
  on(signal: ShutdownSignal, listener: () => void): unknown
  off(signal: ShutdownSignal, listener: () => void): unknown
}

export type StdioDeps = {
  /** Defaults to `getConfig` (the OPENDEPLOY_* variables of `process.env`). */
  loadConfig?: () => AppConfig
  /** Defaults to `getStorage`. */
  openStorage?: () => Storage
  /** Defaults to `closeStorage`. */
  closeStorage?: () => void
  /** Defaults to `seedSampleGit`, which only acts in sample mode. */
  seedSample?: (storage: Storage, config: AppConfig) => Promise<SampleSeedResult | null>
  /** Defaults to the process-wide keeper with `ownerKind: 'mcp-stdio'`. */
  startLease?: (storage: Storage) => Promise<LeaseKeeper>
  /** Defaults to `stopLeaseKeeper`. */
  stopLease?: () => Promise<void>
  /** Defaults to `startAgentBackground`. */
  startBackground?: (keeper: LeaseKeeper, storage: Storage, config: AppConfig) => Promise<{ stop(): void }>
  /** Defaults to `installApprovalRecheckHook()`. */
  installRecheckHook?: () => void
  /** Defaults to `createMcpServer`. */
  createServer?: (options: CreateMcpServerOptions) => Pick<McpServerHandle, 'connect' | 'close'>
  /** Defaults to a StdioServerTransport on `stdin` and `stdout`. */
  createTransport?: (stdin: StdinLike, stdout: StdoutSink) => Transport
  /** The job service whose local runs get the shutdown grace. Defaults to the MCP services' `jobs`. */
  jobs?: () => Pick<AgentJobService, 'shutdown'>
  /** Defaults to `releaseAllProjectLocks`. */
  releaseProjectLocks?: () => Promise<void>
  stdin?: StdinLike
  /** Defaults to `protectStdout()`. */
  stdout?: StdoutSink
  signals?: SignalSource
  stderr?: (line: string) => void
  /** Defaults to `process.exit`. Called with 0 after shutdown and at once on a second signal. */
  exit?: (code: number) => void
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The stderr line for a start-up failure (R1.4, R1.5). */
export function formatStdioStartError(error: unknown): string {
  if (error instanceof ConfigError) {
    return `${STDIO_LOG_PREFIX} invalid environment variable ${error.variable}. ${error.message}`
  }
  if (error instanceof DatabaseTooNewError || error instanceof MigrationFailedError) {
    return `${STDIO_LOG_PREFIX} ${error.message}`
  }
  return `${STDIO_LOG_PREFIX} could not start. ${message(error)}`
}

/**
 * Runs the stdio MCP_Server until shutdown. Resolves with the exit code: 1
 * when start-up fails (nothing is left running), 0 after a normal shutdown
 * (when `exit(0)` has also been called).
 */
export async function runStdio(deps: StdioDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? protectStdout()
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const stdin = deps.stdin ?? (process.stdin as unknown as StdinLike)
  const signals = deps.signals ?? (process as unknown as SignalSource)
  const exit = deps.exit ?? ((code: number) => process.exit(code))
  const close = deps.closeStorage ?? closeStorage
  const stopLease = deps.stopLease ?? stopLeaseKeeper
  const log = (line: string) => {
    try {
      stderr(line)
    } catch {
      // Logging must not throw.
    }
  }

  // 2 and 3: configuration and storage.
  let config: AppConfig
  let storage: Storage
  try {
    config = (deps.loadConfig ?? getConfig)()
    await mkdir(config.dataDir, { recursive: true })
    storage = (deps.openStorage ?? getStorage)()
  } catch (error) {
    log(formatStdioStartError(error))
    return 1
  }

  // 4: sample data, the LeaseKeeper, and the background services.
  ;(deps.installRecheckHook ?? (() => installApprovalRecheckHook()))()
  const seed =
    deps.seedSample ??
    ((s: Storage, c: AppConfig) => seedSampleGit({ storage: () => s, mode: () => c.orgSource, dataDir: () => c.dataDir }))
  try {
    const seeded = await seed(storage, config)
    if (seeded?.status === 'failed') log(`${STDIO_LOG_PREFIX} could not seed the sample version control repository. ${seeded.message}`)
  } catch (error) {
    log(`${STDIO_LOG_PREFIX} could not seed the sample version control repository. ${message(error)}`)
  }

  let keeper: LeaseKeeper
  try {
    keeper = await (deps.startLease ?? ((s: Storage) => startLeaseKeeper({ ownerKind: 'mcp-stdio', storage: () => s })))(storage)
  } catch (error) {
    log(formatStdioStartError(error))
    close()
    return 1
  }

  let background: { stop(): void } | null = null
  try {
    background = await (deps.startBackground ??
      ((k: LeaseKeeper, s: Storage, c: AppConfig) => startAgentBackground({ keeper: k, storage: s, mode: () => c.orgSource })))(
      keeper,
      storage,
      config,
    )
  } catch (error) {
    log(`${STDIO_LOG_PREFIX} could not start the background services. ${message(error)}`)
  }

  // 5: the MCP session.
  const handle = (deps.createServer ?? createMcpServer)({
    transport: 'stdio',
    storage: () => storage,
    mode: () => config.orgSource,
    onProtocolRefused: (version) => log(refusalMessage(version)),
    stderr: log,
  })
  const transport = (deps.createTransport ?? defaultTransport)(stdin, stdout)

  // 6: shutdown. `done` settles when the shutdown has finished.
  let settle: (code: number) => void = () => undefined
  const done = new Promise<number>((resolve) => {
    settle = resolve
  })
  let shutdown: Promise<number> | null = null
  const runShutdown = (reason: ShutdownReason): Promise<number> => {
    if (shutdown) return shutdown
    // Assigned before any step runs: closing the transport re-enters through `onclose`.
    shutdown = Promise.resolve().then(async () => {
      log(`${STDIO_LOG_PREFIX} shutting down (${reason}).`)
      detach()
      const step = async (what: string, fn: () => unknown) => {
        try {
          await fn()
        } catch (error) {
          log(`${STDIO_LOG_PREFIX} could not ${what}. ${message(error)}`)
        }
      }
      await step('close the MCP transport', () => handle.close())
      await step('stop the background services', () => background?.stop())
      await step('stop local jobs', () =>
        (deps.jobs ?? (() => getMcpServices().jobs))().shutdown({ graceMs: SHUTDOWN_GRACE_MS }),
      )
      await step('release the monitor lease', () => stopLease())
      await step('release the project locks', () => (deps.releaseProjectLocks ?? releaseAllProjectLocks)())
      await step('close the database', () => close())
      // Pipe writes can be asynchronous (Windows): let the last frames reach the client first.
      await step('flush stdout', () => flushStdout(stdout))
      exit(0)
      settle(0)
      return 0
    })
    return shutdown
  }

  const onStdinClosed = () => void runShutdown('stdin closed')
  const onSignal = (signal: ShutdownSignal) => () => {
    if (shutdown) {
      log(`${STDIO_LOG_PREFIX} ${signal} received again; exiting now.`)
      exit(FORCED_EXIT_CODE)
      return
    }
    void runShutdown(signal)
  }
  const onSigint = onSignal('SIGINT')
  const onSigterm = onSignal('SIGTERM')
  stdin.on('end', onStdinClosed)
  stdin.on('close', onStdinClosed)
  signals.on('SIGINT', onSigint)
  signals.on('SIGTERM', onSigterm)
  // Signal listeners stay until exit, so a second signal is seen during shutdown.
  function detach(): void {
    stdin.off('end', onStdinClosed)
    stdin.off('close', onStdinClosed)
  }

  try {
    await handle.connect(transport)
  } catch (error) {
    log(`${STDIO_LOG_PREFIX} could not start the MCP session. ${message(error)}`)
    return runShutdown('transport closed')
  }
  // The SDK set `onclose` in connect; chain after it so a closed session ends the process.
  const sdkOnclose = transport.onclose
  transport.onclose = () => {
    sdkOnclose?.()
    void runShutdown('transport closed')
  }

  return done
}

/** How long shutdown waits for pending stdout writes before exiting anyway. */
export const STDOUT_FLUSH_TIMEOUT_MS = 2_000

/** Resolves once earlier stdout writes are handed to the OS, or after STDOUT_FLUSH_TIMEOUT_MS. */
function flushStdout(stdout: StdoutSink): Promise<void> {
  if (!stdout.flush) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, STDOUT_FLUSH_TIMEOUT_MS)
    timer.unref?.()
    stdout.flush!(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function defaultTransport(stdin: StdinLike, stdout: StdoutSink): Transport {
  return new StdioServerTransport(stdin as unknown as Readable, stdout as unknown as Writable)
}
