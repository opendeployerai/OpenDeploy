// `opendeploy start`: argument parsing, the Node.js version gate, and
// `runStart`, which runs the Server_Bundle's standalone `server.js` under the
// shared ServerSupervisor (R3.1-R3.12). `cli/main.ts` dispatches
// `opendeploy start` here through a lazy import.
//
// Arguments are parsed by hand rather than with `node:util` `parseArgs` so
// that every invalid `--port` value, including ones that start with a dash,
// is reported by name (R3.3).

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildChildEnv } from '../lib/desktop/child-env'
import { getFreePort, isPortFree, LOOPBACK_HOST } from '../lib/desktop/ports'
import {
  createServerSupervisor,
  isTerminal,
  nodeSupervisorDeps,
  START_TIMEOUT_MS,
  type ServerSupervisor,
  type SupervisorSnapshot,
} from '../lib/desktop/supervisor'
import type { CliUsage } from './main'

export type StartOptions = { port: number; open: boolean }

/**
 * Options for `runStart`. `explicitPort` is true when the user passed
 * `--port`: a busy explicit port is an error (R3.7), while a busy
 * Preferred_Port falls back to a free port chosen by the operating system.
 */
export type RunStartOptions = StartOptions & { explicitPort: boolean }

/** Preferred_Port: used when `--port` is not given. */
export const PREFERRED_PORT = 3000

/** Lowest Node.js version the Start_Command runs on (R3.9). */
export const REQUIRED_NODE_VERSION = '24.15.0'

export const START_USAGE = [
  'Usage:',
  '  opendeploy start [--port <n>] [--no-open]',
  '',
  'Options:',
  `  --port <n>   port to bind on 127.0.0.1, an integer from 1 to 65535 (default ${PREFERRED_PORT})`,
  '  --no-open    do not open the browser when the server is ready',
  '  --help       show this help',
].join('\n')

const HELP_FLAGS = new Set(['--help', '-h'])

function usage(problem: string | null): CliUsage {
  if (problem === null) return { kind: 'usage', message: START_USAGE, exitCode: 0 }
  return { kind: 'usage', message: `${problem}\n\n${START_USAGE}`, exitCode: 2 }
}

/** Accepts only the canonical decimal form of an integer in 1..65535. */
function parsePort(value: string): number | null {
  if (!/^[1-9][0-9]{0,4}$/.test(value)) return null
  const n = Number(value)
  return n <= 65535 ? n : null
}

function invalidPort(value: string): CliUsage {
  return usage(
    `opendeploy start: invalid --port value ${JSON.stringify(value)}. Use an integer from 1 to 65535.`,
  )
}

export function parseStart(args: readonly string[]): StartOptions | CliUsage {
  if (args.some((a) => HELP_FLAGS.has(a))) return usage(null)

  let port = PREFERRED_PORT
  let open = true

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--no-open') {
      open = false
    } else if (arg === '--port') {
      if (i + 1 >= args.length) return usage('opendeploy start: --port needs a value.')
      const value = args[++i]
      const n = parsePort(value)
      if (n === null) return invalidPort(value)
      port = n
    } else if (arg.startsWith('--port=')) {
      const value = arg.slice('--port='.length)
      const n = parsePort(value)
      if (n === null) return invalidPort(value)
      port = n
    } else {
      return usage(`opendeploy start: unknown argument ${JSON.stringify(arg)}.`)
    }
  }

  return { port, open }
}

/** `parseStart` plus whether `--port` was given, for `runStart`. */
export function parseStartRun(args: readonly string[]): RunStartOptions | CliUsage {
  const parsed = parseStart(args)
  if ('kind' in parsed) return parsed
  const explicitPort = args.some((a) => a === '--port' || a.startsWith('--port='))
  return { ...parsed, explicitPort }
}

type Triple = readonly [number, number, number]

function parseVersion(v: string): Triple | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compare(a: Triple, b: Triple): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

const REQUIRED = parseVersion(REQUIRED_NODE_VERSION) as Triple

