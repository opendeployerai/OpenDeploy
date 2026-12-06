import { describe, expect, it } from 'vitest'
import { applyChangeFilters, DEFAULT_CHANGE_FILTERS, getUniqueValues } from './change-filters'
import { getSourceChanges, resolveSourceChanges } from './source-org'

const devChanges = getSourceChanges('dev')
const names = (changes: { name: string }[]) => changes.map((change) => change.name)

describe('applyChangeFilters', () => {
  it('sorts by name by default, and Z–A reverses it', () => {
    const ascending = names(applyChangeFilters(devChanges, DEFAULT_CHANGE_FILTERS))
    const descending = names(applyChangeFilters(devChanges, { ...DEFAULT_CHANGE_FILTERS, sort: 'name-desc' }))

    expect(ascending).toEqual([...names(devChanges)].sort((a, b) => a.localeCompare(b)))
    expect(ascending.at(-1)).toBe('stageTracker')
    expect(descending).toEqual([...ascending].reverse())
  })

  it('combines type, modifier and case-insensitive name filters', () => {
    const result = applyChangeFilters(devChanges, {
      ...DEFAULT_CHANGE_FILTERS,
      type: 'ApexClass',
      modifiedBy: 'Priya S.',
      query: '  HANDLER ',
    })

    expect(names(result)).toEqual(['OpportunityStageHandler'])
  })

  it('sorts by most recently modified', () => {
    const result = applyChangeFilters(devChanges, { ...DEFAULT_CHANGE_FILTERS, sort: 'modified' })

    expect(result[0].name).toBe('stageTracker')
  })
})

describe('getUniqueValues', () => {
  it('returns sorted distinct values', () => {
    expect(getUniqueValues(devChanges, (change) => change.modifiedBy)).toEqual(['Marcus L.', 'Priya S.'])
  })
})

describe('resolveSourceChanges', () => {
  it('returns changes in the requested order', () => {
    expect(resolveSourceChanges('dev', ['dev-stage-tracker', 'dev-opp-stage-flow'])?.map((c) => c.id)).toEqual([
      'dev-stage-tracker',
      'dev-opp-stage-flow',
    ])
  })

  it('returns null when any id is not in the source', () => {
    expect(resolveSourceChanges('dev', ['dev-stage-tracker', 'qa-account-validator'])).toBeNull()
  })
})
