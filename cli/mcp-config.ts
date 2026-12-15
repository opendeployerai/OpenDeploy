// Client configuration builder for `opendeploy mcp config` (R5.1 to R5.4) and,
// later, `opendeploy mcp install` and `GET /api/agent/config`.
//
// `buildClientConfig` and `renderSnippet` are pure: they read nothing from the
// process, the file system, or the environment. Everything machine-specific
// comes in through `ConfigContext`, which `configContextFromProcess` fills for
// the CLI. Paths are joined with `path.win32` or `path.posix` chosen by
// `ctx.platform`, so the output does not depend on the host running the code.
//
// HTTP entries never contain the MCP_Token (R5.4). Each uses the client's own
// secret mechanism, or a visible placeholder where the client has none.
//
// Sources (Implementation check 2, task 14.3; paraphrased, checked against the
// official documentation of each client):
// - Claude Code, https://code.claude.com/docs/en/mcp
//   Project file `.mcp.json` with an `mcpServers` object. An entry with no
//   `type` is read as stdio, and an entry with a `url` but no `type` is
//   rejected, so HTTP entries need `"type": "http"`. `${VAR}` and
//   `${VAR:-default}` expand in `command`, `args`, `env`, `url`, and `headers`.
//   Toward remote servers Claude Code blanks a fixed set of its own and cloud
//   provider credential variables; OPENDEPLOY_MCP_TOKEN is not in that set.
//   Local and user scopes live in `~/.claude.json`, written by `claude mcp add`
//   / `claude mcp add-json` with `--scope`.
// - Cursor, https://cursor.com/docs/context/mcp (at the time of the check this
//   address redirected to https://docs.grok.com/build/agents-window/mcp, which
//   carries the same Cursor MCP page). `mcpServers` in `~/.cursor/mcp.json` or
//   the project's `.cursor/mcp.json`. The stdio field table marks `type`
//   (`"stdio"`) as required, so stdio entries include it; remote entries are
//   `url` plus optional `headers`. Config interpolation resolves `${env:NAME}`
//   in `command`, `args`, `env`, `url`, and `headers`.
// - Claude Desktop, https://modelcontextprotocol.io/docs/develop/connect-local-servers
//   `mcpServers` with `command`, `args`, `env` in claude_desktop_config.json,
//   opened with Settings > Developer > Edit Config. Official locations: macOS
//   `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`,
//   Linux `~/.config/Claude/`. VS Code's discovery table (below) adds that
//   Linux honours `$XDG_CONFIG_HOME/Claude/` when that variable is set.
// - Kiro, https://kiro.dev/docs/mcp/configuration/
//   `mcpServers` in `.kiro/settings/mcp.json` (workspace, wins) or
//   `~/.kiro/settings/mcp.json` (user). Both entry kinds take `disabled`
//   (default false) and `autoApprove` (tool names); remote entries are `url`
//   plus `headers`. Kiro expands `${VAR}`, including in headers, but only for
//   variables listed in its "Mcp Approved Env Vars" setting, so the entry keeps
//   a visible placeholder rather than relying on that setting.
// - VS Code, https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
//   Editor-managed format in `.vscode/mcp.json` or the user profile `mcp.json`:
//   top-level `servers`, `type` required (`stdio`, `http`, `sse`), and an
//   optional `inputs` array whose `promptString` entries (`id`, `description`,
//   `password`) are referenced as `${input:id}`; VS Code prompts once and
//   stores the value securely. The page also describes a newer portable
//   Copilot format (workspace-root `.mcp.json`, `mcpServers`, `${NAME}`) that
//   does not support `inputs`; this builder keeps the editor-managed format.

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { getConfig, type OrgSource } from '../lib/config'
import { serverPort } from '../lib/request-guard'

export const MCP_CLIENTS = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'kiro',
  'vscode',
  'generic',
] as const
export type McpClientName = (typeof MCP_CLIENTS)[number]

export type ConfigScope = 'user' | 'project'

export type ConfigContext = {
  /** Absolute path of the Node.js executable (R5.3). */
  nodePath: string
  /** Absolute path of `bin/opendeploy.mjs`. */
  entryPath: string
  /** OPENDEPLOY_DATA_DIR in effect. */
  dataDir: string
  /** OPENDEPLOY_ORG_SOURCE in effect. */
  orgSource: OrgSource
  /** `http://127.0.0.1:<port>/mcp`. */
  httpUrl: string
  platform: NodeJS.Platform
  home: string
  cwd: string
  /** `%APPDATA%` on Windows. */
  appData?: string
}

