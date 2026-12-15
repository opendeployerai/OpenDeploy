import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AGENT_BACKEND_NAMES, openAgentBackend, type AgentBackend } from '../storage/agent-contract-harness'
import type { NewMigrationPlan } from '../storage/types'
import { FILTER_CONDITION_MAX_LENGTH, FILTER_LIMIT_MAX, FILTER_LIMIT_MIN, parsePlan, serializePlan } from './plan'
import type {
  LookupRule,
  MaskingRule,
  MigrationPlan,
  Operation,
  PlanContent,
  PlanObject,
  SoqlFilter,
} from './types'

// --- Generators ----------------------------------------------------------------

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const NAME_CHARS = `${LETTERS}0123456789_`

/** Salesforce API names matching `API_NAME_PATTERN`: mostly short, sometimes the full 255 characters. */
const apiName: fc.Arbitrary<string> = fc.oneof(
  { weight: 8, arbitrary: fc
    .tuple(
      fc.constantFrom(...LETTERS),
      fc.array(fc.constantFrom(...NAME_CHARS), { maxLength: 20 }),
      fc.constantFrom('', '__c', '__r'),
    )
    .map(([first, rest, suffix]) => first + rest.join('') + suffix) },
  { weight: 1, arbitrary: fc.constantFrom('Account', 'Contact', 'ns__Field__c', 'OwnerId', 'constructor', 'toString') },
  { weight: 1, arbitrary: fc
    .tuple(fc.constantFrom(...LETTERS), fc.array(fc.constantFrom(...NAME_CHARS), { minLength: 254, maxLength: 254 }))
    .map(([first, rest]) => first + rest.join('')) },
)

/** Unicode text, including lone surrogates and control characters. */
const anyText = (maxLength: number) => fc.string({ unit: 'binary', maxLength })

const lookupRule: fc.Arbitrary<LookupRule> = fc.oneof(
  fc.record({ kind: fc.constant('match' as const), matchField: apiName, fallback: fc.constantFrom('blank' as const, 'fail' as const) }),
  fc.record({ kind: fc.constant('fixed' as const), targetId: anyText(20) }),
  fc.constant({ kind: 'blank' as const }),
)

const maskingRule: fc.Arbitrary<MaskingRule> = fc.oneof(
  fc.record({ kind: fc.constant('fixed' as const), value: anyText(30) }),
  fc.constant({ kind: 'scramble' as const }),
  fc.constant({ kind: 'masked_email' as const }),
  fc.constant({ kind: 'blank' as const }),
)

const operation: fc.Arbitrary<Operation> = fc.oneof(
  fc.constant({ kind: 'insert' as const }),
  fc.record({ kind: fc.constant('upsert' as const), externalIdField: apiName }),
)

const filter: fc.Arbitrary<SoqlFilter> = fc.record({
  condition: fc.option(
    fc.oneof(
      { weight: 5, arbitrary: anyText(200) },
      { weight: 1, arbitrary: fc.constant('x'.repeat(FILTER_CONDITION_MAX_LENGTH)) },
    ),
    { nil: null },
  ),
  limit: fc.option(
    fc.oneof(
      fc.integer({ min: FILTER_LIMIT_MIN, max: FILTER_LIMIT_MAX }),
      fc.constantFrom(FILTER_LIMIT_MIN, FILTER_LIMIT_MAX),
    ),
    { nil: null },
  ),
})

const rules = <T>(rule: fc.Arbitrary<T>) =>
  fc.dictionary(apiName, rule, { maxKeys: 4 }).map((entries) => ({ ...entries }))

const planObject: fc.Arbitrary<PlanObject> = fc.record({
  object: apiName,
  fields: fc.array(apiName, { maxLength: 6 }),
  filter,
  operation,
  lookupRules: rules(lookupRule),
  maskingRules: rules(maskingRule),
})

const planContent: fc.Arbitrary<PlanContent> = fc.record({
  objects: fc.array(planObject, { maxLength: 4 }),
  options: fc.record({ skipMigrated: fc.boolean() }),
})

const isoTime = fc
  .integer({ min: Date.parse('2000-01-01T00:00:00.000Z'), max: Date.parse('2100-01-01T00:00:00.000Z') })
  .map((ms) => new Date(ms).toISOString())

const nonEmptyText = fc.string({ unit: 'binary', minLength: 1, maxLength: 40 })

/** Plan names whose trimmed form is not empty. Callers add a suffix so names stay unique. */
const planName = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 60 })
  .map((name) => name.trim())
  .filter((name) => name.length > 0)

const migrationPlan: fc.Arbitrary<MigrationPlan> = fc
  .record({
    id: nonEmptyText,
    mode: fc.constantFrom('cli' as const, 'sample' as const),
    name: nonEmptyText,
    sourceEnvId: nonEmptyText,
    targetEnvId: nonEmptyText,
    createdAt: isoTime,
    updatedAt: isoTime,
    content: planContent,
  })
  .map(({ content, ...rest }) => ({ ...rest, ...content }))

// --- Properties ------------------------------------------------------------------

describe('plan serialization round trip', () => {
  // Feature: bulk-data-migration, Property 2: Plan serialization round trip
  // **Validates: Requirements 1.5**
  it('parsePlan(serializePlan(p)) equals p for every valid plan', () => {
    fc.assert(
      fc.property(migrationPlan, (plan) => {
        const json = serializePlan(plan)
        expect(parsePlan(json)).toEqual(plan)
        // A second trip gives the same text, so nothing drifts on repeated saves.
        expect(serializePlan(parsePlan(json))).toBe(json)
      }),
      { numRuns: 200 },
    )
  })

  describe.each(AGENT_BACKEND_NAMES)('%s', (backendName) => {
    let backend: AgentBackend
    let source: string
    let target: string
    let counter = 0

    beforeAll(async () => {
      backend = openAgentBackend(backendName)
      const env = (label: string) =>
        backend.storage.environments.create({
          label,
          username: `${label.toLowerCase()}@example.com`,
          mode: 'cli',
          alias: label.toLowerCase(),
          orgType: 'sandbox',
          instanceUrl: `https://${label.toLowerCase()}.my.salesforce.com`,
        })
      source = (await env('Dev')).id
      target = (await env('QA')).id
    })

    afterAll(() => backend.dispose())

    // Feature: bulk-data-migration, Property 2: Plan serialization round trip
    // **Validates: Requirements 1.5**
    it('the stored plan read back equals the plan that was saved', async () => {
      await fc.assert(
        fc.asyncProperty(
          planName,
          fc.constantFrom('cli' as const, 'sample' as const),
          planContent,
          async (name, mode, content) => {
            counter += 1
            const input: NewMigrationPlan = {
              mode,
              name: `${name} #${counter}`,
              sourceEnvId: source,
              targetEnvId: target,
              objects: content.objects,
              options: content.options,
            }
            const saved = await backend.storage.migrationPlans.create(structuredClone(input))
            expect(saved).toEqual({ ...input, id: saved.id, createdAt: saved.createdAt, updatedAt: saved.updatedAt })

            const read = await backend.storage.migrationPlans.get(saved.id)
            expect(read).toEqual(saved)
            expect(parsePlan(serializePlan(read as MigrationPlan))).toEqual(saved)
          },
        ),
        { numRuns: 100 },
      )
    })
  })
})
