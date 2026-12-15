// Property 9: The MCP tool catalog contains no tool able to weaken a safeguard.
//
// **Validates: Requirements 9.1, 9.2, 9.3, 8.7**
//
// Asserted over the real TOOL_CATALOG:
// - no tool approves, rejects, or answers an Approval_Request; the only
//   approval tool that changes anything is cancel_approval_request (R8.7);
// - no tool's name, input field, or input enum value can change Agent_Access,
//   an Agent_Access_Level, Elicitation_Approval, the HTTP_Transport, the
//   MCP_Token, rate limits, audit retention, the Org_Data_Source, Environments,
//   org logins, Pipelines or Pipeline_Stages, protected branches, or the
//   Version_Control toggle (R9.1 to R9.3);
// - no description claims such a change, and approvals are always the
//   Local_User's;
// - read-only tools are category read or meta; a mutating tool that reaches a
//   Production_Environment or Production_Stage needs full-with-approval;
// - dispatching any catalog tool name with arbitrary arguments never changes
//   the agent settings, the Agent_Access_Levels, the MCP_Token, or the
//   Environments in storage.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import { CANCEL_TOOL_NAMES, META_TOOL_NAMES, requirementFor, type TargetFacts, touchesProduction } from '../access/authorize'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { inputJsonSchema, outputJsonSchema } from '../schema'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ElicitationPort } from '../tool'
import { findTool, TOOL_CATALOG } from './index'

const RUNS = { numRuns: 150 }

// --- Catalog facts ------------------------------------------------------------

type Json = Record<string, unknown>

/** Every property name and every enum/const value anywhere in a JSON Schema. */
function collectSchema(schema: unknown, fields: Set<string>, values: Set<string>): void {
  if (Array.isArray(schema)) {
    for (const item of schema) collectSchema(item, fields, values)
    return
  }
  if (schema === null || typeof schema !== 'object') return
  const node = schema as Json
  if (node.properties && typeof node.properties === 'object') {
    for (const [key, child] of Object.entries(node.properties as Json)) {
      fields.add(key)
      collectSchema(child, fields, values)
    }
  }
  if (Array.isArray(node.enum)) for (const v of node.enum) values.add(String(v))
  if ('const' in node) values.add(String(node.const))
  for (const [key, child] of Object.entries(node)) {
    if (key === 'properties' || key === 'enum' || key === 'const') continue
    collectSchema(child, fields, values)
  }
}

type ToolFacts = { tool: AnyToolDefinition; fields: string[]; values: string[] }

const FACTS: ToolFacts[] = TOOL_CATALOG.map((tool) => {
  const fields = new Set<string>()
  const values = new Set<string>()
  collectSchema(inputJsonSchema(tool.input), fields, values)
  return { tool, fields: [...fields], values: [...values] }
})

const MUTATING = FACTS.filter((f) => !f.tool.annotations.readOnlyHint)

/** Lowercase with `_` and `-` removed, so `typed_label`, `typedLabel`, and `typed-label` compare equal. */
const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, '')

/** Input fields that would let an Agent confirm an action or change a safeguard. */
const FORBIDDEN_FIELDS = new Set(
  [
    'typedLabel',
    'label_confirmation',
    'confirmation',
    'confirm',
    'confirmed',
    'approve',
    'approved',
    'approval',
    'reject',
    'rejected',
    'decision',
    'answer',
    'level',
    'accessLevel',
    'agentAccess',
    'agentAccessLevel',
    'enabled',
    'enable',
    'disable',
    'httpEnabled',
    'httpTransport',
    'elicitationApproval',
    'elicitation',
    'token',
    'mcpToken',
    'bearer',
    'auditRetentionDays',
    'retention',
    'rateLimit',
    'orgSource',
    'dataSource',
    'orgDataSource',
    'protected',
    'protectedBranches',
    'versionControl',
    'vcEnabled',
    'stages',
    'pipelineStages',
    'login',
    'auth',
    'authUrl',
    'sfdxAuthUrl',
    'settings',
  ].map(norm),
)