export type ClientConfig = {
  client: McpClientName
  /** VS Code uses `servers`; every other client uses `mcpServers`. */
  serversKey: 'mcpServers' | 'servers'
  /** The value stored under `<serversKey>.opendeploy`. */
  entry: Record<string, unknown>
  /** The whole snippet, valid JSON. */
  document: Record<string, unknown>
  /** The file to edit for a scope, or null when the client has no such file. */
  filePath(scope: ConfigScope): string | null
  /** Printed on stderr, never part of the JSON. */
  notes: string[]
}

export const SERVER_NAME = 'opendeploy'
export const TOKEN_ENV_VAR = 'OPENDEPLOY_MCP_TOKEN'
export const TOKEN_PLACEHOLDER = `<${TOKEN_ENV_VAR}>`
export const VSCODE_TOKEN_INPUT_ID = 'opendeploy-token'

export function isMcpClient(name: string): name is McpClientName {
  return (MCP_CLIENTS as readonly string[]).includes(name)
}

function pathsFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function stdioEntry(ctx: ConfigContext): Record<string, unknown> {
  return {
    command: ctx.nodePath,
    args: [ctx.entryPath, 'mcp'],
    env: { OPENDEPLOY_DATA_DIR: ctx.dataDir, OPENDEPLOY_ORG_SOURCE: ctx.orgSource },
  }
}

function bearer(value: string): Record<string, string> {
  return { Authorization: `Bearer ${value}` }
}

function filePathsFor(
  client: McpClientName,
  ctx: ConfigContext,
): { user: string | null; project: string | null } {
  const p = pathsFor(ctx.platform)
  switch (client) {
    case 'claude-code':
      // User scope lives in ~/.claude.json, which Claude Code rewrites itself;
      // it is added with `claude mcp add-json --scope user` instead.
      return { user: null, project: p.join(ctx.cwd, '.mcp.json') }
    case 'claude-desktop': {
      let dir: string
      if (ctx.platform === 'win32') {
        dir = p.join(ctx.appData ?? p.join(ctx.home, 'AppData', 'Roaming'), 'Claude')
      } else if (ctx.platform === 'darwin') {
        dir = p.join(ctx.home, 'Library', 'Application Support', 'Claude')
      } else {
        dir = p.join(ctx.home, '.config', 'Claude')
      }
      return { user: p.join(dir, 'claude_desktop_config.json'), project: null }
    }
    case 'cursor':
      return {
        user: p.join(ctx.home, '.cursor', 'mcp.json'),
        project: p.join(ctx.cwd, '.cursor', 'mcp.json'),
      }
    case 'kiro':
      return {
        user: p.join(ctx.home, '.kiro', 'settings', 'mcp.json'),
        project: p.join(ctx.cwd, '.kiro', 'settings', 'mcp.json'),
      }
    case 'vscode':
      // The user profile file is opened with "MCP: Open User Configuration".
      return { user: null, project: p.join(ctx.cwd, '.vscode', 'mcp.json') }
    case 'generic':
      return { user: null, project: null }
  }
}

function buildEntry(
  client: McpClientName,
  ctx: ConfigContext,
  http: boolean,
): Record<string, unknown> {
  if (!http) {
    const base = stdioEntry(ctx)
    switch (client) {
      case 'claude-code':
      case 'cursor':
      case 'vscode':
        return { type: 'stdio', ...base }
      case 'kiro':
        return { ...base, disabled: false, autoApprove: [] }
      default:
        return base
    }
  }
  switch (client) {
    case 'claude-code':
      return { type: 'http', url: ctx.httpUrl, headers: bearer(`\${${TOKEN_ENV_VAR}}`) }
    case 'cursor':
      return { url: ctx.httpUrl, headers: bearer(`\${env:${TOKEN_ENV_VAR}}`) }
    case 'kiro':
      return {
        url: ctx.httpUrl,
        headers: bearer(TOKEN_PLACEHOLDER),
        disabled: false,
        autoApprove: [],
      }
    case 'vscode':
      return { type: 'http', url: ctx.httpUrl, headers: bearer(`\${input:${VSCODE_TOKEN_INPUT_ID}}`) }
    default:
      return { url: ctx.httpUrl, headers: bearer(TOKEN_PLACEHOLDER) }
  }
}

function tokenNote(client: McpClientName): string {
  const source =
    'Get a token from the Agent access settings screen or with `opendeploy mcp token rotate`.'
  switch (client) {
    case 'claude-code':
    case 'cursor':
      return `Set the ${TOKEN_ENV_VAR} environment variable to the MCP token before starting the client. ${source}`
    case 'vscode':
      return `VS Code asks for the MCP token the first time it starts the server and stores it securely. ${source}`
    default:
      return `Replace ${TOKEN_PLACEHOLDER} with the MCP token. Do not commit the file once it holds the token. ${source}`
  }
}

