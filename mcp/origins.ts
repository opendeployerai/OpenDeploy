// Which Client_Identity created a deployment, user story, or promotion
// (R11.11, R25.5).
//
// The domain tables keep their shape (design key decision 9): the creating
// client is kept in `agent_origins`, one row per entity, written once. A
// record with no row was started by the Local_User. Deployments are not per
// project, so they use the project id `''`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { AgentOriginEntity, Storage } from '@/lib/storage/types'
import { redactResult } from './redact'
import type { ClientIdentity, ToolContext } from './tool'

/** Who started a record, as tool results show it. */
export type StartedBy = { kind: 'user' } | { kind: 'agent'; client: string; version: string }

/** Deployments are not scoped to a project. */
const NO_PROJECT = ''

export type OriginDeps = {
  /** Where a failed write is reported; defaults to standard error. */
  stderr?: (line: string) => void
}

/**
 * Records the calling session's Client_Identity as the creator of one
 * record. The first recorded client wins, and a session that reported no
 * Client_Identity records nothing. A failed write is logged and never fails
 * the tool call: the record it labels has already been created.
 */
export async function recordOrigin(
  ctx: Pick<ToolContext, 'session'> & { services: { storage: Storage } },
  entity: AgentOriginEntity,
  ref: { projectId?: string; id: string },
  deps: OriginDeps = {},
): Promise<void> {
  try {
    await ctx.services.storage.agentOrigins.record(entity, ref.projectId ?? NO_PROJECT, ref.id, ctx.session.client, ctx.session.id)
  } catch (error) {
    try {
      ;(deps.stderr ?? defaultStderr)(
        `[opendeploy-mcp] could not record the origin of ${entity} ${ref.id}: ${redactResult(error instanceof Error ? error.message : String(error))}`,
      )
    } catch {
      // Logging must not throw either.
    }
  }
}

/** `recordOrigin` for a deployment. */
export function recordDeploymentOrigin(ctx: Parameters<typeof recordOrigin>[0], deploymentId: string, deps?: OriginDeps): Promise<void> {
  return recordOrigin(ctx, 'deployment', { id: deploymentId }, deps)
}

/** `recordOrigin` for a User_Story; story ids are unique per project. */
export function recordStoryOrigin(ctx: Parameters<typeof recordOrigin>[0], projectId: string, storyId: string, deps?: OriginDeps): Promise<void> {
  return recordOrigin(ctx, 'story', { projectId, id: storyId }, deps)
}

/** `recordOrigin` for a Promotion; promotion ids are unique per project. */
export function recordPromotionOrigin(
  ctx: Parameters<typeof recordOrigin>[0],
  projectId: string,
  promotionId: string,
  deps?: OriginDeps,
): Promise<void> {
  return recordOrigin(ctx, 'promotion', { projectId, id: promotionId }, deps)
}

/** Who started each of `ids`. Every id gets an entry; one without a recorded client is `{ kind: 'user' }`. */
export async function startedByMap(
  storage: Storage,
  entity: AgentOriginEntity,
  ids: readonly string[],
  projectId: string = NO_PROJECT,
): Promise<Map<string, StartedBy>> {
  const origins = ids.length > 0 ? await storage.agentOrigins.get(entity, projectId, ids) : new Map<string, ClientIdentity>()
  return new Map(ids.map((id) => [id, toStartedBy(origins.get(id) ?? null)] as const))
}

/** Who started one record. */
export async function startedBy(
  storage: Storage,
  entity: AgentOriginEntity,
  id: string,
  projectId: string = NO_PROJECT,
): Promise<StartedBy> {
  return (await startedByMap(storage, entity, [id], projectId)).get(id) ?? { kind: 'user' }
}

export function toStartedBy(client: ClientIdentity | null): StartedBy {
  return client ? { kind: 'agent', client: client.name, version: client.version } : { kind: 'user' }
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`)
}
