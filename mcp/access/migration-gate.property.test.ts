// Feature: bulk-data-migration, Property 21: Agent migration gate
// For all combinations of source level, target level, target org type, and
// tool, migrationToolGate allows read tools, Dry_Runs, and comparisons if and
// only if both levels are at least read-only. It allows start_migration_run if
// and only if the source level is at least read-only, the target level is at
// least non-production, and the target is not a Production_Environment. A
// production target returns production_migration_ui_only and never creates an
// approval request.
// **Validates: Requirements 14.2, 14.3, 14.4**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgType } from '@/lib/storage/types'
import { type AgentAccessLevel, LEVEL_ORDER } from './levels'
import { MIGRATION_TOOL_NAMES, type MigrationGateInput, type MigrationToolName, migrationToolGate } from './migration-gate'

const RUNS = { numRuns: 300 }

const levelArb = fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER)
const idx = (level: AgentAccessLevel) => LEVEL_ORDER.indexOf(level)

const inputArb: fc.Arbitrary<MigrationGateInput> = fc.record({
  tool: fc.constantFrom<MigrationToolName>(...MIGRATION_TOOL_NAMES),
  source: fc.record({ id: fc.constant('env-src'), label: fc.constantFrom('Prod', 'UAT', 'Src'), level: levelArb }),
  target: fc.record({
    id: fc.constant('env-tgt'),
    label: fc.constantFrom('Dev', 'QA', 'Tgt'),
    level: levelArb,
    orgType: fc.constantFrom<OrgType>('production', 'sandbox', 'scratch'),
  }),
})

type Expected =
  | { kind: 'allow' }
  | { kind: 'production_migration_ui_only' }
  | { kind: 'permission_denied'; side: 'source' | 'target'; needs: AgentAccessLevel }

/** The gate rules, written independently of migrationToolGate. */
function oracle({ tool, source, target }: MigrationGateInput): Expected {
  const isWrite = tool === 'start_migration_run'
  if (isWrite && target.orgType === 'production') return { kind: 'production_migration_ui_only' }
  if (idx(source.level) < idx('read-only')) return { kind: 'permission_denied', side: 'source', needs: 'read-only' }
  const targetNeeds: AgentAccessLevel = isWrite ? 'non-production' : 'read-only'
  if (idx(target.level) < idx(targetNeeds)) return { kind: 'permission_denied', side: 'target', needs: targetNeeds }
  return { kind: 'allow' }
}

describe('Property 21: Agent migration gate', () => {
  it('allows exactly when the level and production rules hold, and refuses with the first failing rule', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const decision = migrationToolGate(input)
        const expected = oracle(input)
        // No decision ever routes to an Approval_Request.
        expect(JSON.stringify(decision)).not.toContain('approval')
        if (expected.kind === 'allow') {
          expect(decision).toEqual({ allow: true, route: 'direct' })
          return
        }
        if (expected.kind === 'production_migration_ui_only') {
          expect(decision).toEqual({
            allow: false,
            denial: { code: 'production_migration_ui_only', errorCode: 'production_migration_ui_only', label: input.target.label },
          })
          return
        }
        const fact = input[expected.side]
        expect(decision).toEqual({
          allow: false,
          denial: {
            code: 'access_denied',
            errorCode: 'permission_denied',
            scope: 'environment',
            side: expected.side,
            label: fact.label,
            level: fact.level,
            needs: expected.needs,
          },
        })
      }),
      RUNS,
    )
  })

  it('refuses start_migration_run into production at every source and target level', () => {
    fc.assert(
      fc.property(levelArb, levelArb, (sourceLevel, targetLevel) => {
        const decision = migrationToolGate({
          tool: 'start_migration_run',
          source: { id: 's', label: 'Src', level: sourceLevel },
          target: { id: 't', label: 'Prod', level: targetLevel, orgType: 'production' },
        })
        expect(decision).toMatchObject({ allow: false, denial: { errorCode: 'production_migration_ui_only', label: 'Prod' } })
      }),
      { numRuns: 100 },
    )
  })
})
