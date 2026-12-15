/**
 * Browser-safe helpers for the Agent access screen (design, "Agent access
 * screen"). Pure functions and constants only, so they can be tested without
 * a DOM. Nothing here touches the MCP_Token.
 */

import type { McpClientName } from '../../cli/mcp-config'
import type { AgentAccessLevel } from '../../mcp/access/levels'
import { AUDIT_RETENTION_MAX_DAYS, AUDIT_RETENTION_MIN_DAYS, type OrgType } from '../storage/types'

export { AUDIT_RETENTION_MAX_DAYS, AUDIT_RETENTION_MIN_DAYS }

/** The default retention period shown before the settings load (R23.4). */
export const AUDIT_RETENTION_DEFAULT_DAYS = 90

/** How often the open sessions table refreshes (R24.6). */
export const SESSIONS_REFRESH_MS = 10_000

// --- Levels (R24.3) ---------------------------------------------------------

/** The four levels in the order the selects list them, least permissive first. */
export const LEVEL_OPTIONS: readonly { value: AgentAccessLevel; label: string }[] = [
  { value: 'off', label: 'Off (hidden from agents)' },
  { value: 'read-only', label: 'Read only' },
  { value: 'non-production', label: 'Non-production changes' },
  { value: 'full-with-approval', label: 'Full, production needs approval' },
]

export function levelLabel(level: AgentAccessLevel): string {
  return LEVEL_OPTIONS.find((option) => option.value === level)?.label ?? level
}

export function isAgentAccessLevel(value: string): value is AgentAccessLevel {
  return LEVEL_OPTIONS.some((option) => option.value === value)
}

/** An Environment is a Production_Environment exactly when its org type is production. */
export function showProductionChip(env: { orgType: OrgType | string }): boolean {
  return env.orgType === 'production'
}

// --- Audit retention (R23.4, R23.5) ----------------------------------------

export type RetentionInput = { ok: true; days: number } | { ok: false; message: string }

/** Checks the retention text before it is sent: a whole number of days from 1 to 3650. */
export function parseRetentionInput(text: string): RetentionInput {
  const trimmed = text.trim()
  const rule = `Enter a whole number of days from ${AUDIT_RETENTION_MIN_DAYS} to ${AUDIT_RETENTION_MAX_DAYS}.`
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: rule }
  const days = Number(trimmed)
  if (!Number.isSafeInteger(days) || days < AUDIT_RETENTION_MIN_DAYS || days > AUDIT_RETENTION_MAX_DAYS) {
    return { ok: false, message: rule }
  }
  return { ok: true, days }
}

// --- Client snippets (R24.5) -----------------------------------------------

export type SnippetTransport = 'stdio' | 'http'

/** The snippet tabs, in the order the design lists them. Same names as `opendeploy mcp config`. */
export const CLIENT_TABS = [
  { client: 'claude-code', label: 'Claude Code' },
  { client: 'claude-desktop', label: 'Claude Desktop' },
  { client: 'cursor', label: 'Cursor' },
  { client: 'kiro', label: 'Kiro' },
  { client: 'vscode', label: 'VS Code' },
  { client: 'generic', label: 'Generic JSON' },
] as const satisfies readonly { client: McpClientName; label: string }[]

export type ClientTab = (typeof CLIENT_TABS)[number]['client']

/** Claude Desktop starts its servers itself and takes no HTTP entry. */
export function clientSupportsHttp(client: ClientTab): boolean {
  return client !== 'claude-desktop'
}

/** The transports the selector offers for a client: HTTP only while it is on and the client supports it. */
export function availableTransports(client: ClientTab, httpEnabled: boolean): SnippetTransport[] {
  return httpEnabled && clientSupportsHttp(client) ? ['stdio', 'http'] : ['stdio']
}

/** The transport to show: the requested one when it is available, otherwise stdio. */
export function selectTransport(client: ClientTab, requested: SnippetTransport, httpEnabled: boolean): SnippetTransport {
  return availableTransports(client, httpEnabled).includes(requested) ? requested : 'stdio'
}

/** The `/api/agent/config` address of one tab. */
export function configUrl(client: ClientTab, transport: SnippetTransport): string {
  const query = new URLSearchParams({ client, transport })
  return `/api/agent/config?${query.toString()}`
}

// --- Text -------------------------------------------------------------------

/** The one-line state under the Agent access switch. */
export function agentAccessStateText(enabled: boolean): string {
  return enabled
    ? 'On. Agents can use OpenDeployer tools within the levels below.'
    : 'Off. Agents get agent_access_off from every tool except the guide.'
}

export const ELICITATION_REASON =
  'Some MCP clients let an agent answer prompts automatically, so a label typed into a prompt is weaker proof than typing it here.'

export const ROTATE_WARNING = 'The old token stops working at once. Every HTTP client must be updated with the new token.'

export function tokenExistsText(createdAt: string | null): string {
  return createdAt ? `A token exists. Created ${formatTime(createdAt)}.` : 'A token exists.'
}

/** A readable local time, or the raw text when it does not parse. */
export function formatTime(iso: string): string {
  const time = new Date(iso)
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString()
}
