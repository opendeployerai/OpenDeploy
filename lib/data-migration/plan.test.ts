import { describe, expect, it } from 'vitest'

import {
  DEFAULT_RUN_OPTIONS,
  PlanParseError,
  duplicatePlan,
  parsePlan,
  planNameKey,
  serializePlan,
  validatePlan,
  validatePlanName,
  type PlanDescribes,
  type PlanFieldFacts,
} from './plan'
import type { MigrationPlan, PlanObject } from './types'

function field(name: string, extra: Partial<PlanFieldFacts> = {}): PlanFieldFacts {
  return { name, type: 'string', nillable: true, externalId: false, referenceTo: [], ...extra }
}

function contact(extra: Partial<PlanObject> = {}): PlanObject {
  return {
    object: 'Contact',
    fields: ['LastName', 'Email', 'AccountId', 'Ext__c'],
    filter: { condition: null, limit: null },
    operation: { kind: 'insert' },
    lookupRules: {},
    maskingRules: {},
    ...extra,
  }
}

const describes: PlanDescribes = {
  Contact: {
    source: [
      field('LastName', { nillable: false }),
      field('Email', { type: 'email' }),
      field('AccountId', { type: 'reference', referenceTo: ['Account'] }),
      field('Ext__c', { externalId: true }),
    ],
    target: [
      field('LastName', { nillable: false }),
      field('Email', { type: 'email' }),
      field('AccountId', { type: 'reference', referenceTo: ['Account'] }),
      field('Ext__c', { externalId: true }),
    ],
  },
}

function input(extra: Record<string, unknown> = {}) {
  return { name: 'Seed sandbox', sourceEnvId: 'env-prod', targetEnvId: 'env-uat', objects: [contact()], ...extra }
}

function plan(extra: Partial<MigrationPlan> = {}): MigrationPlan {
  return {
    id: 'plan-1',
    mode: 'cli',
    name: 'Seed sandbox',
    sourceEnvId: 'env-prod',
    targetEnvId: 'env-uat',
    objects: [
      contact({
        filter: { condition: "LastName LIKE 'A%'", limit: 500 },
        operation: { kind: 'upsert', externalIdField: 'Ext__c' },
        lookupRules: { AccountId: { kind: 'match', matchField: 'Name', fallback: 'fail' } },
        maskingRules: { Email: { kind: 'masked_email' } },
      }),
    ],
    options: { skipMigrated: false },
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-02T00:00:00.000Z',
    ...extra,
  }
}

describe('validatePlanName', () => {
  it('accepts and trims a valid name', () => {
    expect(validatePlanName('  Seed sandbox ', [])).toEqual({ ok: true, value: 'Seed sandbox' })
    expect(validatePlanName('A'.repeat(80), []).ok).toBe(true)
  })

  it('rejects empty, too long, and duplicate names with the broken rule', () => {
    expect(validatePlanName('   ', [])).toMatchObject({ ok: false, rule: 'empty' })
    expect(validatePlanName('A'.repeat(81), [])).toMatchObject({ ok: false, rule: 'too_long' })
    const duplicate = validatePlanName('seed SANDBOX', [' Seed sandbox  '])
    expect(duplicate).toMatchObject({ ok: false, rule: 'duplicate' })
    if (!duplicate.ok) expect(duplicate.message).toContain('Seed sandbox')
  })

  it('computes the name key from the trimmed, lower-cased name', () => {
    expect(planNameKey('  Seed Sandbox ')).toBe('seed sandbox')
  })
})