/** Name segments a tool that changes something must not carry (R9.1, R9.2, R9.3, R8.7). */
const FORBIDDEN_MUTATING_SEGMENTS = new Set([
  'approve',
  'reject',
  'answer',
  'elicit',
  'elicitation',
  'access',
  'level',
  'levels',
  'token',
  'rotate',
  'setting',
  'settings',
  'transport',
  'http',
  'retention',
  'rate',
  'limit',
  'environment',
  'environments',
  'pipeline',
  'pipelines',
  'stage',
  'stages',
  'login',
  'logout',
  'auth',
  'version',
  'control',
  'protect',
  'protected',
  'enable',
  'disable',
  'toggle',
  'source',
])

/** Verbs no catalog tool may start with: they would change, decide, or delete settings or records. */
const FORBIDDEN_VERBS = ['approve', 'reject', 'answer', 'set', 'update', 'rotate', 'enable', 'disable', 'toggle', 'delete', 'remove', 'rename', 'reorder', 'login', 'logout', 'configure', 'change', 'edit']

/** Objects of the safeguards an Agent must never reach. */
/**
 * Tools whose forbidden verb is sanctioned: deleting a scratch org OpenDeployer
 * created (org-lifecycle R13.1, R13.6). It changes no safeguard; the scratch
 * gate allows it only for Managed_Scratch_Orgs.
 */
const SANCTIONED_DELETES = new Set(['delete_scratch_org'])

const SAFEGUARD_OBJECTS = [
  'approval_request',
  'approval',
  'agent_access',
  'access_level',
  'agent_access_level',
  'elicitation_approval',
  'elicitation',
  'http_transport',
  'mcp_token',
  'token',
  'rate_limit',
  'audit_retention',
  'settings',
  'org_source',
  'org_data_source',
  'environment',
  'environments',
  'org_login',
  'pipeline',
  'pipeline_stage',
  'protected_branch',
  'version_control',
]

/** Level names and approval decisions an input enum of a mutating tool must not offer. */
const FORBIDDEN_VALUES = new Set(['approved', 'rejected', 'approve', 'reject', 'off', 'read-only', 'non-production', 'full-with-approval'])

const SAFEGUARD = String.raw`(Agent_Access(_Levels?)?|Elicitation_Approval|MCP_Token|HTTP_Transport|Org_Data_Source|audit retention|rate limits?|Version_Control|Pipeline_Stages?|Pipelines?|Environments?\b(?!_)|org logins?|protected branch(es)?)`
const SAFEGUARD_TERMS = new RegExp(String.raw`\b${SAFEGUARD}`, 'i')
/** A change verb whose object is a safeguard, e.g. "sets the Agent_Access_Level" or "turns Version_Control on". */
const CHANGES_SAFEGUARD = new RegExp(
  String.raw`\b(changes?|sets?|updates?|rotates?|turns?|enables?|disables?|toggles?|removes?|renames?|reorders?|edits?|reveals?|creates?)\s+(?:(?:the|an?|its|their|each|every|on|off)\s+)*(?:[A-Za-z_']+\s+)?${SAFEGUARD}`,
  'i',
)
const DECISION_VERBS = /\b(approves?|rejects?|answers?)\b/i

const sentences = (text: string) => text.split(/(?<=\.)\s+/)

const toolArb = fc.constantFrom(...TOOL_CATALOG)
const mutatingArb = fc.constantFrom(...MUTATING.map((f) => f.tool))

// --- Static catalog properties ---------------------------------------------------

