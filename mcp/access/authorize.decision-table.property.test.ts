import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgType } from '@/lib/storage/types'
import type { ToolDescriptor } from '../tool'
import { authorize, type EnvironmentFact, type ProjectFact, type TargetFacts } from './authorize'
import type { AgentAccessLevel, ToolCategory } from './levels'
// Feature: mcp-server, Property 5
// A tool category is allowed at an effective level exactly as the decision
// table states.
// **Validates: Requirements 6.8, 6.9, 6.10, 6.13**
//
// The oracle below is a literal copy of the design's decision table, with the
// fail-closed cells the implementation documents. It does not call
// `requirementFor`, `touchesProduction`, `lowest`, or `rank`.

const RUNS = { numRuns: 300 }

type Cell = 'allow-direct' | 'allow-approval' | 'not_found' | 'access_denied'
type Column = Record<AgentAccessLevel, Cell>

/** Rows of the design's decision table, columns by effective level. */
const TABLE = {
  meta: { off: 'allow-direct', 'read-only': 'allow-direct', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  read: { off: 'not_found', 'read-only': 'allow-direct', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  // Fail-closed: a `read` tool without readOnlyHint is treated like a local write.
  'read-not-readonly': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  'write-local': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  'write-remote': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  'org-nonprod-write': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  'cancel-on-production': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'allow-direct', 'full-with-approval': 'allow-direct' },
  'org-prod-validate': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'access_denied', 'full-with-approval': 'allow-direct' },
  'org-prod-write': { off: 'not_found', 'read-only': 'access_denied', 'non-production': 'access_denied', 'full-with-approval': 'allow-approval' },
} as const satisfies Record<string, Column>

type Row = keyof typeof TABLE

const LEVELS: AgentAccessLevel[] = ['off', 'read-only', 'non-production', 'full-with-approval']
const CATEGORIES: ToolCategory[] = ['meta', 'read', 'write-local', 'write-remote', 'org-nonprod-write', 'org-prod-validate', 'org-prod-write']
const TOOL_NAMES = [
  'get_workflow_guide',
  'get_agent_access',
  'cancel_job',
  'cancel_deployment',
  'deploy_changes',
  'validate_deployment',
  'list_environments',
  'commit_files',
  'other_tool',
]
const ORG_TYPES: OrgType[] = ['production', 'sandbox', 'scratch']

/** Effective level by the table's ordering, computed independently. */
function oracleEffective(targets: TargetFacts): AgentAccessLevel {
  const levels = [...targets.environments.map((e) => e.level), ...targets.projects.map((p) => p.level)]
  for (const level of LEVELS) if (levels.includes(level)) return level
  return 'full-with-approval'
}

/** Picks the table row for a tool and its targets. */
function oracleRow(tool: ToolDescriptor, targets: TargetFacts): Row {
  const isMetaName = tool.name === 'get_workflow_guide' || tool.name === 'get_agent_access'
  const isCancel = tool.name === 'cancel_job' || tool.name === 'cancel_deployment'
  const production =
    targets.destinationIsProductionStage === true ||
    targets.environments.some((e) => e.orgType === 'production' && e.role !== 'read')
  switch (tool.category) {
    case 'meta':
      if (isMetaName) return 'meta'
      return tool.annotations.readOnlyHint ? 'read' : 'read-not-readonly'
    case 'read':
      return tool.annotations.readOnlyHint ? 'read' : 'read-not-readonly'
    case 'write-local':
      return 'write-local'
    case 'write-remote':
      return 'write-remote'
    case 'org-nonprod-write':
      if (!production) return 'org-nonprod-write'
      return isCancel ? 'cancel-on-production' : 'org-prod-write'
    case 'org-prod-validate':
      return 'org-prod-validate'
    case 'org-prod-write':
      return 'org-prod-write'
    case 'scratch-org-write':
      // Not in this table: scratchToolGate decides these calls (scratch-gate.test.ts).
      throw new Error('scratch-org-write is outside the decision table')
    case 'data-nonprod-write':
      // Not in this table: migrationToolGate decides these calls (migration-gate.test.ts).
      throw new Error('data-nonprod-write is outside the decision table')
  }
}

