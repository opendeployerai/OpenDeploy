// Shared helpers for tools that name a Local_Project by label.
//
// The pipeline has already resolved the label in the current mode and
// checked its Agent_Access_Level (R6.7, R10.11) before a handler runs. The
// handler resolves it again to get the record; only a removal between the two
// reads can make this lookup miss, and that is answered as `not_found`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import type { LocalProject } from '@/lib/projects/types'
import type { ErrorSource } from '../errors'
import type { McpServices } from '../services'

/** Who created a record, as tool outputs show it (R25.5). */
export const StartedBySchema = z.union([
  z.object({ kind: z.literal('user') }),
  z.object({ kind: z.literal('agent'), client: z.string(), version: z.string() }),
])

export type ProjectLookup = { ok: true; project: LocalProject } | { ok: false; failure: ErrorSource }

/**
 * The current mode's Local_Project with this label (an id is accepted too).
 * Uses the Project_Registry when it is wired, otherwise the stored projects of
 * the configured mode.
 */
export async function findProject(services: Pick<McpServices, 'projects' | 'storage'>, label: string): Promise<ProjectLookup> {
  const projects: LocalProject[] = services.projects
    ? await services.projects.list()
    : await services.storage.projects.list({ mode: getConfig().orgSource })
  const project = projects.find((p) => p.label === label) ?? projects.find((p) => p.id === label)
  if (project) return { ok: true, project }
  return { ok: false, failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'project', label } } }
}
