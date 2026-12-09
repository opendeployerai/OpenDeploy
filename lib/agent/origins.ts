// Which Client_Identity created a deployment, Promotion, or User_Story, as the
// Web_App routes show it (R25.5, design "Agent labels and activity").
//
// The routes add `startedBy` to each item: the creating Agent, or `null` for a
// record the Local_User created. The lookup reuses `startedByMap` from
// `mcp/origins.ts`, so the routes and the MCP tools read `agent_origins` the
// same way. Client components import only the types of this module.
import { getStorage } from '@/lib/storage'
import type { AgentOriginEntity, Storage } from '@/lib/storage/types'
import { startedByMap } from '@/mcp/origins'

/** The Agent that created a record. */
export type AgentOrigin = { kind: 'agent'; client: string; version: string }

/** `startedBy` on a route item: the creating Agent, or `null` when the Local_User created it. */
export type StartedByView = AgentOrigin | null

export type OriginsOptions = {
  /** Promotions and stories are keyed per project; deployments are not. */
  projectId?: string
  storage?: Storage
}

/** The creating Agent of each of `ids`. Every id gets an entry; a record with no recorded client maps to `null`. */
export async function originsFor(
  entity: AgentOriginEntity,
  ids: readonly string[],
  options: OriginsOptions = {},
): Promise<Map<string, StartedByView>> {
  const storage = options.storage ?? getStorage()
  const started = await startedByMap(storage, entity, ids, options.projectId)
  return new Map(ids.map((id) => {
    const origin = started.get(id)
    return [id, origin && origin.kind === 'agent' ? { kind: 'agent', client: origin.client, version: origin.version } : null] as const
  }))
}

/** Each item with its `startedBy` from `origins`; an id missing from the map is `null`. */
export function withStartedBy<T extends { id: string }>(
  items: readonly T[],
  origins: ReadonlyMap<string, StartedByView>,
): Array<T & { startedBy: StartedByView }> {
  return items.map((item) => ({ ...item, startedBy: origins.get(item.id) ?? null }))
}

/** `originsFor` and `withStartedBy` in one step. */
export async function labelOrigins<T extends { id: string }>(
  entity: AgentOriginEntity,
  items: readonly T[],
  options: OriginsOptions = {},
): Promise<Array<T & { startedBy: StartedByView }>> {
  return withStartedBy(items, await originsFor(entity, items.map((item) => item.id), options))
}
