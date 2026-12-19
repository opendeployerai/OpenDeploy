import { describe, expect, it } from 'vitest'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { CODECS, DETAIL_KINDS, FRESHNESS_MS, codecFor, detailKeys, isDetailKind } from './kinds'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const org: AuthorizedOrg = {
  username: 'admin@example.com',
  alias: 'prod',
  orgId: '00D000000000001',
  instanceUrl: 'https://example.my.salesforce.com',
  isSandbox: false,
  isScratch: false,
  connectedStatus: 'Connected',
  isDevHub: true,
  isExpired: false,
  expirationDate: null,
}

describe('FRESHNESS_MS (R2.5)', () => {
  it('pins the Freshness_Limit of every kind', () => {
    expect(FRESHNESS_MS).toEqual({
      org_list: 5 * MINUTE,
      object_list: 24 * HOUR,
      object_describe: 24 * HOUR,
      namespace_context: 24 * HOUR,
      tracking_support: 7 * DAY,
      change_listing: 5 * MINUTE,
      dev_hub_quota: 5 * MINUTE,
      scratch_org_list: 5 * MINUTE,
      sandbox_list: 15 * MINUTE,
    })
  })

  it('has a codec for every kind', () => {
    for (const kind of DETAIL_KINDS) expect(codecFor(kind).kind).toBe(kind)
    expect(Object.keys(CODECS).sort()).toEqual([...DETAIL_KINDS].sort())
    expect(isDetailKind('org_list')).toBe(true)
    expect(isDetailKind('nope')).toBe(false)
  })
})

describe('detailKeys (R1.2)', () => {
  it('builds the key table', () => {
    expect(detailKeys.orgList()).toEqual({ kind: 'org_list', scope: '', key: '' })
    expect(detailKeys.objectList('u@x.com')).toEqual({ kind: 'object_list', scope: 'u@x.com', key: '' })
    expect(detailKeys.objectDescribe('u@x.com', 'Account')).toEqual({
      kind: 'object_describe',
      scope: 'u@x.com',
      key: 'Account',
    })
    expect(detailKeys.changeListing('u@x.com', 30)).toEqual({ kind: 'change_listing', scope: 'u@x.com', key: '30' })
    expect(detailKeys.sandboxList('u@x.com').key).toBe('')
  })

  it('rejects an empty username, object name, or a fractional window', () => {
    expect(() => detailKeys.namespaceContext('')).toThrow()
    expect(() => detailKeys.objectDescribe('u@x.com', '')).toThrow()
    expect(() => detailKeys.changeListing('u@x.com', 1.5)).toThrow()
  })
})

describe('codecs (R1.6)', () => {
  it('org_list sanitize drops tokens and its schema rejects extra keys', () => {
    const leaky = { ...org, accessToken: '00D!secret', refreshToken: 'r', password: 'p' } as AuthorizedOrg
    const clean = CODECS.org_list.sanitize([leaky])
    expect(clean).toEqual([org])
    expect(JSON.stringify(clean)).not.toContain('secret')
    expect(CODECS.org_list.schema.safeParse(clean).success).toBe(true)
    expect(CODECS.org_list.schema.safeParse([leaky]).success).toBe(false)
  })

  it('object_describe sanitize drops urls, childRelationships, and supportedScopes', () => {
    const value = {
      summary: { name: 'Account', label: 'Account', createable: true, queryable: true, urls: { sobject: '/x' } },
      fields: [
        {
          name: 'Name',
          type: 'string',
          length: 255,
          createable: true,
          updateable: true,
          nillable: false,
          externalId: false,
          referenceTo: [],
          relationshipOrder: null,
        },
      ],
      urls: { describe: '/y' },
      childRelationships: [{ childSObject: 'Contact' }],
      supportedScopes: [{ name: 'mine' }],
    }
    const clean = CODECS.object_describe.sanitize(value)
    expect(Object.keys(clean).sort()).toEqual(['fields', 'summary'])
    expect(clean.summary).toEqual({ name: 'Account', label: 'Account', createable: true, queryable: true })
    expect(clean.fields).toEqual(value.fields)
    expect(value.urls).toBeDefined()
  })

  it('object_list and object_describe keep the custom flag and accept copies stored without it (R4.1)', () => {
    const custom = { name: 'Invoice__c', label: 'Invoice', custom: true, createable: true, queryable: true }
    const legacy = { name: 'Account', label: 'Account', createable: true, queryable: true }
    expect(CODECS.object_list.sanitize([custom, legacy])).toEqual([custom, legacy])
    expect(CODECS.object_list.schema.safeParse([legacy]).success).toBe(true)
    expect(CODECS.object_describe.sanitize({ summary: custom, fields: [] }).summary).toEqual(custom)
    expect(CODECS.object_describe.schema.safeParse({ summary: legacy, fields: [] }).success).toBe(true)
    expect(CODECS.object_list.schema.safeParse([{ ...legacy, custom: 'yes' }]).success).toBe(false)
  })

  it('rejects a stored payload of the wrong shape', () => {
    expect(CODECS.object_list.schema.safeParse([{ name: 'Account' }]).success).toBe(false)
    expect(CODECS.tracking_support.schema.safeParse({ supported: true }).success).toBe(true)
  })
})
