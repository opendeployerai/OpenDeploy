// OpenDeployer command line: `opendeploy start` (R3), `opendeploy mcp`,
// `mcp config`, `mcp install`, and `mcp token rotate` (R1.1, R5). Flags are
// read with `node:util` `parseArgs`; no argument-parsing dependency is added.
// `start` arguments are parsed by `cli/start.ts`, which is loaded lazily.
//
// This module does not run anything on import. The launcher calls `main` with
// `process.argv.slice(2)` and uses the result as the exit code.

import { parseArgs } from 'node:util'

import { isMcpClient, MCP_CLIENTS, runMcpConfig, type McpClientName } from './mcp-config'
import { runTokenRotate } from './token-rotate'

export { MCP_CLIENTS, type McpClientName }

export type InstallScope = 'user' | 'project'

export type CliCommand =
  /** `args` are the arguments after `start`; `cli/start.ts` parses them. */
  | { kind: 'start'; args: string[] }
  | { kind: 'mcp' }
  | { kind: 'mcp-config'; client: McpClientName; http: boolean }
  | {
      kind: 'mcp-install'
      client: McpClientName
      scope: InstallScope
      http: boolean
      yes: boolean
    }
  | { kind: 'mcp-token-rotate' }

/** `exitCode` is 0 for an explicit help request and 2 for a usage error. */
export type CliUsage = { kind: 'usage'; message: string; exitCode: 0 | 2 }

export const USAGE = [
  'Usage:',
  '  opendeploy start [--port <n>] [--no-open]        run OpenDeployer on 127.0.0.1 and open it in the browser',
  '  opendeploy mcp                                   start the MCP server on stdio',
  '  opendeploy mcp config --client <name> [--http]   print a client configuration snippet',
  '  opendeploy mcp install --client <name> [--scope user|project] [--http] [--yes]',
  '                                                   add OpenDeployer to a client configuration file',
  '  opendeploy mcp token rotate                      replace the MCP token and print the new one',
  '',
  `Clients: ${MCP_CLIENTS.join(', ')}`,
].join('\n')

const HELP_FLAGS = new Set(['--help', '-h', 'help'])

function usage(problem: string | null): CliUsage {
  if (problem === null) return { kind: 'usage', message: USAGE, exitCode: 0 }
  return { kind: 'usage', message: `${problem}\n\n${USAGE}`, exitCode: 2 }
}

const isClient = isMcpClient

function unknownClient(name: string): CliUsage {
  return usage(`Unknown client "${name}". Supported clients: ${MCP_CLIENTS.join(', ')}.`)
}

function missingClient(sub: string): CliUsage {
  return usage(
    `opendeploy mcp ${sub} needs --client <name>. Supported clients: ${MCP_CLIENTS.join(', ')}.`,
  )
}

type FlagSpec = Record<string, { type: 'string' | 'boolean' }>

/** Strict flag parsing; returns the values or a usage error naming the problem. */
function parseFlags(
  sub: string,
  args: readonly string[],
  options: FlagSpec,
): { values: Record<string, string | boolean | undefined> } | CliUsage {
  try {
    const { values } = parseArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: false,
    })
    return { values: values as Record<string, string | boolean | undefined> }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return usage(`opendeploy mcp ${sub}: ${reason}`)
  }
}

export function parseCli(argv: readonly string[]): CliCommand | CliUsage {
  if (argv.length === 0) return usage('Missing command.')
  if (HELP_FLAGS.has(argv[0])) return usage(null)
  if (argv[0] === 'start') return { kind: 'start', args: argv.slice(1) }
  if (argv[0] !== 'mcp') return usage(`Unknown command "${argv[0]}".`)

  const sub = argv[1]
  const rest = argv.slice(2)

  if (sub === undefined) return { kind: 'mcp' }
  if (HELP_FLAGS.has(sub)) return usage(null)

  switch (sub) {
    case 'config': {
      if (rest.some((a) => HELP_FLAGS.has(a))) return usage(null)
      const parsed = parseFlags('config', rest, {
        client: { type: 'string' },
        http: { type: 'boolean' },
      })
      if ('kind' in parsed) return parsed
      const client = parsed.values.client
      if (typeof client !== 'string' || client === '') return missingClient('config')
      if (!isClient(client)) return unknownClient(client)
      return { kind: 'mcp-config', client, http: parsed.values.http === true }
    }
    case 'install': {
      if (rest.some((a) => HELP_FLAGS.has(a))) return usage(null)
      const parsed = parseFlags('install', rest, {
        client: { type: 'string' },
        scope: { type: 'string' },
        http: { type: 'boolean' },
        yes: { type: 'boolean' },
      })
      if ('kind' in parsed) return parsed
      const client = parsed.values.client
      if (typeof client !== 'string' || client === '') return missingClient('install')
      if (!isClient(client)) return unknownClient(client)
      const scope = parsed.values.scope ?? 'user'
      if (scope !== 'user' && scope !== 'project') {
        return usage(`Unknown scope "${String(scope)}". Use --scope user or --scope project.`)
      }
      return {
        kind: 'mcp-install',
        client,
        scope,
        http: parsed.values.http === true,
        yes: parsed.values.yes === true,
      }
    }
    case 'token': {
      if (rest.length === 1 && rest[0] === 'rotate') return { kind: 'mcp-token-rotate' }
      if (rest.length === 0) return usage('opendeploy mcp token needs a subcommand: rotate.')
      return usage(`Unknown arguments for opendeploy mcp token: ${rest.join(' ')}.`)
    }
    default:
      return usage(`Unknown subcommand "mcp ${sub}".`)
  }
}

