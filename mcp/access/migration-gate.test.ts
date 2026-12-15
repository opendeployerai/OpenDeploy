// Examples for the Agent data migration gate and its wiring into authorize
// and toToolError (bulk-data-migration R14.2 to R14.4). Property 21 is in
// migration-gate.property.test.ts.
import { describe, expect, it } from 'vitest'
import type { OrgType } from '@/lib/storage/types'
import { toToolError } from '../errors'
import type { ToolDescriptor } from '../tool'
import { authorize, type EnvironmentFact } from './authorize'
import type { AgentAccessLevel } from './levels'
import { type MigrationToolName, migrationToolGate } from './migration-gate'

function gate(tool: MigrationToolName, source: AgentAccessLevel, target: AgentAccessLevel, orgType: OrgType = 'sandbox') {
  return migrationToolGate({
    tool,
    source: { id: 's', label: 'Prod', level: source },
    target: { id: 't', label: 'Dev', level: target, orgType },
  })
}

describe('migrationToolGate', () => {
  it('allows read tools, Dry_Runs, and comparisons at read-only on both sides (R14.2)', () => {
    for (const tool of ['list_migration_plans', 'get_migration_plan', 'start_migration_dry_run', 'get_migration_run', 'start_data_comparison', 'get_data_comparison'] as const) {
      expect(gate(tool, 'read-only', 'read-only')).toEqual({ allow: true, route: 'direct' })
      expect(gate(tool, 'read-only', 'read-only', 'production')).toEqual({ allow: true, route: 'direct' })
      expect(gate(tool, 'off', 'full-with-approval')).toMatchObject({ allow: false, denial: { errorCode: 'permission_denied', side: 'source', needs: 'read-only' } })
      expect(gate(tool, 'read-only', 'off')).toMatchObject({ allow: false, denial: { errorCode: 'permission_denied', side: 'target', label: 'Dev' } })
    }
  })

  it('allows start_migration_run with a read-only source and a non-production target (R14.3)', () => {
    expect(gate('start_migration_run', 'read-only', 'non-production')).toEqual({ allow: true, route: 'direct' })
    expect(gate('start_migration_run', 'read-only', 'read-only')).toEqual({
      allow: false,
      denial: { code: 'access_denied', errorCode: 'permission_denied', scope: 'environment', side: 'target', label: 'Dev', level: 'read-only', needs: 'non-production' },
    })
    expect(gate('start_migration_run', 'off', 'non-production')).toMatchObject({ denial: { side: 'source', label: 'Prod' } })
  })

  it('refuses start_migration_run into production with production_migration_ui_only at every level (R14.4)', () => {
    for (const level of ['off', 'read-only', 'non-production', 'full-with-approval'] as const) {
      expect(gate('start_migration_run', 'full-with-approval', level, 'production')).toEqual({
        allow: false,
        denial: { code: 'production_migration_ui_only', errorCode: 'production_migration_ui_only', label: 'Dev' },
      })
    }
  })
})

describe('authorize for data-nonprod-write', () => {
  const START_RUN: ToolDescriptor = { name: 'start_migration_run', category: 'data-nonprod-write', annotations: { readOnlyHint: false } }

  function env(label: string, level: AgentAccessLevel, orgType: OrgType, role?: 'read'): EnvironmentFact {
    return { id: `id-${label}`, label, level, orgType, ...(role ? { role } : {}) }
  }

  function decide(environments: EnvironmentFact[]) {
    return authorize(START_RUN, { settings: { enabled: true }, targets: { environments, projects: [] }, client: null })
  }

  it('goes direct for a non-production target and never routes to approval', () => {
    expect(decide([env('Prod', 'read-only', 'production', 'read'), env('Dev', 'non-production', 'sandbox')])).toEqual({
      allow: true,
      effective: 'read-only',
      route: 'direct',
    })
  })

  it('refuses a production target, even at full-with-approval, without an approval route', () => {
    expect(decide([env('Dev', 'full-with-approval', 'sandbox', 'read'), env('Prod', 'full-with-approval', 'production')])).toEqual({
      allow: false,
      denial: { code: 'production_migration_ui_only', errorCode: 'production_migration_ui_only', label: 'Prod' },
    })
  })

  it('names the side whose level is too low, and hides an off target as not found', () => {
    expect(decide([env('Prod', 'read-only', 'production', 'read'), env('Dev', 'read-only', 'sandbox')])).toMatchObject({
      allow: false,
      denial: { errorCode: 'permission_denied', label: 'Dev', level: 'read-only', needs: 'non-production' },
    })
    expect(decide([env('Prod', 'read-only', 'production', 'read'), env('Dev', 'off', 'sandbox')])).toMatchObject({
      denial: { errorCode: 'not_found', label: 'Dev' },
    })
  })

  it('fails closed when the call names no target', () => {
    expect(decide([])).toMatchObject({ allow: false, denial: { errorCode: 'permission_denied', level: 'off' } })
  })

  it('refuses while Agent_Access is off', () => {
    expect(
      authorize(START_RUN, { settings: { enabled: false }, targets: { environments: [], projects: [] }, client: null }),
    ).toMatchObject({ denial: { errorCode: 'agent_access_off' } })
  })
})

describe('toToolError for production_migration_ui_only', () => {
  it('names the target and the Data_Migration_Screen', () => {
    expect(
      toToolError({ from: 'denial', denial: { code: 'production_migration_ui_only', errorCode: 'production_migration_ui_only', label: 'Prod' } }),
    ).toMatchObject({
      errorCode: 'production_migration_ui_only',
      message: expect.stringContaining('"Prod"'),
      nextAction: expect.stringContaining('/data'),
      details: { label: 'Prod', dataAddress: '/data' },
    })
  })
})
