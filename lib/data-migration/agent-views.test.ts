// Examples for the value-free agent views and `stripValues` (R14.6).
// Property 22 is in agent-views.property.test.ts.
import { describe, expect, it } from 'vitest'
import { agentComparisonView, agentPlanView, agentRunView, stripValues, WITHHELD_MESSAGE } from './agent-views'
import { CANCELED_STEP_MESSAGE, NOT_RUN_MESSAGE, NOTHING_TO_RETRY_MESSAGE, ROLLBACK_EXPIRED_MESSAGE } from './run-stages'
import type { ComparisonView } from './service-comparisons'
import type { MigrationPlan, MigrationRun, RunStep } from './types'

describe('stripValues', () => {
  const known = ['Name', 'Email', 'Email__c', 'StageName', 'Amount', 'Field__c', 'Account', 'Contact']

  it.each([
    ['FIELD_CUSTOM_VALIDATION_EXCEPTION:Some free text:Field__c', 'FIELD_CUSTOM_VALIDATION_EXCEPTION: Field__c'],
    ['STRING_TOO_LONG:Name: data value too large: Acme Corporation (max length=80)', 'STRING_TOO_LONG: Name'],
    ['INVALID_EMAIL_ADDRESS:Email: invalid email address: jane@acme.test', 'INVALID_EMAIL_ADDRESS: Email'],
    [
      'DUPLICATE_VALUE:duplicate value found: Email__c duplicates value on record with id: 003000000000001AAA',
      'DUPLICATE_VALUE: Email__c',
    ],
    ['INVALID_TYPE_ON_FIELD_IN_RECORD:Amount: value not of required type: abc; REQUIRED_FIELD_MISSING:Required fields are missing: [Name]', 'INVALID_TYPE_ON_FIELD_IN_RECORD: Amount; REQUIRED_FIELD_MISSING: Name'],
    ['UNKNOWN_EXCEPTION:Customer Jane Doe is blocked', 'UNKNOWN_EXCEPTION'],
    ["Account lookup 'Acme Ltd' has no match in the target", 'Account'],
    ['The customer Jane Doe is blocked', WITHHELD_MESSAGE],
  ])('reduces %j to its status code and known names', (input, expected) => {
    expect(stripValues(input, known)).toBe(expected)
  })

  it('keeps no field name that is not in the known names', () => {
    expect(stripValues('FIELD_CUSTOM_VALIDATION_EXCEPTION:Some free text:Secret__c')).toBe('FIELD_CUSTOM_VALIDATION_EXCEPTION')
  })

  it.each([NOT_RUN_MESSAGE, CANCELED_STEP_MESSAGE, NOTHING_TO_RETRY_MESSAGE, ROLLBACK_EXPIRED_MESSAGE, WITHHELD_MESSAGE])('keeps the constant message %j', (message) => {
    expect(stripValues(message)).toBe(message)
  })

  it.each([
    'Canceled after 2 of 5 Load_Jobs.',
    '3 rows would fail on Email.',
    'Contact.LastName is required in the target org, so it cannot be set blank.',
    'The field "Foo__c" is not in the describe of Account.',
    'The source environment "QA sandbox" is not authorized in the Salesforce CLI.',
    'Account (source filter): The filter condition has a quoted string that is not closed.',
  ])('keeps the value-free template message %j', (message) => {
    expect(stripValues(message, [...known, 'LastName', 'Foo__c'])).toBe(message)
  })

  it('strips the nested message of a template', () => {
    expect(stripValues('The export of Account from the source org failed: STRING_TOO_LONG:Name: data value too large: Acme', known)).toBe(
      'The export of Account from the source org failed: STRING_TOO_LONG: Name',
    )
  })

  it('drops a template whose name slot holds free text or an unknown name', () => {
    expect(stripValues('3 rows would fail on Jane Doe.', known)).toBe(WITHHELD_MESSAGE)
    expect(stripValues('3 rows would fail on Acme.', known)).toBe(WITHHELD_MESSAGE)
  })

  it('is idempotent', () => {
    for (const input of ["STRING_TOO_LONG:Name: data value too large: 'x y' (max length=3)", 'free text', 'Name: free text']) {
      const once = stripValues(input, known)
      expect(stripValues(once, known)).toBe(once)
    }
  })
})

const plan: MigrationPlan = {
  id: 'p1',
  mode: 'sample',
  name: 'Seed',
  sourceEnvId: 'e1',
  targetEnvId: 'e2',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  options: { skipMigrated: true },
  objects: [
    {
      object: 'Contact',
      fields: ['LastName', 'Email', 'AccountId'],
      filter: { condition: "LastName = 'Secret'", limit: 10 },
      operation: { kind: 'upsert', externalIdField: 'Ext__c' },
      lookupRules: { OwnerId: { kind: 'match', matchField: 'Username', fallback: 'blank' } },
      maskingRules: { LastName: { kind: 'fixed', value: 'SECRET-MASK' }, Email: { kind: 'masked_email' } },
    },
  ],
}