/** ok iff `v` (e.g. `process.version`, with or without the `v`) is ≥ 24.15.0. */
export function checkNodeVersion(v: string): { ok: true } | { ok: false; message: string } {
  const running = parseVersion(v)
  if (running !== null && compare(running, REQUIRED) >= 0) return { ok: true }
  const shown = v.trim().replace(/^v/, '') || '(unknown)'
  return {
    ok: false,
    message: `opendeploy start needs Node.js ${REQUIRED_NODE_VERSION} or newer; this is Node.js ${shown}.`,
  }
}

// ---------------------------------------------------------------------------
// runStart
// ---------------------------------------------------------------------------

export type StartSignal = 'SIGINT' | 'SIGTERM'

export interface StartDeps {
  /** Runs the Server_Process. Default: `createServerSupervisor(nodeSupervisorDeps())`. */
  supervisor: ServerSupervisor
  isPortFree(port: number): Promise<boolean>
  getFreePort(): Promise<number>
  /** Opens `url` in the default browser. May throw; failures are reported, not fatal. */
  openBrowser(url: string): void
  stdout(text: string): void
  stderr(text: string): void
  /** Calls `handler` on Ctrl+C (SIGINT) and SIGTERM. Returns an unsubscribe function. */
  onSignal(handler: (signal: StartSignal) => void): () => void
  /** The running Node.js version, e.g. `process.version`. */
  nodeVersion: string
  /** Absolute path of the Server_Bundle's `server.js`, or null when it cannot be found. */
  resolveServerJs(): string | null
  /** The Node.js executable that runs `server.js`. */
  execPath: string
  /** The Start_Command's own environment, passed on via `buildChildEnv` (R3.11). */
  env: Record<string, string | undefined>
}

/**
 * The bundled CLI is `<bundle>/dist/cli/opendeploy.mjs` and the standalone
 * server is `<bundle>/server.js`, in both the Server_Bundle and the
 * Npm_Package. `moduleUrl` is the bundled CLI's `import.meta.url` (esbuild
 * keeps it pointing at the output file). Running the CLI from repository
 * source has no `server.js` there, so this returns null.
 */
export function resolveServerJsFrom(
  moduleUrl: string,
  exists: (p: string) => boolean = existsSync,
): string | null {
  let dir: string
  try {
    dir = path.dirname(fileURLToPath(moduleUrl))
  } catch {
    return null
  }
  const candidate = path.resolve(dir, '..', '..', 'server.js')
  return exists(candidate) ? candidate : null
}

const BROWSER_URL = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/?$/

/**
 * Opens a Server_Origin in the default browser without a shell. Only
 * `http://127.0.0.1:<port>` URLs are accepted, so nothing the platform opener
 * might interpret (`&`, quotes, other schemes) can reach it.
 */
