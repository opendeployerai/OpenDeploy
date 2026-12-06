import { describe, expect, it } from 'vitest'
import {
  formatChangeCount,
  getEnvironmentLabel,
  isEnvironmentId,
  parseCreateDeploymentInput,
  parseSelectionInput,
} from './deployment-types'

describe('parseCreateDeploymentInput', () => {
  it('accepts a valid deployment and trims the name', () => {
    expect(parseCreateDeploymentInput({ name: '  Release 1  ', source: 'dev', target: 'qa' })).toEqual({
      ok: true,
      input: { name: 'Release 1', source: 'dev', target: 'qa' },
    })
  })

  it.each([
    ['a non-object body', null],
    ['a missing name', { source: 'dev', target: 'qa' }],
    ['a blank name', { name: '   ', source: 'dev', target: 'qa' }],
    ['a name over 80 characters', { name: 'x'.repeat(81), source: 'dev', target: 'qa' }],
    ['an unknown source', { name: 'Release', source: 'staging', target: 'qa' }],
    ['an unknown target', { name: 'Release', source: 'dev', target: 'staging' }],
    ['the same source and target', { name: 'Release', source: 'qa', target: 'qa' }],
  ])('rejects %s', (_label, body) => {
    expect(parseCreateDeploymentInput(body).ok).toBe(false)
  })
})

describe('parseSelectionInput', () => {
  it('removes duplicate change ids', () => {
    expect(parseSelectionInput({ changeIds: ['a', 'b', 'a'] })).toEqual({
      ok: true,
      input: { changeIds: ['a', 'b'] },
    })
  })

  it('accepts an empty selection', () => {
    expect(parseSelectionInput({ changeIds: [] })).toEqual({ ok: true, input: { changeIds: [] } })
  })

  it.each([
    ['a non-object body', 'a'],
    ['a non-array list', { changeIds: 'a' }],
    ['an empty id', { changeIds: [''] }],
    ['a non-string id', { changeIds: [1] }],
    ['an id over 100 characters', { changeIds: ['x'.repeat(101)] }],
  ])('rejects %s', (_label, body) => {
    expect(parseSelectionInput(body).ok).toBe(false)
  })
})

describe('environment helpers', () => {
  it('recognises only the four environments', () => {
    expect(['dev', 'qa', 'uat', 'prod'].every(isEnvironmentId)).toBe(true)
    expect(isEnvironmentId('staging')).toBe(false)
  })

  it('labels environments for display', () => {
    expect(getEnvironmentLabel('prod')).toBe('Production')
  })

  it('pluralises change counts', () => {
    expect(formatChangeCount(1)).toBe('1 change')
    expect(formatChangeCount(3)).toBe('3 changes')
  })
})