describe('validatePlan', () => {
  it('accepts a plan and fills in defaults', () => {
    const result = validatePlan(
      { name: ' Seed ', sourceEnvId: 'a', targetEnvId: 'b', objects: [{ object: 'Account', fields: ['Name'] }] },
      { existingNames: [] },
    )
    expect(result).toEqual({
      ok: true,
      value: {
        name: 'Seed',
        sourceEnvId: 'a',
        targetEnvId: 'b',
        objects: [
          {
            object: 'Account',
            fields: ['Name'],
            filter: { condition: null, limit: null },
            operation: { kind: 'insert' },
            lookupRules: {},
            maskingRules: {},
          },
        ],
        options: { skipMigrated: true },
      },
    })
  })

  it('turns skip migrated records on for new plans', () => {
    expect(DEFAULT_RUN_OPTIONS.skipMigrated).toBe(true)
    const result = validatePlan(input({ options: undefined }), { existingNames: [] })
    expect(result.ok && result.value.options).toEqual({ skipMigrated: true })
  })

  it('requires a name and both environments', () => {
    expect(validatePlan({ sourceEnvId: 'a', targetEnvId: 'b' }, { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan_name', rule: 'empty' },
    })
    expect(validatePlan(input({ sourceEnvId: '' }), { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan', rule: 'source_required' },
    })
    expect(validatePlan(input({ targetEnvId: undefined }), { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan', rule: 'target_required' },
    })
  })

  it('rejects a duplicate name', () => {
    expect(validatePlan(input(), { existingNames: ['SEED SANDBOX'] })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan_name', rule: 'duplicate' },
    })
  })

  it('rejects the same source and target environment', () => {
    expect(validatePlan(input({ targetEnvId: 'env-prod' }), { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'same_environment' },
    })
  })

  it('normalizes a blank filter condition and rejects an out-of-range limit', () => {
    const blank = validatePlan(input({ objects: [contact({ filter: { condition: '  ', limit: 10 } })] }), {
      existingNames: [],
    })
    expect(blank.ok && blank.value.objects[0].filter).toEqual({ condition: null, limit: 10 })
    const tooMany = validatePlan(input({ objects: [contact({ filter: { condition: null, limit: 10_000_001 } })] }), {
      existingNames: [],
    })
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'invalid_filter', object: 'Contact' } })
  })

  it('rejects duplicate objects, duplicate fields, and the Id field', () => {
    expect(validatePlan(input({ objects: [contact(), contact()] }), { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan', rule: 'duplicate_object', object: 'Contact' },
    })
    expect(
      validatePlan(input({ objects: [contact({ fields: ['Email', 'Email'] })] }), { existingNames: [] }),
    ).toMatchObject({ ok: false, error: { rule: 'duplicate_field', field: 'Email' } })
    expect(validatePlan(input({ objects: [contact({ fields: ['Id'] })] }), { existingNames: [] })).toMatchObject({
      ok: false,
      error: { code: 'unknown_field', rule: 'id_field' },
    })
  })

  it('rejects names that are not API names', () => {
    expect(
      validatePlan(input({ objects: [contact({ object: 'Contact; DROP' })] }), { existingNames: [] }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_object' } })
    expect(
      validatePlan(input({ objects: [contact({ fields: ['Email, Phone'] })] }), { existingNames: [] }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_field' } })
  })

  it('checks upsert fields against the describes', () => {
    const ok = validatePlan(
      input({ objects: [contact({ operation: { kind: 'upsert', externalIdField: 'Ext__c' } })] }),
      { existingNames: [], describes },
    )
    expect(ok.ok).toBe(true)
    expect(
      validatePlan(input({ objects: [contact({ operation: { kind: 'upsert', externalIdField: 'Email' } })] }), {
        existingNames: [],
        describes,
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_operation', rule: 'not_external_id', field: 'Email' } })
    const sourceMissing: PlanDescribes = {
      Contact: { source: describes.Contact.source.filter((f) => f.name !== 'Ext__c'), target: describes.Contact.target },
    }
    expect(
      validatePlan(
        input({
          objects: [contact({ fields: ['LastName'], operation: { kind: 'upsert', externalIdField: 'Ext__c' } })],
        }),
        { existingNames: [], describes: sourceMissing },
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_operation', rule: 'missing_in_source' } })
    expect(
      validatePlan(input({ objects: [contact({ operation: { kind: 'upsert', externalIdField: '' } as never })] }), {
        existingNames: [],
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_operation' } })
  })

  it('checks objects and fields against the describes', () => {
    expect(
      validatePlan(input({ objects: [contact({ object: 'Lead' })] }), { existingNames: [], describes }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_object', object: 'Lead' } })
    expect(
      validatePlan(input({ objects: [contact({ fields: ['Phone'] })] }), { existingNames: [], describes }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_field', field: 'Phone' } })
  })

  it('validates lookup rules', () => {
    const fixed = (targetId: string) =>
      validatePlan(input({ objects: [contact({ lookupRules: { AccountId: { kind: 'fixed', targetId } } })] }), {
        existingNames: [],
        describes,
      })
    expect(fixed('001000000000001').ok).toBe(true)
    expect(fixed('001000000000001AAA').ok).toBe(true)
    expect(fixed('001-bad')).toMatchObject({ ok: false, error: { code: 'invalid_lookup_rule', rule: 'id_format' } })
    expect(
      validatePlan(input({ objects: [contact({ lookupRules: { Email: { kind: 'blank' } } })] }), {
        existingNames: [],
        describes,
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_lookup_rule', rule: 'not_lookup' } })
    expect(
      validatePlan(input({ objects: [contact({ lookupRules: { OwnerId: { kind: 'blank' } } })] }), {
        existingNames: [],
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_lookup_rule', rule: 'not_selected', field: 'OwnerId' } })
  })

  it('validates masking rules', () => {
    const mask = (maskingRules: PlanObject['maskingRules']) =>
      validatePlan(input({ objects: [contact({ maskingRules })] }), { existingNames: [], describes })
    expect(mask({ Email: { kind: 'blank' } }).ok).toBe(true)
    expect(mask({ LastName: { kind: 'scramble' } }).ok).toBe(true)
    expect(mask({ LastName: { kind: 'blank' } })).toMatchObject({
      ok: false,
      error: { code: 'invalid_masking_rule', rule: 'not_nillable', field: 'LastName' },
    })
    expect(mask({ AccountId: { kind: 'scramble' } })).toMatchObject({
      ok: false,
      error: { code: 'invalid_masking_rule', rule: 'type' },
    })
    expect(mask({ Phone: { kind: 'scramble' } })).toMatchObject({
      ok: false,
      error: { code: 'invalid_masking_rule', rule: 'not_selected' },
    })
    expect(mask({ Email: { kind: 'hash' } as never })).toMatchObject({
      ok: false,
      error: { code: 'invalid_masking_rule', field: 'Email' },
    })
  })
})

describe('serializePlan and parsePlan', () => {
  it('round-trips a plan', () => {
    const p = plan()
    expect(parsePlan(serializePlan(p))).toEqual(p)
  })

  it('fills in default options for stored plans without them', () => {
    const rest: Partial<ReturnType<typeof plan>> = plan()
    delete rest.options
    expect(parsePlan(JSON.stringify(rest)).options).toEqual({ skipMigrated: true })
  })

  it('throws PlanParseError for invalid JSON or shape', () => {
    expect(() => parsePlan('{')).toThrow(PlanParseError)
    expect(() => parsePlan(JSON.stringify({ ...plan(), mode: 'other' }))).toThrow(PlanParseError)
  })
})

describe('duplicatePlan', () => {
  it('copies the contents under a new id and name', () => {
    const source = plan()
    const result = duplicatePlan(source, ' Copy of seed ', [source.name], { id: 'plan-2', now: '2025-02-01T00:00:00.000Z' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toEqual({
      ...source,
      id: 'plan-2',
      name: 'Copy of seed',
      createdAt: '2025-02-01T00:00:00.000Z',
      updatedAt: '2025-02-01T00:00:00.000Z',
    })
    result.value.objects[0].fields.push('Phone')
    expect(source.objects[0].fields).not.toContain('Phone')
  })

  it('rejects a name already in use', () => {
    const source = plan()
    expect(duplicatePlan(source, 'seed sandbox', [source.name], { id: 'x', now: 'now' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_plan_name', rule: 'duplicate' },
    })
  })
})
