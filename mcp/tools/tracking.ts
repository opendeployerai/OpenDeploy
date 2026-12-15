// Org history tool: `get_tracking_status` (pipeline-project-ux-and-org-tracking R14.2).
//
// A read tool: it reports whether tracking is on for an Environment, a summary
// of its Tracking_Selection, and the last finished Sync. The data comes from
// OrgTracker.getStatus, which reads the Local_Database only. No tool changes a
// Tracking_Selection, turns tracking on or off, or deletes history (R14.3).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { defaultHistoryTracker } from '@/lib/org-history/history-sides'
import type { TrackingStatus } from '@/lib/org-history/tracker'
import { buildSummary } from '../results'
import { type AnyToolDefinition, defineTool } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

const GetTrackingStatusInput = z.object({
  environment: z.string().min(1).max(200).describe('The Environment label, from list_environments'),
})

const GetTrackingStatusOutput = z.object({
  environment: z.string(),
  enabled: z.boolean(),
  selection: z.object({
    /** True when every supported metadata type is tracked. */
    all: z.boolean(),
    types: z.array(z.string()),
    /** Components selected one by one, outside the selected types. */
    componentCount: z.number().int().min(0),
  }),
  /** Components stored in the Environment's History_Branch. */
  trackedComponentCount: z.number().int().min(0),
  /** True while a Sync runs. */
  syncing: z.boolean(),
  /** The newest finished Sync; null before the first one. */
  lastSync: z
    .object({
      at: z.string(),
      status: z.enum(['succeeded', 'failed']),
      /** Components the Sync retrieved or deleted. */
      changed: z.number().int().min(0),
    })
    .nullable(),
})

type Output = z.infer<typeof GetTrackingStatusOutput>

/** The tool's view of a TrackingStatus. `recentSyncs` is newest first. */
export function toTrackingStatusOutput(label: string, status: TrackingStatus): Output {
  const last = status.recentSyncs.find((sync) => sync.status !== 'running')
  return {
    environment: label,
    enabled: status.enabled,
    selection: { all: status.selection.all, types: [...status.selection.types], componentCount: status.selection.components.length },
    trackedComponentCount: status.componentCount,
    syncing: status.running !== null,
    lastSync:
      last && last.status !== 'running'
        ? { at: last.finishedAt ?? last.startedAt, status: last.status, changed: last.changedCount + last.deletedCount }
        : null,
  }
}

export const getTrackingStatus = defineTool({
  name: 'get_tracking_status',
  title: 'Get tracking status',
  description:
    "Reports org history tracking for an Environment: whether tracking is on, a summary of the Tracking_Selection " +
    '(all types, the selected types, and the number of single components), how many components the history ' +
    'holds, whether a Sync is running, and the time and result of the last Sync. Tracking is set up by the ' +
    'Local_User in OpenDeployer; no tool changes it. Changes nothing (reads the Local_Database and does not ' +
    'contact Salesforce). Cannot start an Approval_Request.',
  group: 'environment',
  category: 'read',
  needs: [],
  input: GetTrackingStatusInput,
  output: GetTrackingStatusOutput,
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'environment', label: input.environment, role: 'read' }],
  summarize: (out) => {
    if (!out.enabled) {
      return buildSummary({
        status: `Tracking is off for ${out.environment}`,
        nextAction: 'comparisons retrieve live; ask the Local_User to turn on tracking in OpenDeployer for faster comparisons',
      })
    }
    const scope = out.selection.all
      ? 'all types'
      : `${out.selection.types.length} type${out.selection.types.length === 1 ? '' : 's'} and ${out.selection.componentCount} component${out.selection.componentCount === 1 ? '' : 's'}`
    const last = out.lastSync ? `last Sync ${out.lastSync.status} at ${out.lastSync.at}` : 'no Sync has finished yet'
    return buildSummary({
      status: `Tracking is on for ${out.environment} (${scope}); ${last}${out.syncing ? '; a Sync is running' : ''}`,
      detail: `${out.trackedComponentCount} component${out.trackedComponentCount === 1 ? '' : 's'} in history.`,
    })
  },
  handler: async (input, ctx) => {
    const { registry } = ctx.services
    // The pipeline has checked the label exists in the current mode and is not `off`.
    const environments = await registry.listEnvironments()
    const env = environments.find((e) => e.label === input.environment) ?? environments.find((e) => e.id === input.environment)
    if (!env) {
      return {
        ok: false,
        failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: input.environment } },
      }
    }
    // The process-wide Org_Tracker (getOrgTracker) unless the services inject one.
    const tracker = await (ctx.services.orgTracker ?? defaultHistoryTracker)()
    return { ok: true, value: toTrackingStatusOutput(env.label, await tracker.getStatus(env.id)) }
  },
})

export const trackingTools: AnyToolDefinition[] = [getTrackingStatus]
