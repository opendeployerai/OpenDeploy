import { describe, expect, it } from 'vitest'
import type { OrgChange } from '../salesforce/gateway'
import { filterRecent } from './filter'

const change = (type: string, name: string, lastModified: string): OrgChange => ({
  id: `${type}:${name}`,
  type,
  name,
  modifiedBy: 'Ada Lovelace',
  lastModified,
  kind: 'changed',
  namespace: null,
  displayName: name,
  installed: false,
})

describe('filterRecent', () => {
  const now = new Date('2026-05-04T12:00:00.000Z')

  it('keeps supported changes inside [now - window, now], including both ends, in input order', () => {
    const items = [
      change('ApexClass', 'Edge', '2026-04-27T12:00:00.000Z'), // exactly 7 days back
      change('ApexClass', 'TooOld', '2026-04-27T11:59:59.999Z'),
      change('Layout', 'Account-Layout', '2026-05-03T12:00:00.000Z'), // unsupported type
      change('Flow', 'Now', '2026-05-04T12:00:00.000Z'),
      change('Flow', 'Future', '2026-05-04T12:00:00.001Z'),
      change('ApexPage', 'NoDate', ''),
    ]
    expect(filterRecent(items, 7, now).map((c) => c.name)).toEqual(['Edge', 'Now'])
  })
})
