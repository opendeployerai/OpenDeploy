// Agent_Access_Levels and tool categories (R6).
//
// The level types, the level order, and the helpers `authorize` uses to
// compute the Effective_Access_Level of a call (R6.6).

/** The Agent_Access_Level of one Environment or Local_Project (R6.4). */
export type AgentAccessLevel = 'off' | 'read-only' | 'non-production' | 'full-with-approval'

/** Levels from least to most permissive. The index is the level's rank. */
export const LEVEL_ORDER = ['off', 'read-only', 'non-production', 'full-with-approval'] as const satisfies readonly AgentAccessLevel[]

/** The position of `level` in LEVEL_ORDER: `off` is 0, `full-with-approval` is 3. */
export function rank(level: AgentAccessLevel): number {
  const index = LEVEL_ORDER.indexOf(level)
  if (index < 0) throw new Error(`Unknown Agent_Access_Level: ${String(level)}`)
  return index
}

/**
 * The lowest of `levels` (R6.6). A call that names no target has
 * `full-with-approval`, so an empty list returns it.
 */
export function lowest(levels: readonly AgentAccessLevel[]): AgentAccessLevel {
  let result: AgentAccessLevel = 'full-with-approval'
  for (const level of levels) {
    if (rank(level) < rank(result)) result = level
  }
  return result
}

/** The base category of a tool, used by `authorize` and the decision table. */
export type ToolCategory =
  | 'meta' // get_workflow_guide, get_agent_access: allowed with Agent_Access off (R6.2)
  | 'read' // readOnlyHint true
  | 'write-local' // changes only the Local_Database, project files, or the local Git_Repository
  | 'write-remote' // pushes to a Remote
  | 'org-nonprod-write' // validate or deploy to a non-production Environment
  | 'org-prod-validate' // Check_Only_Validation against a Production_Environment
  | 'org-prod-write' // Approval_Gated_Action
  | 'scratch-org-write' // create, delete, push to, or run tests in a scratch org; never an Approval_Request (org-lifecycle R13.5)
  | 'data-nonprod-write' // start a Migration_Run into a non-production Environment; a production target is refused (bulk-data-migration R14.3, R14.4)
