import { describe, expect, it } from 'vitest'
import { SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'
import { isTracked, trackedTypes, validateSelection } from './selection'

const none = { all: false, types: [], components: [] }

describe('validateSelection', () => {
  it('accepts supported types and valid ids, removing duplicates', () => {
    const result = validateSelection({
      all: false,
      types: ['Flow', 'Flow'],
      components: ['ApexClass:Foo', 'ApexClass:Foo'],
    })
    expect(result).toEqual({ ok: true, value: { all: false, types: ['Flow'], components: ['ApexClass:Foo'] } })
  })

  it('rejects an unsupported type', () => {
    const result = validateSelection({ ...none, types: ['Report'] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.invalid).toEqual(['Report'])
  })

  it('rejects an invalid or unsupported component id', () => {
    const result = validateSelection({ ...none, components: ['ApexClass', 'ApexClass:-x', 'Report:Foo'] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.invalid).toEqual(['ApexClass', 'ApexClass:-x', 'Report:Foo'])
  })
})

describe('isTracked', () => {
  it('tracks nothing for an empty selection', () => {
    expect(isTracked(none, 'ApexClass:Foo')).toBe(false)
  })

  it('tracks by all, type, or component', () => {
    expect(isTracked({ ...none, all: true }, 'Flow:X')).toBe(true)
    expect(isTracked({ ...none, all: true }, 'Report:X')).toBe(false)
    expect(isTracked({ ...none, types: ['Flow'] }, 'Flow:X')).toBe(true)
    expect(isTracked({ ...none, components: ['ApexClass:Foo'] }, 'ApexClass:Foo')).toBe(true)
    expect(isTracked({ ...none, components: ['ApexClass:Foo'] }, 'ApexClass:Bar')).toBe(false)
  })

  it('never tracks an invalid id', () => {
    expect(isTracked({ ...none, all: true }, 'not-an-id')).toBe(false)
  })
})

describe('trackedTypes', () => {
  it('returns every supported type for all', () => {
    expect(trackedTypes({ ...none, all: true })).toEqual(new Set(SUPPORTED_METADATA_TYPES))
  })

  it('combines selected types with component types', () => {
    expect(trackedTypes({ all: false, types: ['Flow'], components: ['ApexClass:Foo'] })).toEqual(
      new Set(['Flow', 'ApexClass']),
    )
  })
})