export function openInDefaultBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  if (!BROWSER_URL.test(url)) throw new Error(`Refusing to open ${JSON.stringify(url)}.`)
  const [command, args, verbatim] =
    platform === 'win32'
      ? // `start` is a cmd built-in; the empty "" is the window title.
        (['cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], true] as const)
      : platform === 'darwin'
        ? (['open', [url], false] as const)
        : (['xdg-open', [url], false] as const)
  const child = spawn(command, [...args], {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
  })
  // A missing opener (no xdg-open) is reported by `error`; the URL is printed anyway.
  child.on('error', () => undefined)
  child.unref()
}

function processSignals(handler: (signal: StartSignal) => void): () => void {
  const onInt = () => handler('SIGINT')
  const onTerm = () => handler('SIGTERM')
  process.on('SIGINT', onInt)
  process.on('SIGTERM', onTerm)
  return () => {
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
  }
}

function writeLine(stream: NodeJS.WriteStream): (text: string) => void {
  return (text) => {
    stream.write(text.endsWith('\n') ? text : `${text}\n`)
  }
}

/** Real dependencies for `runStart`. */
export function nodeStartDeps(overrides: Partial<StartDeps> = {}): StartDeps {
  return {
    supervisor: overrides.supervisor ?? createServerSupervisor(nodeSupervisorDeps()),
    isPortFree: (port) => isPortFree(port, LOOPBACK_HOST),
    getFreePort: () => getFreePort(LOOPBACK_HOST),
    openBrowser: (url) => openInDefaultBrowser(url),
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
    onSignal: processSignals,
    nodeVersion: process.version,
    resolveServerJs: () => resolveServerJsFrom(import.meta.url),
    execPath: process.execPath,
    env: process.env,
    ...overrides,
  }
}

function portInUseMessage(port: number): string {
  return `opendeploy start: port ${port} is already in use. Choose another port with --port <n>.`
}

function waitForTerminal(supervisor: ServerSupervisor): Promise<SupervisorSnapshot> {
  return new Promise((resolve) => {
    const current = supervisor.getState()
    if (isTerminal(current)) return resolve(current)
    const unsubscribe = supervisor.subscribe((s) => {
      if (!isTerminal(s)) return
      unsubscribe()
      resolve(s)
    })
  })
}

function reportServerOutput(deps: StartDeps): void {
  const lines = deps.supervisor.recentOutput('stderr')
  const output = lines.length > 0 ? lines : deps.supervisor.recentOutput('stdout')
  if (output.length > 0) deps.stderr(output.join('\n'))
}

/**
 * Runs `opendeploy start`: checks Node.js, picks the port, starts the
 * Server_Process on 127.0.0.1, prints the Server_Origin and opens it when
 * Ready, and stops the server on Ctrl+C or SIGTERM. Resolves with the exit code.
 */
export async function runStart(opts: RunStartOptions, deps: StartDeps = nodeStartDeps()): Promise<number> {
  const node = checkNodeVersion(deps.nodeVersion)
  if (!node.ok) {
    deps.stderr(node.message) // R3.9
    return 1
  }

  const serverJs = deps.resolveServerJs()
  if (serverJs === null) {
    deps.stderr(
      'opendeploy start: the OpenDeployer server (server.js) was not found next to this CLI. ' +
        'Run the command from the installed npm package or a built Server_Bundle (pnpm build:server).',
    )
    return 1
  }

  // R3.1, R3.2, R3.7: an explicit busy port is an error; a busy Preferred_Port
  // falls back to a port the operating system reports as free.
  let port = opts.port
  if (!(await deps.isPortFree(port))) {
    if (opts.explicitPort) {
      deps.stderr(portInUseMessage(port))
      return 1
    }
    const fallback = await deps.getFreePort()
    deps.stderr(`opendeploy start: port ${port} is in use; using port ${fallback} instead.`)
    port = fallback
  }

  const origin = `http://${LOOPBACK_HOST}:${port}`
  const { supervisor } = deps
  let stopRequested = false
  const unsubscribeSignals = deps.onSignal(() => {
    if (stopRequested) return
    stopRequested = true
    deps.stderr('opendeploy start: stopping the server...')
    void supervisor.stop() // R3.10: graceful, then forced after 10 s
  })

  try {
    const started = await supervisor.start({
      command: deps.execPath,
      args: [serverJs],
      cwd: path.dirname(serverJs),
      env: buildChildEnv(deps.env, port), // R3.11
      port,
      origin,
    })

    if (started.phase === 'ready') {
      deps.stdout(`OpenDeployer is running at ${origin}`) // R3.4
      deps.stdout('Press Ctrl+C to stop.')
      if (opts.open) {
        try {
          deps.openBrowser(origin) // R3.5, R3.6
        } catch (err) {
          deps.stderr(
            `opendeploy start: could not open the browser (${err instanceof Error ? err.message : String(err)}). Open ${origin} yourself.`,
          )
        }
      }
    }

    const final = started.phase === 'ready' ? await waitForTerminal(supervisor) : started
    if (final.phase === 'stopped') return 0 // R3.10

    // Failed: during startup (R3.8), by the start timeout, or later on its own.
    if (supervisor.portInUse()) {
      deps.stderr(portInUseMessage(port))
    } else if (final.failure === 'timeout') {
      deps.stderr(`opendeploy start: the server did not become ready within ${START_TIMEOUT_MS / 1000} s.`)
    } else if (final.failure === 'unexpected-exit') {
      deps.stderr(`opendeploy start: the server stopped unexpectedly (exit code ${final.exitCode ?? 'none'}).`)
    } else {
      deps.stderr(`opendeploy start: the server failed to start (exit code ${final.exitCode ?? 'none'}).`)
    }
    reportServerOutput(deps)
    return 1
  } finally {
    unsubscribeSignals()
  }
}
