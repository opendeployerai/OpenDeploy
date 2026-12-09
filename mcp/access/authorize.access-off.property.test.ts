import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ToolDescriptor } from '../tool'
import {
  AGENT_ACCESS_SETTINGS_PATH,
  authorize,
  META_TOOL_NAMES,
  type AuthorizeContext,
  type EnvironmentFact,
  type ProjectFact,
  type TargetFacts,
} from './authorize'
import { LEVEL_ORDER, type AgentAccessLevel, type ToolCategory } from './levels'
// Feature: mcp-server, Property 8
// While Agent_Access is off, every tool except the two meta tools is denied
// `agent_access_off`, with the address of the Agent access settings screen.
// **Validates: Requirements 6.2**

const RUNS = { numRuns: 200 }

const META = ['get_workflow_guide', 'get_agent_access'] as const

// Names from the tool catalog plus synthetic ones.
const CATALOG_NAMES = [
  'list_environments',
  'list_projects',
  'get_deployment',
  'create_deployment',
  'validate_deployment',
  'start_deployment',
  'cancel_deployment',
  'cancel_job',
  'commit_changes',
  'push_branch',
  'create_branch',
  'promote',
  'request_approval',
  'list_stories',
] as const

const CATEGORIES: readonly ToolCategory[] = [
  'meta',
  'read',
  'write-local',
  'write-remote',
  'org-nonprod-write',
  'org-prod-validate',
  'org-prod-write',
]

const levelArb: fc.Arbitrary<AgentAccessLevel> = fc.constantFrom(...LEVEL_ORDER)
const labelArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/)

const envArb: fc.Arbitrary<EnvironmentFact> = fc.record(
  {
    id: fc.uuid(),
    label: labelArb,
    orgType: fc.constantFrom('production', 'sandbox', 'scratch') as fc.Arbitrary<EnvironmentFact['orgType']>,
    level: levelArb,
    role: fc.constantFrom('read', 'change') as fc.Arbitrary<'read' | 'change'>,
  },
  { requiredKeys: ['id', 'label', 'orgType', 'level'] },
)
const projectArb: fc.Arbitrary<ProjectFact> = fc.record({ id: fc.uuid(), label: labelArb, level: levelArb })

const targetsArb: fc.Arbitrary<TargetFacts> = fc.record(
  {
    environments: fc.array(envArb, { maxLength: 4 }),
    projects: fc.array(projectArb, { maxLength: 3 }),
    branch: fc.record({
      name: fc.constantFrom('main', 'develop', 'feature/x', 'env/uat'),
      kind: fc.constantFrom('environment-branch', 'promotion-branch', 'feature-branch', 'other') as fc.Arbitrary<NonNullable<TargetFacts['branch']>['kind']>,
      inPromotion: fc.boolean(),
    }),
    destinationIsProductionStage: fc.boolean(),
  },
  { requiredKeys: ['environments', 'projects'] },
)

const clientArb = fc.option(fc.record({ name: labelArb, version: fc.constantFrom('1.0.0', '0.3.2') }), { nil: null })

const nonMetaNameArb = fc
  .oneof(fc.constantFrom(...CATALOG_NAMES), fc.stringMatching(/^[a-z][a-z_]{0,30}$/))
  .filter((name) => !META_TOOL_NAMES.has(name))

const nonMetaToolArb: fc.Arbitrary<ToolDescriptor> = fc.record({
  name: nonMetaNameArb,
  // Includes `meta`: a tool that claims the meta category without being one
  // of the two meta tools must still be refused.
  category: fc.constantFrom(...CATEGORIES),
  annotations: fc.record({ readOnlyHint: fc.boolean() }),
})

const metaToolArb: fc.Arbitrary<ToolDescriptor> = fc.record({
  name: fc.constantFrom(...META),
  category: fc.constant('meta' as const),
  annotations: fc.record({ readOnlyHint: fc.constant(true) }),
})

describe('Property 8: Agent_Access off refuses every tool except the two meta tools', () => {
  it('the exempt set is exactly get_workflow_guide and get_agent_access', () => {
    expect([...META_TOOL_NAMES].sort()).toEqual([...META].sort())
  })

  it('denies every non-meta tool with not_enabled / agent_access_off and the settings address', () => {
    fc.assert(
      fc.property(
        nonMetaToolArb,
        targetsArb,
        clientArb,
        fc.option(fc.constantFrom('/settings/agent', 'http://127.0.0.1:3000/settings/agent'), { nil: undefined }),
        (tool, targets, client, settingsAddress) => {
          const ctx: AuthorizeContext = { settings: { enabled: false }, targets, client }
          if (settingsAddress !== undefined) ctx.settingsAddress = settingsAddress
          const decision = authorize(tool, ctx)
          expect(decision).toEqual({
            allow: false,
            denial: {
              code: 'not_enabled',
              errorCode: 'agent_access_off',
              settingsAddress: settingsAddress ?? AGENT_ACCESS_SETTINGS_PATH,
            },
          })
        },
      ),
      RUNS,
    )
  })

  it('allows the two meta tools regardless of enabled and target facts', () => {
    fc.assert(
      fc.property(metaToolArb, fc.boolean(), targetsArb, clientArb, (tool, enabled, targets, client) => {
        const decision = authorize(tool, { settings: { enabled }, targets, client })
        expect(decision.allow).toBe(true)
      }),
      RUNS,
    )
  })
})
