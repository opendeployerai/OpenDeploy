import { describe, expect, it } from 'vitest'

import { defaultMatchKey, valuesEqual } from './compare'

describe('defaultMatchKey', () => {
  it('uses the External_Id_Field for upsert, even when the ID_Map has entries', () => {
    const upsert = { operation: { kind: 'upsert' as const, externalIdField: 'Ext_Id__c' } }
    expect(defaultMatchKey(upsert, 0)).toEqual({ kind: 'external_id', field: 'Ext_Id__c' })
    expect(defaultMatchKey(upsert, 5)).toEqual({ kind: 'external_id', field: 'Ext_Id__c' })
  })

  it('uses the ID_Map for insert when it has entries', () => {
    expect(defaultMatchKey({ operation: { kind: 'insert' } }, 1)).toEqual({ kind: 'id_map' })
  })

  it('has no default for insert without ID_Map entries', () => {
    expect(defaultMatchKey({ operation: { kind: 'insert' } }, 0)).toBeNull()
  })
})

describe('valuesEqual', () => {
  it('treats blank, whitespace, null, and undefined as equal', () => {
    expect(valuesEqual('string', '', null)).toBe(true)
    expect(valuesEqual('double', '  ', undefined)).toBe(true)
    expect(valuesEqual('datetime', null, '')).toBe(true)
    expect(valuesEqual('string', '', 'x')).toBe(false)
  })

  it('trims text but keeps case and inner whitespace', () => {
    expect(valuesEqual('string', '  Acme ', 'Acme')).toBe(true)
    expect(valuesEqual('textarea', 'a b', 'a  b')).toBe(false)
    expect(valuesEqual('string', 'Acme', 'acme')).toBe(false)
  })

  it('compares numbers by decimal value', () => {
    expect(valuesEqual('double', '1', '1.0')).toBe(true)
    expect(valuesEqual('currency', '1.50', ' 1.5 ')).toBe(true)
    expect(valuesEqual('percent', '1e2', '100')).toBe(true)
    expect(valuesEqual('int', '-0', '0')).toBe(true)
    expect(valuesEqual('double', '1.5', '1.6')).toBe(false)
  })

  it('keeps precision beyond 15 significant digits', () => {
    expect(valuesEqual('double', '12345678901234567890', '12345678901234567891')).toBe(false)
    expect(valuesEqual('double', '12345678901234567890', '12345678901234567890.000')).toBe(true)
  })

  it('compares date-times as UTC instants', () => {
    expect(valuesEqual('datetime', '2024-03-01T10:00:00.000Z', '2024-03-01T12:00:00+0200')).toBe(true)
    expect(valuesEqual('datetime', '2024-03-01T10:00:00Z', '2024-03-01T10:00:00.000+00:00')).toBe(true)
    expect(valuesEqual('datetime', '2024-03-01T10:00:00Z', '2024-03-01T10:00:01Z')).toBe(false)
  })

  it('compares values that do not parse as their type as trimmed strings', () => {
    expect(valuesEqual('double', ' abc ', 'abc')).toBe(true)
    expect(valuesEqual('double', 'abc', 'abd')).toBe(false)
    expect(valuesEqual('datetime', 'soon', 'soon')).toBe(true)
  })

  it('does not apply numeric or date-time rules to other types', () => {
    expect(valuesEqual('string', '1', '1.0')).toBe(false)
    expect(valuesEqual(null, '2024-03-01T10:00:00Z', '2024-03-01T10:00:00.000Z')).toBe(false)
  })
})
