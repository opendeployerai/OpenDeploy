// Environment tools: `list_environments` and `list_changes` (R11.1 to R11.3).
//
// Both are read tools. Environments are named by their saved labels (R10.11),
// and an Environment at the Agent_Access_Level `off` is left out of every
// result (R6.7). Levels are read from the Local_Database on every call (R6.3).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import type { OrgChange } from '@/lib/salesforce/gateway'
import type { AgentAccessLevel } from '../access/levels'
import { PageInput } from '../schema'
import { buildSummary, cursorFailure, hashFilters, paginate, readTimeNote } from '../results'
import { type AnyToolDefinition, defineTool } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const READ_ORG = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const

/** Every level but `off`: an Environment at `off` is never listed (R6.7). */
const VisibleLevel = z.enum(['read-only', 'non-production', 'full-with-approval'] as const satisfies readonly Exclude<AgentAccessLevel, 'off'>[])

// --- list_environments -------------------------------------------------------

const EnvironmentItem = z.object({
  label: z.string(),
  orgType: z.enum(['production', 'sandbox', 'scratch']),
  available: z.boolean(),
  /** Why the Environment cannot be used now; null when it is available. */
  unavailableReason: z.enum(['not_authorized', 'disconnected', 'removed']).nullable(),
  /** The `sf org login web` command that authorizes the org again; null when available. */
  loginCommand: z.string().nullable(),
  /** 1-based position in the pipeline, among the Environments listed. */
  position: z.number().int().min(1),
  level: VisibleLevel,
})

export const listEnvironments = defineTool({
  name: 'list_environments',
  title: 'List environments',
  description:
    'Lists the saved Environments the agent can access, in pipeline order: label, org type, whether the org is ' +
    'available, the login command when it is not, pipeline position, and Agent_Access_Level. Use these labels ' +
    "in every other tool. Results can come from OpenDeployer's stored copy; pass refresh true to read the org again. " +
    'Changes nothing (reads the local list of authorized orgs and does not contact Salesforce). Cannot start an ' +
    'Approval_Request.',
  group: 'environment',
  category: 'read',
  needs: [],
  input: z.object({
    refresh: z
      .boolean()
      .optional()
      .describe("Run `sf org list` again instead of using OpenDeployer's stored list of authorized orgs"),
  }),
  output: z.object({
    environments: z.array(EnvironmentItem),
    /** When the list of authorized orgs behind `available` was read (ISO 8601, R10.1). */
    readAt: z.string(),
    /** True when that list is older than its Freshness_Limit; a background refresh has started. */
    stale: z.boolean(),
  }),
  annotations: READ_LOCAL,
  targets: () => [],
  summarize: (out) => {
    const readNote = readTimeNote('Org list', out.readAt, out.stale)
    if (out.environments.length === 0) {
      return buildSummary({
        status: 'No Environments are available to the agent',
        nextAction: 'ask the user to save an Environment or raise its Agent_Access_Level in OpenDeployer',
        detail: readNote ?? undefined,
      })
    }
    const unavailable = out.environments.filter((env) => !env.available)
    const list = out.environments
      .map((env) => `${env.position}. ${env.label} (${env.orgType}, ${env.level}${env.available ? '' : `, unavailable: ${env.loginCommand ?? env.unavailableReason}`})`)
      .join('; ')
    return buildSummary({
      status: `${out.environments.length} Environment${out.environments.length === 1 ? '' : 's'}${unavailable.length > 0 ? `, ${unavailable.length} unavailable` : ''}`,
      nextAction: unavailable.length > 0 ? 'ask the user to run the login command for each unavailable Environment' : undefined,
      detail: [readNote, list].filter(Boolean).join(' '),
    })
  },
  handler: async (input, ctx) => {
    const { registry, storage } = ctx.services
    const [listed, levelRows] = await Promise.all([
      registry.listOrgsWithStatus({ refresh: input.refresh === true }),
      storage.accessLevels.list('environment'),
    ])
    const environments = listed.environments
    const levels = new Map(levelRows.map((row) => [row.scopeId, row.level] as const))
    const visible = environments
      .map((env) => ({ env, level: levels.get(env.id) ?? 'off' }))
      // A missing level counts as `off`, the same reading authorize uses (R6.7).
      .filter((entry): entry is { env: (typeof environments)[number]; level: Exclude<AgentAccessLevel, 'off'> } => entry.level !== 'off')
      .sort((a, b) => a.env.position - b.env.position)
    return {
      ok: true,
      value: {
        environments: visible.map(({ env, level }, index) => ({
          label: env.label,
          orgType: env.orgType,
          available: env.availability.available,
          unavailableReason: env.availability.available ? null : env.availability.reason,
          loginCommand: env.availability.available ? null : env.availability.loginCommand,
          position: index + 1,
          level,
        })),
        readAt: listed.detail?.readAt ?? listed.fetchedAt,
        stale: listed.detail?.stale ?? false,
      },
    }
  },
})

// --- list_changes ------------------------------------------------------------

const ChangeItem = z.object({
  /** `Type:FullName`, the form select_changes accepts. */
  id: z.string(),
  type: z.string(),
  fullName: z.string(),
  modifiedBy: z.string().nullable(),
  modifiedAt: z.string().nullable(),
  /** `deleted` Changes are listed but cannot be selected (R9.7). */
  kind: z.enum(['changed', 'deleted']),
  selectable: z.boolean(),
})

