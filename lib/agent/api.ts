// Shared pieces of the `/api/agent/*` routes (design, "Agent access settings,
// approvals, and activity in the UI").
//
// No function here logs or returns the MCP_Token: the settings view carries
// only whether a token exists and when it was created (R3.5). The token is
// returned by the two routes that create it, once.
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { configContextFromProcess, type ConfigContext } from '@/cli/mcp-config'
import { getConfig } from '@/lib/config'
import { serverPort } from '@/lib/request-guard'
import { getStorage, type OrgSourceMode, type Storage } from '@/lib/storage'
import type { AgentSettings } from '@/lib/storage/types'
import { createTokenService, type TokenService } from '@/mcp/http/token'

/** An MCP_Session is listed while its heartbeat is at most this old (R24.6). */
export const LIVE_SESSION_MAX_AGE_MS = 30_000

export function currentMode(): OrgSourceMode {
  return getConfig().orgSource
}

/** `http://127.0.0.1:<port>/mcp`, the HTTP_Transport address of this Web_App. */
export function httpAddress(env: Record<string, string | undefined> = process.env): string {
  return `http://127.0.0.1:${serverPort(env)}/mcp`
}

export function tokenService(storage: Storage = getStorage()): TokenService {
  return createTokenService({ storage })
}

export type AgentSettingsView = AgentSettings & {
  httpAddress: string
  tokenExists: boolean
  /** When the current token was created or last rotated; null without a token. */
  tokenCreatedAt: string | null
}

export async function readSettingsView(storage: Storage = getStorage()): Promise<AgentSettingsView> {
  const [settings, token] = await Promise.all([storage.agentSettings.get(), storage.mcpToken.get()])
  return {
    enabled: settings.enabled,
    httpEnabled: settings.httpEnabled,
    elicitationApproval: settings.elicitationApproval,
    auditRetentionDays: settings.auditRetentionDays,
    httpAddress: httpAddress(),
    tokenExists: token !== null,
    tokenCreatedAt: token ? (token.rotatedAt ?? token.createdAt) : null,
  }
}

/** Ids of the active Environments and the Local_Projects of the current mode. */
export async function scopeIds(storage: Storage = getStorage()): Promise<{ environments: string[]; projects: string[] }> {
  const mode = currentMode()
  const [envs, projects] = await Promise.all([storage.environments.list(), storage.projects.list({ mode })])
  return {
    environments: envs.filter((e) => e.mode === mode && e.removedAt === null).map((e) => e.id),
    projects: projects.map((p) => p.id),
  }
}

/** Gives every Environment and Local_Project without a level `full-with-approval` (R6.5). */
export async function fillMissingLevels(storage: Storage = getStorage()): Promise<void> {
  const ids = await scopeIds(storage)
  await storage.accessLevels.fillMissing('environment', ids.environments)
  await storage.accessLevels.fillMissing('project', ids.projects)
}

const LAUNCHER = path.join('bin', 'opendeploy.mjs')

/**
 * The folder the Web_App's CLI_Bundle launcher is resolved from (R1.7).
 *
 * When the Server_Process runs from the Server_Bundle, `process.argv[1]` is
 * `<bundle>/server.js` and the launcher sits next to it at
 * `<bundle>/bin/opendeploy.mjs`. That folder is used whatever folder the
 * command was started in. `import.meta.url` and `__dirname` are not used,
 * because Next compiles this module into `.next/server/...` chunks where they
 * do not point at the bundle root.
 *
 * In repo development (`pnpm dev`, `pnpm start`) `argv[1]` is Next's own bin
 * script with no launcher beside it, so the project root (cwd) is used.
 */
export function webAppRoot(
  argv1: string | undefined = process.argv[1],
  cwd: string = process.cwd(),
  exists: (p: string) => boolean = existsSync,
): string {
  if (argv1) {
    const scriptDir = path.dirname(path.resolve(cwd, argv1))
    if (exists(path.join(scriptDir, LAUNCHER))) return scriptDir
  }
  return cwd
}

/** The absolute path of `bin/opendeploy.mjs`, resolved from the folder the Web_App runs from (R1.7). */
export function webAppEntryPath(root: string = webAppRoot()): string {
  const entry = path.resolve(root, LAUNCHER)
  try {
    return realpathSync(entry)
  } catch {
    return entry
  }
}

/** The ConfigContext of the Web_App process, so the screen prints what `opendeploy mcp config` prints (R24.5). */
export function webAppConfigContext(): ConfigContext {
  return configContextFromProcess({ entryPath: webAppEntryPath() })
}