describe('agentRunView', () => {
  it('keeps counts and statuses, strips messages, and drops Error_File paths', () => {
    const run: MigrationRun = {
      id: 'r1',
      mode: 'sample',
      planId: 'p1',
      kind: 'run',
      parentRunId: null,
      comparisonId: null,
      planSnapshot: plan,
      onlySourceIds: { Contact: ['003SOURCE'] },
      sourceEnvId: 'e1',
      targetEnvId: 'e2',
      sourceOrgId: '00D1',
      targetOrgId: '00D2',
      status: 'partially_succeeded',
      stage: 'finish',
      cancelRequested: false,
      actor: 'agent',
      totals: { exported: 2, skipped: 0, processed: 2, succeeded: 1, failed: 1, unprocessed: 0, unmapped: 0 },
      errorMessage: "Row 'SECRET-ROW' failed",
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
    }
    const step: RunStep = {
      id: 's1',
      runId: 'r1',
      seq: 1,
      object: 'Contact',
      kind: 'load',
      status: 'succeeded',
      jobs: [{ jobId: '750x', op: 'upsert', org: 'dev', chunk: 0, state: 'done' }],
      counts: { processed: 2, succeeded: 1, failed: 1 },
      errorMessage: 'INVALID_EMAIL_ADDRESS:Email: invalid email address: SECRET-EMAIL',
      errorFile: '/data/migrations/r1/errors/Contact.csv',
    }
    const view = agentRunView(run, [step])
    expect(view).toMatchObject({ id: 'r1', planName: 'Seed', status: 'partially_succeeded', totals: { succeeded: 1, failed: 1 } })
    expect(view.steps).toEqual([
      {
        seq: 1,
        object: 'Contact',
        kind: 'load',
        status: 'succeeded',
        counts: { processed: 2, succeeded: 1, failed: 1 },
        jobCount: 1,
        errorMessage: 'INVALID_EMAIL_ADDRESS: Email',
        hasErrorFile: true,
      },
    ])
    const text = JSON.stringify(view)
    for (const secret of ['SECRET', '003SOURCE', 'errors/Contact.csv']) expect(text).not.toContain(secret)
  })
})

describe('agentComparisonView', () => {
  it('keeps counts and drops differences and filters', () => {
    const view: ComparisonView = {
      comparison: {
        id: 'c1',
        mode: 'sample',
        planId: null,
        sourceEnvId: 'e1',
        targetEnvId: 'e2',
        spec: {
          objects: [
            {
              object: 'Account',
              comparedFields: ['Name'],
              sourceFilter: { condition: "Name = 'SECRET-FILTER'", limit: null },
              targetFilter: null,
              matchKey: { kind: 'composite', fields: ['Name'] },
            },
          ],
        },
        status: 'succeeded',
        stage: 'finish',
        jobs: [],
        counts: { Account: { only_in_source: 1, only_in_target: 0, identical: 2, different: 1, duplicate_key: 0 } },
        errorMessage: null,
        actor: 'agent',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:01:00.000Z',
      },
      sourceLabel: 'Prod',
      targetLabel: 'Dev',
      onlyInSourceTotal: 1,
      canCopyMissing: true,
      requiresTypedLabel: false,
      differences: {
        object: 'Account',
        offset: 0,
        limit: 50,
        hasMore: false,
        items: [{ key: 'k', sourceId: '001a', targetId: '001b', fields: [{ field: 'Name', source: 'SECRET-SRC', target: 'SECRET-TGT' }] }],
      },
    }
    const agent = agentComparisonView(view)
    expect(agent.counts).toEqual(view.comparison.counts)
    expect(agent.objects).toEqual([{ object: 'Account', comparedFields: ['Name'], matchKey: { kind: 'composite', fields: ['Name'] } }])
    expect(JSON.stringify(agent)).not.toContain('SECRET')
  })
})

describe('agentPlanView', () => {
  it('keeps names and kinds, not filter conditions or fixed masking values', () => {
    const view = agentPlanView(plan)
    expect(view.objects[0]).toEqual({
      object: 'Contact',
      fields: ['LastName', 'Email', 'AccountId'],
      operation: { kind: 'upsert', externalIdField: 'Ext__c' },
      filtered: true,
      limit: 10,
      lookupRules: { OwnerId: { kind: 'match', matchField: 'Username' } },
      maskingRules: { LastName: 'fixed', Email: 'masked_email' },
    })
    expect(JSON.stringify(view)).not.toContain('Secret')
    expect(JSON.stringify(view)).not.toContain('SECRET')
  })
})