/** Subcommand handlers, each returning an exit code. Later tasks supply them. */
export type CliHandlers = {
  /** `opendeploy start` (`cli/start.ts`); handles its own usage errors. */
  start: (cmd: Extract<CliCommand, { kind: 'start' }>, stderr: (text: string) => void) => Promise<number>
  /** `opendeploy mcp` (task 13.2, `mcp/stdio.ts`). */
  mcp: () => Promise<number>
  /** `opendeploy mcp config` (task 14.1, `cli/mcp-config.ts`). */
  mcpConfig: (cmd: Extract<CliCommand, { kind: 'mcp-config' }>) => Promise<number>
  /** `opendeploy mcp install` (task 14.4, `cli/mcp-install.ts`). */
  mcpInstall: (cmd: Extract<CliCommand, { kind: 'mcp-install' }>) => Promise<number>
  /** `opendeploy mcp token rotate` (task 13.4, `mcp/http/token.ts`). */
  tokenRotate: () => Promise<number>
}

/** Handlers wired in so far; `deps.handlers` overrides any of them. */
export const DEFAULT_HANDLERS: Partial<CliHandlers> = {
  start: (cmd, stderr) => runStartCommand(cmd.args, stderr),
  mcp: () => runMcpStdio(),
  mcpConfig: (cmd) => runMcpConfig(cmd),
  // Lazy, so jsonc-parser loads only for `mcp install`.
  mcpInstall: async (cmd) => (await import('./mcp-install')).runMcpInstall(cmd),
  tokenRotate: () => runTokenRotate(),
}

/**
 * `opendeploy mcp`: protects stdout first, then loads the stdio entry, so no
 * module of the server graph can write to stdout while it is evaluated (R1.3).
 * The lazy import also keeps `--help` and the other commands cheap.
 */
async function runMcpStdio(): Promise<number> {
  const { protectStdout } = await import('../mcp/stdout-guard')
  const stdout = protectStdout()
  const { runStdio } = await import('../mcp/stdio')
  return runStdio({ stdout })
}

/**
 * `opendeploy start`: parses its arguments with `parseStartRun`, prints usage
 * on stderr for `--help` (exit 0) or a bad argument (exit 2), and otherwise
 * runs the server until it stops. The lazy import keeps the supervisor out of
 * the `mcp` commands and avoids a runtime import cycle (`start.ts` imports
 * only a type from this module).
 */
async function runStartCommand(
  args: readonly string[],
  stderr: (text: string) => void,
): Promise<number> {
  const { parseStartRun, runStart } = await import('./start')
  const opts = parseStartRun(args)
  if ('kind' in opts) {
    stderr(opts.message)
    return opts.exitCode
  }
  return runStart(opts)
}

export type MainDeps = {
  handlers?: Partial<CliHandlers>
  /** Usage and error text go to stderr so stdout stays clean for MCP frames and snippets. */
  stderr?: (text: string) => void
}

function writeStderr(text: string): void {
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`)
}

export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const stderr = deps.stderr ?? writeStderr
  const handlers: Partial<CliHandlers> = { ...DEFAULT_HANDLERS, ...deps.handlers }
  const cmd = parseCli(argv)

  if (cmd.kind === 'usage') {
    stderr(cmd.message)
    return cmd.exitCode
  }

  const notAvailable = (name: string): number => {
    stderr(`opendeploy ${name} is not available in this build.`)
    return 1
  }

  try {
    switch (cmd.kind) {
      case 'start':
        return handlers.start ? await handlers.start(cmd, stderr) : notAvailable('start')
      case 'mcp':
        return handlers.mcp ? await handlers.mcp() : notAvailable('mcp')
      case 'mcp-config':
        return handlers.mcpConfig ? await handlers.mcpConfig(cmd) : notAvailable('mcp config')
      case 'mcp-install':
        return handlers.mcpInstall ? await handlers.mcpInstall(cmd) : notAvailable('mcp install')
      case 'mcp-token-rotate':
        return handlers.tokenRotate ? await handlers.tokenRotate() : notAvailable('mcp token rotate')
    }
  } catch (err) {
    stderr(`opendeploy: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}
