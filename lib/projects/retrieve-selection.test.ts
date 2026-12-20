import { describe, expect, it } from 'vitest'
import {
  changeTypes,
  clearVisible,
  headerState,
  selectVisible,
  toggleChange,
  toPickerChange,
  visibleChanges,
  type PickerChange,
} from './retrieve-selection'

function change(type: string, name: string, deleted = false): PickerChange {
  return { id: `${type}:${name}`, type, name, deleted, lastModifiedDate: null, lastModifiedByName: null }
}

const foo = change('ApexClass', 'FooService')
const bar = change('ApexClass', 'BarController')
const layout = change('Layout', 'Account-Layout')
const gone = change('CustomObject', 'Old__c', true)
const all = [foo, bar, layout, gone]

describe('visibleChanges', () => {
  it('returns everything for an empty or blank query and no type', () => {
    expect(visibleChanges(all, { query: '', type: null })).toEqual(all)
    expect(visibleChanges(all, { query: '   ', type: null })).toEqual(all)
  })

  it('matches type or name ignoring case, with the query trimmed', () => {
    expect(visibleChanges(all, { query: '  foo ', type: null })).toEqual([foo])
    expect(visibleChanges(all, { query: 'LAYOUT', type: null })).toEqual([layout])
    expect(visibleChanges(all, { query: 'apex', type: null })).toEqual([foo, bar])
  })

  it('does not match on the id alone', () => {
    expect(visibleChanges(all, { query: 'ApexClass:Foo', type: null })).toEqual([])
  })

  it('applies the type filter exactly and combines it with the query', () => {
    expect(visibleChanges(all, { query: '', type: 'ApexClass' })).toEqual([foo, bar])
    expect(visibleChanges(all, { query: 'account', type: 'ApexClass' })).toEqual([])
    expect(visibleChanges(all, { query: '', type: 'apexclass' })).toEqual([])
  })
})

describe('changeTypes', () => {
  it('returns distinct sorted types', () => {
    expect(changeTypes(all)).toEqual(['ApexClass', 'CustomObject', 'Layout'])
    expect(changeTypes([])).toEqual([])
  })
})

describe('headerState', () => {
  it('is none, some, or all over the selectable visible Changes', () => {
    expect(headerState(new Set(), all)).toBe('none')
    expect(headerState(new Set([foo.id]), all)).toBe('some')
    expect(headerState(new Set([foo.id, bar.id, layout.id]), all)).toBe('all')
  })

  it('ignores hidden selections and is none with nothing selectable', () => {
    expect(headerState(new Set([layout.id]), [foo, bar])).toBe('none')
    expect(headerState(new Set(), [gone])).toBe('none')
    expect(headerState(new Set(), [])).toBe('none')
  })
})

describe('selectVisible and clearVisible', () => {
  it('selects every non-deleted visible Change and keeps hidden ones', () => {
    const next = selectVisible(new Set([layout.id]), [foo, gone])
    expect([...next].sort()).toEqual([foo.id, layout.id].sort())
  })

  it('clears only the visible Changes', () => {
    const next = clearVisible(new Set([foo.id, bar.id, layout.id]), [foo, bar])
    expect([...next]).toEqual([layout.id])
  })

  it('does not mutate the input selection', () => {
    const selected = new Set([foo.id])
    selectVisible(selected, all)
    clearVisible(selected, all)
    expect([...selected]).toEqual([foo.id])
  })
})

describe('toPickerChange', () => {
  it('maps the listing fields and marks deleted Changes', () => {
    const row = toPickerChange({
      id: 'ApexClass:Foo',
      type: 'ApexClass',
      name: 'Foo',
      kind: 'changed',
      lastModified: '2026-01-01T00:00:00.000Z',
      modifiedBy: 'Ada',
    })
    expect(row).toMatchObject({ deleted: false, lastModifiedDate: '2026-01-01T00:00:00.000Z', lastModifiedByName: 'Ada' })
  })

  it('turns blank last modified fields into null', () => {
    const row = toPickerChange({ id: 'X:Y', type: 'X', name: 'Y', kind: 'deleted', lastModified: '', modifiedBy: ' ' })
    expect(row).toMatchObject({ deleted: true, lastModifiedDate: null, lastModifiedByName: null })
  })
})

describe('toggleChange', () => {
  it('adds and removes a Change', () => {
    const once = toggleChange(new Set(), foo)
    expect([...once]).toEqual([foo.id])
    expect([...toggleChange(once, foo)]).toEqual([])
  })

  it('is a no-op for a deleted Change', () => {
    expect([...toggleChange(new Set([foo.id]), gone)]).toEqual([foo.id])
  })
})