const ListChangesInput = PageInput.extend({
  environment: z.string().min(1).max(200).describe('The source Environment label, from list_environments'),
  name: z.string().max(200).optional().describe('Case-insensitive text to match in the Change name or id'),
  type: z.string().max(200).optional().describe('Metadata type, for example ApexClass; case-insensitive exact match'),
  modifier: z.string().max(200).optional().describe('Case-insensitive text to match in the last modifier name'),
  refresh: z
    .boolean()
    .optional()
    .describe("Query the org again instead of using OpenDeployer's stored listing. A refresh makes earlier cursors stale."),
})

const ListChangesOutput = z.object({
  environment: z.string(),
  /** When the org was queried (ISO 8601). Cursors are bound to this listing. */
  fetchedAt: z.string(),
  /** True when the Change_Finder reused a listing made before this call. */
  cached: z.boolean(),
  /** The listing's Read_Time (ISO 8601, R10.1); the same instant as fetchedAt. */
  readAt: z.string(),
  /** True when the listing is older than its Freshness_Limit; a background refresh has started. */
  stale: z.boolean(),
  /** True when the Changes came from Source_Tracking. */
  tracking: z.boolean(),
  items: z.array(ChangeItem),
  nextCursor: z.string().nullable(),
  total: z.number().int().optional(),
  pageShortened: z.boolean().optional(),
})

const TOOL_LIST_CHANGES = 'list_changes'

export const listChanges = defineTool({
  name: TOOL_LIST_CHANGES,
  title: 'List changes',
  description:
    "Lists the Changes in an Environment's org within the Recent_Changes_Window, sorted by id, with optional " +
    "name, type, and modifier filters. Results can come from OpenDeployer's stored copy; pass refresh true to " +
    'read the org again. Deleted ' +
    'Changes are listed with selectable false and cannot be added to a deployment. Paginated: pass nextCursor ' +
    'back as cursor with the same filters. Changes nothing (queries the org read-only). Cannot start an ' +
    'Approval_Request.',
  group: 'environment',
  category: 'read',
  needs: [],
  input: ListChangesInput,
  output: ListChangesOutput,
  annotations: READ_ORG,
  // The source is only read, so a production source never counts as a production change.
  targets: (input) => [{ scope: 'environment', label: input.environment, role: 'read' }],
  summarize: (out) => {
    const total = out.total ?? out.items.length
    const deleted = out.items.filter((item) => !item.selectable).length
    const status =
      total === 0
        ? `No Changes match in ${out.environment}`
        : `${total} Change${total === 1 ? '' : 's'} match in ${out.environment}; showing ${out.items.length}`
    const nextAction = out.nextCursor
      ? 'call list_changes with the same filters and cursor set to nextCursor for more'
      : total > 0
        ? 'call select_changes with the ids to include'
        : 'widen the filters or call list_changes with refresh true'
    const notes = [readTimeNote(`Listing${out.cached ? ' (stored copy)' : ''}`, out.readAt, out.stale) ?? '']
    if (deleted > 0) notes.push(`${deleted} deleted Change${deleted === 1 ? ' is' : 's are'} listed but not selectable.`)
    return buildSummary({ status, nextAction, detail: notes.join(' ') })
  },
  handler: async (input, ctx) => {
    const { registry, finder } = ctx.services
    // The pipeline has checked the label exists in the current mode and is not `off`.
    // Only a removal between the two reads can make this lookup miss.
    const environments = await registry.listEnvironments()
    const env = environments.find((e) => e.label === input.environment) ?? environments.find((e) => e.id === input.environment)
    if (!env) {
      return {
        ok: false,
        failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: input.environment } },
      }
    }

    const calledAt = ctx.now().getTime()
    const listing = await finder.listChanges(env.id, { refresh: input.refresh === true })
    const fetchedAtMs = Date.parse(listing.fetchedAt)
    const cached = input.refresh !== true && Number.isFinite(fetchedAtMs) && fetchedAtMs < calledAt

    const matches = filterChanges(listing.changes, input).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const filterHash = hashFilters({ environment: env.id, name: norm(input.name), type: norm(input.type), modifier: norm(input.modifier) })
    const paged = paginate(matches, (change) => change.id, { cursor: input.cursor, limit: input.limit }, {
      tool: TOOL_LIST_CHANGES,
      filterHash,
      listingAt: listing.fetchedAt,
    })
    if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_LIST_CHANGES) } }

    return {
      ok: true,
      value: {
        environment: env.label,
        fetchedAt: listing.fetchedAt,
        cached,
        readAt: listing.detail?.readAt ?? listing.fetchedAt,
        stale: listing.detail?.stale ?? false,
        tracking: listing.tracking,
        items: paged.page.items.map(toItem),
        nextCursor: paged.page.nextCursor,
        total: paged.page.total,
      },
    }
  },
})

function norm(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase()
  return trimmed ? trimmed : undefined
}

/** The same matching the in-app Deployment_Assistant uses for its change listing. */
export function filterChanges(
  changes: readonly OrgChange[],
  filters: { name?: string; type?: string; modifier?: string },
): OrgChange[] {
  const name = norm(filters.name)
  const type = norm(filters.type)
  const modifier = norm(filters.modifier)
  return changes.filter(
    (change) =>
      (!name || change.name.toLowerCase().includes(name) || change.id.toLowerCase().includes(name)) &&
      (!type || change.type.toLowerCase() === type) &&
      (!modifier || (change.modifiedBy ?? '').toLowerCase().includes(modifier)),
  )
}

function toItem(change: OrgChange): z.infer<typeof ChangeItem> {
  return {
    id: change.id,
    type: change.type,
    fullName: change.name,
    modifiedBy: change.modifiedBy || null,
    modifiedAt: change.lastModified || null,
    kind: change.kind,
    selectable: change.kind !== 'deleted',
  }
}

export const environmentTools: AnyToolDefinition[] = [listEnvironments, listChanges]