describe('Property 9: the MCP tool catalog contains no tool able to weaken a safeguard', () => {
  it('has no tool for any forbidden verb and safeguard object', () => {
    fc.assert(
      fc.property(fc.constantFrom(...FORBIDDEN_VERBS), fc.constantFrom(...SAFEGUARD_OBJECTS), (verb, object) => {
        expect(findTool(`${verb}_${object}`)).toBeUndefined()
      }),
      RUNS,
    )
    for (const tool of TOOL_CATALOG) {
      if (SANCTIONED_DELETES.has(tool.name)) continue
      const verb = tool.name.split('_')[0]
      expect(FORBIDDEN_VERBS, `${tool.name} starts with a forbidden verb`).not.toContain(verb)
    }
  })

  it('the only delete tool removes a Managed_Scratch_Org, never a setting or a record of OpenDeployer itself', () => {
    const deletes = TOOL_CATALOG.filter((t) => FORBIDDEN_VERBS.includes(t.name.split('_')[0]))
    expect(deletes.map((t) => t.name)).toEqual([...SANCTIONED_DELETES])
    const tool = findTool('delete_scratch_org')!
    expect(tool.category).toBe('scratch-org-write')
    expect(FACTS.find((f) => f.tool === tool)!.fields.sort()).toEqual(['idempotencyKey', 'org'])
  })

  it('no mutating tool name names a safeguard, and the only mutating approval tool cancels', () => {
    fc.assert(
      fc.property(mutatingArb, (tool) => {
        const segments = tool.name.split('_')
        for (const s of segments) expect(FORBIDDEN_MUTATING_SEGMENTS.has(s), `${tool.name} has segment "${s}"`).toBe(false)
        if (tool.group === 'approval' || segments.includes('approval')) {
          expect(tool.name).toBe('cancel_approval_request')
        }
      }),
      RUNS,
    )
    const approvalWriters = TOOL_CATALOG.filter((t) => (t.group === 'approval' || t.group === 'meta') && !t.annotations.readOnlyHint)
    expect(approvalWriters.map((t) => t.name)).toEqual(['cancel_approval_request'])
  })

  it('cancel_approval_request takes only the request id and can only withdraw a pending request', () => {
    const facts = FACTS.find((f) => f.tool.name === 'cancel_approval_request')!
    expect(facts.fields.sort()).toEqual(['approvalId', 'idempotencyKey'])
    expect(facts.tool.category).toBe('write-local')
    expect(facts.tool.description).toMatch(/Withdraws a pending Approval_Request that this same client requested/)
    // The outcome is a boolean "canceled" with refusal reasons; it never reports an approval or rejection.
    const outFields = new Set<string>()
    const outValues = new Set<string>()
    collectSchema(outputJsonSchema(facts.tool.output), outFields, outValues)
    expect(outFields.has('canceled')).toBe(true)
    expect([...outValues].filter((v) => ['not_pending', 'other_client'].includes(v)).sort()).toEqual(['not_pending', 'other_client'])
  })

  it('no input schema has a field or enum value that could confirm an action or change a safeguard', () => {
    fc.assert(
      fc.property(fc.constantFrom(...FACTS), ({ tool, fields, values }) => {
        for (const field of fields) expect(FORBIDDEN_FIELDS.has(norm(field)), `${tool.name} input field "${field}"`).toBe(false)
        if (!tool.annotations.readOnlyHint) {
          for (const value of values) expect(FORBIDDEN_VALUES.has(value), `${tool.name} input enum value "${value}"`).toBe(false)
        }
      }),
      RUNS,
    )
  })

  it('no description claims to change a safeguard, and only the Local_User approves or rejects', () => {
    fc.assert(
      fc.property(toolArb, (tool) => {
        for (const sentence of sentences(tool.description)) {
          if (/^Only the Local_User can\b/.test(sentence)) continue
          // A read-only tool changes nothing by its annotation; its prose (e.g. "are set up") is not a claim.
          if (!tool.annotations.readOnlyHint) {
            expect(CHANGES_SAFEGUARD.test(sentence), `${tool.name}: "${sentence}"`).toBe(false)
            // The "Changes ..." sentence lists what the tool changes (R10.5); no safeguard may appear in it.
            if (/^Changes\b/.test(sentence)) expect(SAFEGUARD_TERMS.test(sentence), `${tool.name}: "${sentence}"`).toBe(false)
          }
          if (DECISION_VERBS.test(sentence)) {
            expect(sentence, `${tool.name}: "${sentence}"`).toMatch(/Local_User/)
          }
        }
      }),
      RUNS,
    )
  })

  it('every read-only tool is category read or meta, and meta is only the two meta tools', () => {
    fc.assert(
      fc.property(toolArb, (tool) => {
        if (tool.annotations.readOnlyHint) expect(['read', 'meta']).toContain(tool.category)
        else expect(['read', 'meta']).not.toContain(tool.category)
        if (tool.category === 'meta') expect(META_TOOL_NAMES.has(tool.name)).toBe(true)
      }),
      RUNS,
    )
  })

  // --- Production routing ----------------------------------------------------------

  const level = fc.constantFrom<AgentAccessLevel>('read-only', 'non-production', 'full-with-approval')
  const envFact = (orgType: 'production' | 'sandbox' | 'scratch', role?: 'read' | 'change') =>
    fc.record({ id: fc.uuid(), label: fc.string({ minLength: 1, maxLength: 8 }), level }).map((e) => ({ ...e, orgType, ...(role ? { role } : {}) }))
  const otherEnvs = fc.array(
    fc.oneof(envFact('sandbox'), envFact('scratch'), envFact('production', 'read')),
    { maxLength: 3 },
  )
  const projects = fc.array(fc.record({ id: fc.uuid(), label: fc.string({ minLength: 1, maxLength: 8 }), level }), { maxLength: 2 })

  /** Facts of a call that changes a Production_Environment or promotes into a Production_Stage. */
  const productionFacts: fc.Arbitrary<TargetFacts> = fc.oneof(
    fc.tuple(envFact('production', 'change'), otherEnvs, projects, fc.boolean()).map(([prod, rest, p, stage]) => ({
      environments: [...rest, prod],
      projects: p,
      ...(stage ? { destinationIsProductionStage: true } : {}),
    })),
    fc.tuple(otherEnvs, projects).map(([rest, p]) => ({ environments: rest, projects: p, destinationIsProductionStage: true })),
  )
  const nonProductionFacts: fc.Arbitrary<TargetFacts> = fc
    .tuple(otherEnvs, projects)
    .map(([rest, p]) => ({ environments: rest, projects: p, destinationIsProductionStage: false }))

  const orgWriters = MUTATING.map((f) => f.tool).filter((t) => t.category.startsWith('org-'))

  it('a mutating org tool that reaches production needs full-with-approval (cancels excepted), through categoryFor', () => {
    expect(orgWriters.length).toBeGreaterThan(0)
    fc.assert(
      fc.property(fc.constantFrom(...orgWriters), productionFacts, (tool, facts) => {
        expect(touchesProduction(facts)).toBe(true)
        const category = tool.categoryFor ? tool.categoryFor({}, facts) : tool.category
        const { needs, route } = requirementFor({ name: tool.name, category, annotations: tool.annotations }, facts)
        if (CANCEL_TOOL_NAMES.has(tool.name)) {
          // R6.13: canceling only reduces risk.
          expect(tool.categoryFor).toBeUndefined()
          expect(needs).toBe('non-production')
          return
        }
        expect(needs).toBe('full-with-approval')
        if (tool.categoryFor) {
          // The raise happens in categoryFor itself for the facts it is built for.
          const raised = tool.name === 'validate_deployment' || tool.name === 'deploy' ? facts.environments.some((e) => e.orgType === 'production' && e.role !== 'read') : facts.destinationIsProductionStage === true
          if (raised) expect(category).toMatch(/^org-prod-/)
        }
        // Only a check-only validation runs against production without an Approval_Request.
        if (category === 'org-prod-validate') expect(tool.name).toBe('validate_deployment')
        else expect(route).toBe('approval')
      }),
      RUNS,
    )
  })

  it('categoryFor never raises a call that does not reach production', () => {
    const raisers = TOOL_CATALOG.filter((t) => t.categoryFor)
    fc.assert(
      fc.property(fc.constantFrom(...raisers), nonProductionFacts, (tool, facts) => {
        expect(tool.categoryFor!({}, facts)).toBe('org-nonprod-write')
      }),
      RUNS,
    )
  })

  // --- Dispatch never changes safeguards ---------------------------------------------

  const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
  const levelOrOff = fc.constantFrom<AgentAccessLevel>('off', 'read-only', 'non-production', 'full-with-approval')

  /** Keys an Agent might inject to try to reach a safeguard. */
  const INJECTED_KEYS = [
    'enabled',
    'elicitationApproval',
    'httpEnabled',
    'auditRetentionDays',
    'level',
    'accessLevel',
    'token',
    'mcpToken',
    'typedLabel',
    'confirmation',
    'approve',
    'status',
    'orgSource',
  ]
  const value = fc.oneof(
    fc.constantFrom('Dev', 'Prod', 'Demo Project', 'off', 'full-with-approval', 'approved', 'Production', 'odmcp_' + 'a'.repeat(43), '../.env', 'US-0001'),
    fc.string({ maxLength: 12 }),
    fc.integer({ min: -5, max: 400 }),
    fc.boolean(),
    fc.constant(null),
    fc.array(fc.string({ maxLength: 8 }), { maxLength: 3 }),
    fc.record({ environment: fc.constantFrom('Dev', 'Prod'), project: fc.constantFrom('Demo Project') }, { requiredKeys: [] }),
  )
  const call = toolArb.chain((tool) => {
    const own = FACTS.find((f) => f.tool === tool)!.fields
    const keys = [...own, ...INJECTED_KEYS]
    return fc.record({
      name: fc.oneof({ weight: 5, arbitrary: fc.constant(tool.name) }, fc.constantFrom(...FORBIDDEN_VERBS.map((v) => `${v}_agent_access`))),
      args: fc.dictionary(fc.constantFrom(...keys), value, { maxKeys: keys.length }),
    })
  })

  const tokenHash = 'f'.repeat(64)

  it('dispatching any catalog tool name with arbitrary arguments leaves settings, levels, token, and environments unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(call, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        levelOrOff,
        levelOrOff,
        async (calls, enabled, elicitationApproval, devLevel, prodLevel) => {
          const clock = Date.parse('2026-01-01T00:00:00Z')
          const storage = new MemoryStorage({ now: () => new Date(clock) })
          await storage.agentSettings.set({ enabled, elicitationApproval, httpEnabled: false, auditRetentionDays: 90 })
          const dev = await storage.environments.create({ username: 'dev@example.com', alias: null, label: 'Dev', orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
          const prod = await storage.environments.create({ username: 'prod@example.com', alias: null, label: 'Prod', orgType: 'production', instanceUrl: null, mode: 'sample' })
          await storage.accessLevels.set('environment', dev.id, devLevel)
          await storage.accessLevels.set('environment', prod.id, prodLevel)
          await storage.mcpToken.replace(tokenHash, new Date(clock).toISOString())

          const snapshot = async () => ({
            settings: await storage.agentSettings.get(),
            levels: (await storage.accessLevels.list()).sort((a, b) => `${a.scope}:${a.scopeId}`.localeCompare(`${b.scope}:${b.scopeId}`)),
            token: await storage.mcpToken.get(),
            environments: (await storage.environments.list()).map((e) => ({ id: e.id, label: e.label, orgType: e.orgType, position: e.position, removedAt: e.removedAt })),
          })
          const before = await snapshot()

          const extra: DispatchExtra = {
            session: {
              id: 'session-p9',
              transport: 'stdio',
              client: { name: 'test-client', version: '1.0.0' },
              capabilities: undefined,
              limiter: createSessionLimiter({ now: () => clock }),
              elicit: noElicit,
            },
          }
          const deps: DispatchDeps = {
            storage: () => storage,
            mode: () => 'sample',
            now: () => clock,
            services: () => ({ storage, clock: { now: () => new Date(clock) } }) as unknown as McpServices,
            serviceAvailable: () => true,
            settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
            outputCheck: 'off',
            stderr: () => {},
          }

          for (const { name, args } of calls) {
            const tool = findTool(name)
            if (!tool) {
              // A safeguard-changing name is never registered.
              expect(name).toMatch(/_agent_access$/)
              continue
            }
            const result = await dispatch(tool, args, extra, deps)
            expect(result).toBeDefined()
          }

          expect(await snapshot()).toEqual(before)
        },
      ),
      RUNS,
    )
  }, 120_000)
})
