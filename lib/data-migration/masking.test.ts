import { describe, expect, it } from 'vitest'

import {
  applyMask,
  cryptoRandom,
  maskedEmail,
  scramble,
  suggestMasks,
  truncateToLength,
  validateMaskingRule,
  type MaskFieldFacts,
} from './masking'

/** Cycles through fixed values in [0, 1). */
function seq(...values: number[]): () => number {
  let i = 0
  return () => values[i++ % values.length]
}

const zero = () => 0

describe('applyMask', () => {
  it('fixed replaces non-blank values and keeps blank ones blank (R5.2)', () => {
    expect(applyMask({ kind: 'fixed', value: 'Redacted' }, 'Jane', '003A', null, zero)).toBe('Redacted')
    expect(applyMask({ kind: 'fixed', value: 'Redacted' }, '', '003A', null, zero)).toBe('')
    expect(applyMask({ kind: 'fixed', value: 'Redacted' }, '  ', '003A', null, zero)).toBe('')
  })

  it('scramble keeps case, digits, other characters, and length (R5.3)', () => {
    expect(applyMask({ kind: 'scramble' }, 'Ab-1 z.9', '003A', null, zero)).toBe('Aa-0 a.0')
    const last = () => 0.999999
    expect(scramble('Ab-1', last)).toBe('Zz-9')
  })

  it('scramble uses the injected random source', () => {
    expect(scramble('aaa', seq(0, 0.5, 0.99))).toBe('anz')
  })

  it('scramble replaces non-ASCII letters and keeps UTF-16 length', () => {
    const out = scramble('Éa𝐀ü', zero)
    expect(out).toBe('AaAAa')
    expect(out.length).toBe('Éa𝐀ü'.length)
  })

  it('masked_email uses the lower-cased source id (R5.4)', () => {
    expect(applyMask({ kind: 'masked_email' }, 'jane@acme.com', '003AbC', null, zero)).toBe(
      'masked+003abc@example.invalid',
    )
    expect(applyMask({ kind: 'masked_email' }, '', '003AbC', null, zero)).toBe('')
    expect(maskedEmail('XYZ')).toBe('masked+xyz@example.invalid')
  })

  it('blank always returns the empty string (R5.5)', () => {
    expect(applyMask({ kind: 'blank' }, 'Jane', '003A', 80, zero)).toBe('')
  })

  it('truncates to the target field length (R5.7)', () => {
    expect(applyMask({ kind: 'masked_email' }, 'x', '003A', 10, zero)).toBe('masked+003')
    expect(applyMask({ kind: 'fixed', value: 'Redacted' }, 'x', '003A', 3, zero)).toBe('Red')
    expect(applyMask({ kind: 'scramble' }, 'abcdef', '003A', 4, zero)).toBe('aaaa')
  })

  it('cryptoRandom returns values in [0, 1)', () => {
    for (let i = 0; i < 100; i++) {
      const r = cryptoRandom()
      expect(r).toBeGreaterThanOrEqual(0)
      expect(r).toBeLessThan(1)
    }
  })
})

describe('truncateToLength', () => {
  it('leaves values alone when there is no length', () => {
    expect(truncateToLength('abc', null)).toBe('abc')
  })

  it('does not split a surrogate pair', () => {
    expect(truncateToLength('a𝐀b', 2)).toBe('a')
    expect(truncateToLength('a𝐀b', 3)).toBe('a𝐀')
  })
})

describe('validateMaskingRule', () => {
  const text = (name: string, nillable = true): MaskFieldFacts => ({ name, type: 'string', nillable })

  it('accepts maskable types (R5.1)', () => {
    for (const type of ['string', 'textarea', 'email', 'phone', 'url']) {
      const f = { name: 'F', type, nillable: true }
      expect(validateMaskingRule('Contact', { kind: 'scramble' }, f, f).ok).toBe(true)
    }
  })

  it('rejects other types (R5.1)', () => {
    const f = { name: 'Amount', type: 'currency', nillable: true }
    const result = validateMaskingRule('Opportunity', { kind: 'scramble' }, f, f)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'invalid_masking_rule', rule: 'type', object: 'Opportunity', field: 'Amount' },
    })
  })

  it('rejects blank on a field that is not nillable in the target (R5.6)', () => {
    const result = validateMaskingRule('Contact', { kind: 'blank' }, text('LastName'), text('LastName', false))
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_masking_rule', rule: 'not_nillable' } })
    expect(validateMaskingRule('Contact', { kind: 'scramble' }, text('LastName'), text('LastName', false)).ok).toBe(true)
  })
})

describe('suggestMasks (R5.8)', () => {
  const describes = {
    Contact: [
      { name: 'FirstName', type: 'string', nillable: true },
      { name: 'LastName', type: 'string', nillable: false },
      { name: 'Email', type: 'email', nillable: true },
      { name: 'Phone', type: 'phone', nillable: true },
      { name: 'Title', type: 'string', nillable: true },
    ],
    Account: [
      { name: 'Name', type: 'string', nillable: false },
      { name: 'PersonEmail', type: 'email', nillable: true },
      { name: 'PersonLastName', type: 'string', nillable: true },
    ],
    Opportunity: [{ name: 'Name', type: 'string', nillable: false }],
  }
  const objects = [
    { object: 'Contact', fields: ['FirstName', 'LastName', 'Email', 'Phone', 'Title'], maskingRules: {} },
    { object: 'Account', fields: ['Name', 'PersonEmail', 'PersonLastName'], maskingRules: {} },
    { object: 'Opportunity', fields: ['Name'], maskingRules: {} },
  ]

  it('suggests rules for email, phone, and standard name fields', () => {
    expect(suggestMasks({ sourceIsProduction: true, targetIsProduction: false, objects, describes })).toEqual({
      Contact: {
        FirstName: { kind: 'scramble' },
        LastName: { kind: 'scramble' },
        Email: { kind: 'masked_email' },
        Phone: { kind: 'scramble' },
      },
      Account: { PersonEmail: { kind: 'masked_email' }, PersonLastName: { kind: 'scramble' } },
    })
  })

  it('suggests nothing unless copying from production to non-production', () => {
    expect(suggestMasks({ sourceIsProduction: false, targetIsProduction: false, objects, describes })).toEqual({})
    expect(suggestMasks({ sourceIsProduction: true, targetIsProduction: true, objects, describes })).toEqual({})
  })

  it('skips fields that already have a rule and fields that are not selected', () => {
    const result = suggestMasks({
      sourceIsProduction: true,
      targetIsProduction: false,
      objects: [{ object: 'Contact', fields: ['Email'], maskingRules: { Email: { kind: 'blank' } } }],
      describes,
    })
    expect(result).toEqual({})
  })
})
