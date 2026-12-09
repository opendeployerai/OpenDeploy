import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgType } from '@/lib/storage/types'
import type { ToolDescriptor } from '../tool'
import { type AuthorizeContext, authorize, type EnvironmentFact, type ProjectFact, type TargetFacts } from './authorize'
import { type AgentAccessLevel, LEVEL_ORDER, rank, type ToolCategory } from './levels'

// Feature: mcp-server, Property 6: An access denial always names the denying target and its level
// For any call denied with `access_denied`, the denial's `label` and `level`
// equal the label and Agent_Access_Level of a target among the call's named
// Environments and Local_Projects whose level is the effective (lowest) level.
// **Validates: Requirements 6.11**
//
// The sentence that only the Local_User can change the level is rendered from
// this denial by `toToolError` (task 7.2); here the property checks the
// structured denial `authorize` returns, which is all that sentence draws on.

const RUNS = { numRuns: 300 }

const CATEGORIES: readonly ToolCategory[] = [
  'meta',
  'read',
  'write-local',
  'write-remote',
  'org-nonprod-write',
  'org-prod-validate',
  'org-prod-write',
]
const TOOL_NAMES = [
  'list_deployments',
  'create_deployment',
  'push_branch',
  'validate_deployment',
  'deploy',
  'cancel_job',
  'cancel_deployment',
  'promote',
  'get_workflow_guide',
]
const ORG_TYPES: readonly OrgType[] = ['production', 'sandbox', 'scratch']

// `off` is rare so most cases reach the decision table instead of not_found.
const levelArb: fc.Arbitrary<AgentAccessLevel> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<AgentAccessLevel>('off') },
  { weight: 9, arbitrary: fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER.filter((l) => l !== 'off')) },
)
// A small label pool, so Environments and projects sometimes share a label.
const labelArb = fc.constantFrom('Dev', 'QA', 'UAT', 'Prod', 'App', 'Core')

const toolArb: fc.Arbitrary<ToolDescriptor> = fc.record({
  name: fc.constantFrom(...TOOL_NAMES),
  category: fc.constantFrom(...CATEGORIES),
  annotations: fc.record({ readOnlyHint: fc.boolean() }),
})

const envsArb: fc.Arbitrary<EnvironmentFact[]> = fc
  .array(
    fc.record({
      label: labelArb,
      orgType: fc.constantFrom(...ORG_TYPES),
      level: levelArb,
      read: fc.boolean(),
    }),
    { maxLength: 5 },
  )
  .map((rows) =>
    rows.map(({ label, orgType, level, read }, i) => ({
      id: `env-${i}`,
      label,
      orgType,
      level,
      ...(read ? { role: 'read' as const } : {}),
    })),
  )

const projectsArb: fc.Arbitrary<ProjectFact[]> = fc
  .array(fc.record({ label: labelArb, level: levelArb }), { maxLength: 4 })
  .map((rows) => rows.map(({ label, level }, i) => ({ id: `proj-${i}`, label, level })))

const targetsArb: fc.Arbitrary<TargetFacts> = fc
  .record({
    environments: envsArb,
    projects: projectsArb,
    destinationIsProductionStage: fc.boolean(),
  })
  .map(({ environments, projects, destinationIsProductionStage }) => ({
    environments,
    projects,
    ...(destinationIsProductionStage ? { destinationIsProductionStage } : {}),
  }))

function ctx(targets: TargetFacts): AuthorizeContext {
  return { settings: { enabled: true }, targets, client: null }
}

describe('Property 6: an access denial names the denying target and its level', () => {
  it('names a target in the call whose level is the lowest, with that level, below what the tool needs', () => {
    let denials = 0
    fc.assert(
      fc.property(toolArb, targetsArb, (tool, targets) => {
        const decision = authorize(tool, ctx(targets))
        if (decision.allow || decision.denial.code !== 'access_denied') return
        denials++
        const { denial } = decision
        const all = [
          ...targets.environments.map((e) => ({ scope: 'environment' as const, label: e.label, level: e.level })),
          ...targets.projects.map((p) => ({ scope: 'project' as const, label: p.label, level: p.level })),
        ]
        // A denial needs at least one named target to deny it.
        expect(all.length).toBeGreaterThan(0)
        const minRank = Math.min(...all.map((t) => rank(t.level)))

        expect(denial.errorCode).toBe('permission_denied')
        expect(denial.label).not.toBe('')
        // The named level is the effective (lowest) level of the call.
        expect(rank(denial.level)).toBe(minRank)
        // The named target is in the call, in the named scope, at that level.
        expect(all).toContainEqual({ scope: denial.scope, label: denial.label, level: denial.level })
        // The named level is the cause: it is below what the tool needs.
        expect(rank(denial.level)).toBeLessThan(rank(denial.needs))
      }),
      RUNS,
    )
    // Guard against a generator that never reaches the property.
    expect(denials).toBeGreaterThan(20)
  })
})
