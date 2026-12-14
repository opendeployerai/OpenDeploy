import { describe, expect, it } from 'vitest'
import { affectedTypes, OBJECT_LEVEL_TYPES, SECTION_TYPES, type AuditEntry } from './audit-map'

const entry = (section: string): AuditEntry => ({
  id: section,
  date: '2026-01-01T00:00:00.000Z',
  user: 'Admin',
  action: 'changed',
  section,
  display: '',
})

describe('SECTION_TYPES', () => {
  it('covers the types required by R13.1', () => {
    const mapped = new Set(Object.values(SECTION_TYPES).flat())
    for (const t of [
      'ApexClass',
      'ApexTrigger',
      'ApexPage',
      'LightningComponentBundle',
      'Flow',
      'CustomField',
      'ValidationRule',
      'Layout',
      'PermissionSet',
      'Profile',
    ]) {
      expect(mapped.has(t), t).toBe(true)
    }
    // Custom objects are covered by the object customization rule.
    expect(affectedTypes([entry('Custom Objects')], new Set(['CustomObject'])).types).toEqual(
      new Set(['CustomObject']),
    )
  })
})

describe('affectedTypes', () => {
  const tracked = new Set(['ApexClass', 'Flow', 'CustomObject', 'CustomField', 'Profile'])

  it('maps known sections and intersects with tracked types', () => {
    const r = affectedTypes([entry('Apex Class'), entry('Page')], tracked)
    expect(r.types).toEqual(new Set(['ApexClass']))
    expect(r.unmappedSections).toEqual([])
  })

  it('adds tracked object-level types for Customize sections', () => {
    const r = affectedTypes([entry('Customize Accounts')], tracked)
    expect(r.types).toEqual(new Set(['CustomObject', 'CustomField']))
    expect([...r.types].every((t) => (OBJECT_LEVEL_TYPES as readonly string[]).includes(t))).toBe(true)
  })

  it('treats unknown sections as affecting every tracked type and reports them once', () => {
    const r = affectedTypes([entry('Mystery'), entry('Mystery'), entry('toString')], tracked)
    expect(r.types).toEqual(tracked)
    expect(r.unmappedSections).toEqual(['Mystery', 'toString'])
  })

  it('returns nothing for no entries', () => {
    expect(affectedTypes([], tracked)).toEqual({ types: new Set(), unmappedSections: [] })
  })
})
