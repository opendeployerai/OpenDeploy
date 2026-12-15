// The tool catalog: every ToolDefinition in one array (R10).
//
// This is the only place tools are registered. It feeds `tools/list`,
// `tools/call`, the README table, and the contract tests. Each group module
// exports its own array so the groups can be built independently.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { AnyToolDefinition } from '../tool'
import { approvalTools } from './approvals'
import { dataMigrationTools } from './data-migration'
import { deploymentTools } from './deployments'
import { environmentTools } from './environments'
import { gitTools } from './git'
import { jobTools } from './jobs'
import { pipelineTools } from './pipelines'
import { projectTools } from './projects'
import { scratchOrgTools } from './scratch-orgs'
import { storyTools } from './stories'
import { trackingTools } from './tracking'

export const TOOL_CATALOG: readonly AnyToolDefinition[] = [
  ...environmentTools,
  ...trackingTools,
  ...deploymentTools,
  ...projectTools,
  ...gitTools,
  ...storyTools,
  ...pipelineTools,
  ...approvalTools,
  ...jobTools,
  ...scratchOrgTools,
  ...dataMigrationTools,
]

// Two groups registering the same name would make tools/call ambiguous.
{
  const seen = new Set<string>()
  for (const tool of TOOL_CATALOG) {
    if (seen.has(tool.name)) throw new Error(`Tool "${tool.name}" is registered twice in the catalog.`)
    seen.add(tool.name)
  }
}

/** The tool with this name, or undefined. */
export function findTool(name: string): AnyToolDefinition | undefined {
  return TOOL_CATALOG.find((tool) => tool.name === name)
}
