// The Agent data migration gate (bulk-data-migration R14.2 to R14.4).
//
// `migrationToolGate` is pure. `authorize` calls it for every
// `data-nonprod-write` tool (`start_migration_run`); the read migration tools
// go through the ordinary `read` row of the decision table, which gives the
// same answer. The Deployment_Assistant calls it with the same facts.
//
// The rules, in order; a refusal returns the first one that fails:
//
// 1. `start_migration_run` with a Production_Environment target (R14.4):
//    `production_migration_ui_only`. Never an Approval_Request.
// 2. Levels (R14.2, R14.3): every migration tool needs `read-only` on the
//    source; the read tools, Dry_Runs, and Data_Comparisons need `read-only`
//    on the target, and `start_migration_run` needs `non-production` on the
//    target: `permission_denied`, naming the source first on a tie.
//
// An allowed call always goes `direct`.
import type { OrgType } from '@/lib/storage/types'
import { type AgentAccessLevel, rank } from './levels'

/** The seven migration tools (R14.1). */
export const MIGRATION_TOOL_NAMES = [
  'list_migration_plans',
  'get_migration_plan',
  'start_migration_dry_run',
  'start_migration_run',
  'get_migration_run',
  'start_data_comparison',
  'get_data_comparison',
] as const

export type MigrationToolName = (typeof MIGRATION_TOOL_NAMES)[number]

/** The only migration tool that writes to an org. */
export const MIGRATION_WRITE_TOOL: MigrationToolName = 'start_migration_run'

/** One Environment with its current Agent_Access_Level. */
export type MigrationLevelFact = { id: string; label: string; level: AgentAccessLevel }

export type MigrationGateInput = {
  tool: MigrationToolName
  source: MigrationLevelFact
  target: MigrationLevelFact & { orgType: OrgType }
}

export type MigrationDenial =
  | {
      code: 'access_denied'
      errorCode: 'permission_denied'
      scope: 'environment'
      side: 'source' | 'target'
      label: string
      level: AgentAccessLevel
      needs: AgentAccessLevel
    }
  | { code: 'production_migration_ui_only'; errorCode: 'production_migration_ui_only'; label: string }

export type MigrationGateDecision = { allow: true; route: 'direct' } | { allow: false; denial: MigrationDenial }

/** The level each side needs for `tool` (R14.2, R14.3). */
export function migrationLevelsNeeded(tool: MigrationToolName): { source: AgentAccessLevel; target: AgentAccessLevel } {
  return { source: 'read-only', target: tool === MIGRATION_WRITE_TOOL ? 'non-production' : 'read-only' }
}

export function migrationToolGate(input: MigrationGateInput): MigrationGateDecision {
  if (input.tool === MIGRATION_WRITE_TOOL && input.target.orgType === 'production') {
    return deny({ code: 'production_migration_ui_only', errorCode: 'production_migration_ui_only', label: input.target.label })
  }
  const needs = migrationLevelsNeeded(input.tool)
  for (const side of ['source', 'target'] as const) {
    const fact = input[side]
    if (rank(fact.level) < rank(needs[side])) {
      return deny({
        code: 'access_denied',
        errorCode: 'permission_denied',
        scope: 'environment',
        side,
        label: fact.label,
        level: fact.level,
        needs: needs[side],
      })
    }
  }
  return { allow: true, route: 'direct' }
}

function deny(denial: MigrationDenial): MigrationGateDecision {
  return { allow: false, denial }
}
