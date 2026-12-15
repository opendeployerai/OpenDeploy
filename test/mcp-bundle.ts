// Test support for the built `opendeploy mcp` bundle: builds a private copy of
// the CLI bundle and spawns it as an MCP client would (cli/mcp-stdio.*.test.ts).
//
// Each test file passes its own name, so parallel files (and cli/build.test.ts,
// which rebuilds dist/cli) never swap a bundle another file is running.

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildCli } from '../scripts/build-cli.mjs'

const root = path.resolve(__dirname, '..')

/** Builds `dist/cli-smoke/<name>.mjs` and returns its path. */
export async function buildTestBundle(name: string): Promise<string> {
  const outfile = `dist/cli-smoke/${name}.mjs`
  await buildCli({ logLevel: 'silent', outfile })
  return path.join(root, outfile)
}

export type JsonRpcLine = {
  jsonrpc: string
  id?: number
  method?: string
  result?: Record<string, unknown> & { tools?: unknown[] }
  error?: { code: number; message: string }
}

export type McpChild = {
  child: ChildProcessWithoutNullStreams
  stdout(): string
  stderr(): string
  /** Every non-empty stdout line parsed as JSON; throws on a line that is not JSON. */
  lines(): JsonRpcLine[]
  send(message: object): void
  /** Resolves with the response to `id`; rejects after `timeoutMs`. */
  waitFor(id: number, timeoutMs?: number): Promise<JsonRpcLine>
  /** Resolves with the exit code. */
  exited: Promise<number | null>
}

export type SpawnMcpOptions = {
  /** OPENDEPLOY_* variables; any inherited OPENDEPLOY_* variable is removed first. */
  env: Record<string, string>
  /**
   * Launcher code run in the child right after `main` has been called, before
   * it is awaited. Lets a test run code inside the server process.
   */
  prelude?: string
}

/** Spawns `opendeploy mcp` from `bundle` through the same two lines as bin/opendeploy.mjs. */
export function spawnMcp(bundle: string, options: SpawnMcpOptions): McpChild {
  const launcher = [
    `const { main } = await import(${JSON.stringify(pathToFileURL(bundle).href)})`,
    'const run = main(process.argv.slice(1))',
    options.prelude ?? '',
    'process.exitCode = await run',
  ].join('\n')

  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('OPENDEPLOY_')) env[key] = value
  Object.assign(env, options.env)

  const child = spawn(process.execPath, ['--input-type=module', '-e', launcher, 'mcp'], {
    cwd: root,
    env: env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))

  // Only lines that end in a newline are complete. A large response (tools/list) can arrive in
  // several chunks, and parsing the unfinished last line would throw.
  const lines = () =>
    stdout
      .split('\n')
      .slice(0, -1)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as JsonRpcLine)

  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    lines,
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    async waitFor(id, timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const found = lines().find((line) => line.id === id && ('result' in line || 'error' in line))
        if (found) return found
        if (Date.now() > deadline) throw new Error(`no response ${id}; stderr: ${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    },
    exited,
  }
}

/** An `initialize` request for `protocolVersion`. */
export function initializeRequest(id: number, protocolVersion = '2025-06-18'): object {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 'spawn-test', version: '1.0.0' } },
  }
}
