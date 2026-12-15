// Feature: org-lifecycle-management, Property 22: Agent scratch org gate
// For all combinations of Agent_Access, Dev Hub Environment (saved or not, any
// level), Local_Project levels, scratch org Environment level (absent or any),
// managed flag, and tool category, scratchToolGate allows the call if and only
// if Agent_Access is on, the Dev Hub is saved, and the level rule (read:
// read-only on the Dev Hub; write: non-production on the lowest applicable
// level) and the managed rule (writes naming a scratch org) hold. A refusal
// returns the first failing rule's Error_Code; an allowed call goes direct.
// **Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.7**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LEVEL_ORDER, type AgentAccessLevel } from './levels'
import { type ScratchGateInput, type ScratchLevelFact, scratchToolGate } from './scratch-gate'

const RUNS = { numRuns: 300 }

const levelArb = fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER)
const idx = (level: AgentAccessLevel) => LEVEL_ORDER.indexOf(level)

const inputArb: fc.Arbitrary<ScratchGateInput> = fc.record(
  {
    settings: fc.record({ enabled: fc.boolean() }),
    category: fc.constantFrom<'read' | 'scratch-org-write'>('read', 'scratch-org-write'),
    devHub: fc.option(
      levelArb.map((level): ScratchLevelFact => ({ id: 'env-hub', label: 'Hub', level })),
      { nil: null },
    ),
    projects: fc
      .array(levelArb, { maxLength: 3 })
      .map((levels) => levels.map((level, i): ScratchLevelFact => ({ id: `p${i}`, label: `Project${i}`, level }))),
    scratchOrg: fc.option(
      fc.record({
        org: fc.constantFrom('so@x', 'feature', 'stranger@x'),
        managed: fc.boolean(),
        environment: fc.option(
          levelArb.map((level): ScratchLevelFact => ({ id: 'env-so', label: 'Scratch', level })),
          { nil: null },
        ),
      }),
      { nil: undefined },
    ),
    settingsAddress: fc.option(fc.constant('/custom/agent'), { nil: undefined }),
  },
  { requiredKeys: ['settings', 'category', 'devHub'] },
)

/** The facts whose levels apply to the call, computed independently of the gate. */
function applicable(input: ScratchGateInput): ScratchLevelFact[] {
  if (!input.devHub) return []
  if (input.category === 'read') return [input.devHub]
  const env = input.scratchOrg?.environment
  return [input.devHub, ...(input.projects ?? []), ...(env ? [env] : [])]
}

type Expected = 'allow' | 'agent_access_off' | 'devhub_not_saved' | 'permission_denied' | 'not_managed_scratch_org'

function oracle(input: ScratchGateInput): Expected {
  if (!input.settings.enabled) return 'agent_access_off'
  if (!input.devHub) return 'devhub_not_saved'
  const needs = input.category === 'read' ? idx('read-only') : idx('non-production')
  if (applicable(input).some((f) => idx(f.level) < needs)) return 'permission_denied'
  if (input.category === 'scratch-org-write' && input.scratchOrg && !input.scratchOrg.managed) return 'not_managed_scratch_org'
  return 'allow'
}

describe('Property 22: Agent scratch org gate', () => {
  it('allows exactly when every rule holds, and refuses with the first failing rule', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const decision = scratchToolGate(input)
        const expected = oracle(input)
        if (expected === 'allow') {
          const minRank = Math.min(...applicable(input).map((f) => idx(f.level)))
          // Allowed calls never route to an Approval_Request (R13.5).
          expect(decision).toEqual({ allow: true, effective: LEVEL_ORDER[minRank], route: 'direct' })
          return
        }
        expect(decision.allow).toBe(false)
        if (decision.allow) return
        expect(decision.denial.errorCode).toBe(expected)
        if (decision.denial.code === 'not_enabled') {
          expect(decision.denial.settingsAddress).toBe(input.settingsAddress ?? '/settings/agent')
        }
        if (decision.denial.code === 'access_denied') {
          const facts = applicable(input)
          const minLevel = LEVEL_ORDER[Math.min(...facts.map((f) => idx(f.level)))]
          expect(decision.denial.level).toBe(minLevel)
          expect(decision.denial.needs).toBe(input.category === 'read' ? 'read-only' : 'non-production')
          // The denial names the first applicable target at the lowest level.
          expect(decision.denial.label).toBe(facts.find((f) => f.level === minLevel)?.label)
        }
        if (decision.denial.code === 'not_managed_scratch_org') {
          expect(decision.denial.org).toBe(input.scratchOrg?.org)
        }
      }),
      RUNS,
    )
  })

  it('a target at level off always refuses with permission_denied once Agent_Access is on and the Dev Hub is saved', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        fc.pre(input.settings.enabled && input.devHub !== null)
        fc.pre(applicable(input).some((f) => f.level === 'off'))
        expect(scratchToolGate(input)).toMatchObject({ allow: false, denial: { errorCode: 'permission_denied', level: 'off' } })
      }),
      RUNS,
    )
  })
})