function buildNotes(
  client: McpClientName,
  ctx: ConfigContext,
  http: boolean,
  files: { user: string | null; project: string | null },
  entry: Record<string, unknown>,
): string[] {
  const notes: string[] = []
  const projectWord = client === 'kiro' || client === 'vscode' ? 'Workspace' : 'Project'

  if (files.user) notes.push(`User configuration file: ${files.user}`)
  if (client === 'claude-code') {
    notes.push(
      `User scope: run \`claude mcp add-json --scope user ${SERVER_NAME} '${JSON.stringify(entry)}'\` instead of editing ~/.claude.json.`,
    )
  }
  if (client === 'vscode') {
    notes.push('User configuration: run the command "MCP: Open User Configuration" in VS Code and add the entry there.')
  }
  if (files.project) notes.push(`${projectWord} configuration file: ${files.project}`)
  if (client === 'generic') {
    notes.push(`Add the "${SERVER_NAME}" entry to your MCP client's configuration under its servers object.`)
  }

  if (client === 'claude-desktop' && ctx.platform === 'win32') {
    notes.push(
      'If you installed Claude Desktop from the Microsoft Store (MSIX), it can read a virtualized copy of this file. ' +
        'When editing the path above has no effect, open the file with Settings > Developer > Edit Config.',
    )
  }

  if (http) {
    notes.push(tokenNote(client))
    notes.push(`The HTTP transport needs the OpenDeployer web app running at ${ctx.httpUrl} with Agent access turned on.`)
  } else {
    notes.push(
      'This snippet contains absolute paths from this machine. Do not commit a project or workspace file that holds it.',
    )
  }
  return notes
}

export function buildClientConfig(
  client: McpClientName,
  ctx: ConfigContext,
  opts: { http: boolean },
): ClientConfig | { error: string } {
  if (opts.http && client === 'claude-desktop') {
    return {
      error:
        'Claude Desktop does not support the HTTP transport in its configuration file. ' +
        'Run `opendeploy mcp config --client claude-desktop` without --http to use stdio.',
    }
  }

  const serversKey = client === 'vscode' ? 'servers' : 'mcpServers'
  const entry = buildEntry(client, ctx, opts.http)
  const document: Record<string, unknown> = {}
  if (client === 'vscode' && opts.http) {
    document.inputs = [
      {
        type: 'promptString',
        id: VSCODE_TOKEN_INPUT_ID,
        description: 'OpenDeployer MCP token',
        password: true,
      },
    ]
  }
  document[serversKey] = { [SERVER_NAME]: entry }

  const files = filePathsFor(client, ctx)
  return {
    client,
    serversKey,
    entry,
    document,
    filePath: (scope) => files[scope],
    notes: buildNotes(client, ctx, opts.http, files, entry),
  }
}

export function renderSnippet(config: ClientConfig): string {
  return `${JSON.stringify(config.document, null, 2)}\n`
}

/**
 * The absolute path of the launcher. The launcher is the script Node runs, so
 * `argv[1]` names it; `realpath` follows a global-install symlink.
 */
export function resolveEntryPath(argv1: string | undefined = process.argv[1]): string {
  if (!argv1) throw new Error('Cannot find the OpenDeployer CLI entry script (process.argv[1] is empty).')
  const absolute = path.resolve(argv1)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

/** The CLI's ConfigContext, read from this process. */
export function configContextFromProcess(
  overrides: Partial<ConfigContext> = {},
  env: Record<string, string | undefined> = process.env,
): ConfigContext {
  const config = getConfig()
  return {
    nodePath: process.execPath,
    entryPath: overrides.entryPath ?? resolveEntryPath(),
    dataDir: config.dataDir,
    orgSource: config.orgSource,
    httpUrl: `http://127.0.0.1:${serverPort(env)}/mcp`,
    platform: process.platform,
    home: homedir(),
    cwd: process.cwd(),
    appData: env.APPDATA,
    ...overrides,
  }
}

export type McpConfigDeps = {
  context?: () => ConfigContext
  stdout?: (text: string) => void
  stderr?: (text: string) => void
}

/** `opendeploy mcp config --client <name> [--http]`: snippet on stdout, notes on stderr (R5.1). */
export async function runMcpConfig(
  cmd: { client: McpClientName; http: boolean },
  deps: McpConfigDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text))
  const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text))
  const ctx = (deps.context ?? (() => configContextFromProcess()))()

  const config = buildClientConfig(cmd.client, ctx, { http: cmd.http })
  if ('error' in config) {
    stderr(`${config.error}\n`)
    return 2
  }
  stdout(renderSnippet(config))
  for (const note of config.notes) stderr(`${note}\n`)
  return 0
}