const levelArb = fc.constantFrom(...LEVELS)

const envArb: fc.Arbitrary<EnvironmentFact> = fc
  .record({
    orgType: fc.constantFrom(...ORG_TYPES),
    level: levelArb,
    role: fc.constantFrom<'read' | 'change' | undefined>('read', 'change', undefined),
  })
  .map(({ orgType, level, role }) => (role === undefined ? { id: '', label: '', orgType, level } : { id: '', label: '', orgType, level, role }))

const projectArb: fc.Arbitrary<ProjectFact> = levelArb.map((level) => ({ id: '', label: '', level }))

const targetsArb: fc.Arbitrary<TargetFacts> = fc
  .record({
    environments: fc.array(envArb, { maxLength: 3 }),
    projects: fc.array(projectArb, { maxLength: 2 }),
    destinationIsProductionStage: fc.option(fc.boolean(), { nil: undefined }),
  })
  .map(({ environments, projects, destinationIsProductionStage }) => {
    const facts: TargetFacts = {
      environments: environments.map((e, i) => ({ ...e, id: `env-${i}`, label: `Env ${i}` })),
      projects: projects.map((p, i) => ({ ...p, id: `proj-${i}`, label: `Project ${i}` })),
    }
    if (destinationIsProductionStage !== undefined) facts.destinationIsProductionStage = destinationIsProductionStage
    return facts
  })

const toolArb: fc.Arbitrary<ToolDescriptor> = fc.record({
  name: fc.constantFrom(...TOOL_NAMES),
  category: fc.constantFrom(...CATEGORIES),
  annotations: fc.record({ readOnlyHint: fc.boolean() }),
})

function check(tool: ToolDescriptor, targets: TargetFacts): void {
  const effective = oracleEffective(targets)
  const row = oracleRow(tool, targets)
  const cell: Cell = TABLE[row][effective]
  const decision = authorize(tool, { settings: { enabled: true }, targets, client: null })

  if (cell === 'allow-direct' || cell === 'allow-approval') {
    expect(decision).toEqual({ allow: true, effective, route: cell === 'allow-direct' ? 'direct' : 'approval' })
  } else {
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.denial.code).toBe(cell)
  }

  // An allowed production write is always routed through an Approval_Request.
  if (decision.allow && row === 'org-prod-write') expect(decision.route).toBe('approval')
}

describe('Property 5: authorize follows the decision table', () => {
  it('allows exactly the cells the table allows, with the stated route', () => {
    fc.assert(fc.property(toolArb, targetsArb, check), RUNS)
  })

  it('covers every (category, org type, level) cell with a single target', () => {
    fc.assert(
      fc.property(
        toolArb,
        fc.constantFrom(...ORG_TYPES),
        levelArb,
        fc.boolean(),
        (tool, orgType, level, withProject) => {
          const targets: TargetFacts = {
            environments: [{ id: 'env-0', label: 'Env 0', orgType, level }],
            projects: withProject ? [{ id: 'proj-0', label: 'Project 0', level: 'full-with-approval' }] : [],
          }
          check(tool, targets)
        },
      ),
      RUNS,
    )
  })

  it('never routes an org-prod-write directly and never routes a production cancel to approval', () => {
    fc.assert(
      fc.property(fc.constantFrom('cancel_job', 'cancel_deployment', 'deploy_changes'), levelArb, (name, level) => {
        const targets: TargetFacts = { environments: [{ id: 'p', label: 'Prod', orgType: 'production', level }], projects: [] }
        const prodWrite = authorize(
          { name, category: 'org-prod-write', annotations: { readOnlyHint: false } },
          { settings: { enabled: true }, targets, client: null },
        )
        if (prodWrite.allow) expect(prodWrite.route).toBe('approval')
        const nonprod = authorize(
          { name, category: 'org-nonprod-write', annotations: { readOnlyHint: false } },
          { settings: { enabled: true }, targets, client: null },
        )
        if (nonprod.allow) expect(nonprod.route).toBe(name === 'deploy_changes' ? 'approval' : 'direct')
      }),
      RUNS,
    )
  })
})
