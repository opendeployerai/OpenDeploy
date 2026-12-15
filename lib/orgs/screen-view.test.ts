import { describe, expect, it } from 'vitest'
import {
  cancelLoginEndpoint,
  canUseAsDevHub,
  existingAliases,
  loginRequestBody,
  openOrgEndpoint,
  reconnectRequestBody,
  validateLoginForm,
} from './screen-view'

describe('validateLoginForm', () => {
  it('accepts a valid alias for Production', () => {
    expect(validateLoginForm({ loginType: 'production', alias: 'qa', customUrl: '' }, [])).toEqual({})
  })

  it('rejects an empty or duplicate alias with the broken rule (R1.5)', () => {
    expect(validateLoginForm({ loginType: 'sandbox', alias: '', customUrl: '' }, []).alias).toContain('Enter an alias')
    expect(validateLoginForm({ loginType: 'sandbox', alias: 'qa', customUrl: '' }, ['qa']).alias).toContain(
      'already uses the alias',
    )
  })

  it('checks the custom URL only for Custom domain (R1.6)', () => {
    expect(validateLoginForm({ loginType: 'production', alias: 'qa', customUrl: 'http://x' }, [])).toEqual({})
    expect(validateLoginForm({ loginType: 'custom', alias: 'qa', customUrl: 'http://acme.my.salesforce.com' }, []).customUrl).toContain(
      'https',
    )
    expect(validateLoginForm({ loginType: 'custom', alias: 'qa', customUrl: 'https://acme.my.salesforce.com' }, [])).toEqual({})
  })
})

describe('request helpers', () => {
  it('sends the custom URL only for Custom domain', () => {
    expect(loginRequestBody({ loginType: 'sandbox', alias: 'qa', customUrl: 'https://x.force.com' })).toEqual({
      loginType: 'sandbox',
      alias: 'qa',
    })
    expect(loginRequestBody({ loginType: 'custom', alias: 'qa', customUrl: 'https://x.force.com' })).toEqual({
      loginType: 'custom',
      alias: 'qa',
      customUrl: 'https://x.force.com',
    })
  })

  it('plans a reconnect from alias, type, and instance URL', () => {
    const org = { alias: null, username: 'a@b.c', orgType: 'sandbox' as const, instanceUrl: null }
    expect(reconnectRequestBody(org)).toEqual({ alias: 'a@b.c', expectUsername: 'a@b.c', loginType: 'sandbox' })
    expect(reconnectRequestBody({ ...org, alias: 'qa', orgType: 'production', instanceUrl: 'https://acme.my.salesforce.com' })).toEqual({
      alias: 'qa',
      expectUsername: 'a@b.c',
      loginType: 'custom',
      customUrl: 'https://acme.my.salesforce.com',
    })
    expect(reconnectRequestBody({ ...org, instanceUrl: 'https://example.com' }).loginType).toBe('sandbox')
  })

  it('encodes usernames and ids in URLs', () => {
    expect(openOrgEndpoint('a+b@c.d')).toBe('/api/orgs/a%2Bb%40c.d/open')
    expect(cancelLoginEndpoint('login_1&x')).toBe('/api/orgs/login?id=login_1%26x')
  })

  it('lists aliases and offers Use as Dev Hub only for undesignated Dev_Hubs (R3.2)', () => {
    expect(existingAliases([{ alias: 'a' }, { alias: null }])).toEqual(['a'])
    expect(canUseAsDevHub({ isDevHub: true, username: 'hub' }, null)).toBe(true)
    expect(canUseAsDevHub({ isDevHub: true, username: 'hub' }, 'hub')).toBe(false)
    expect(canUseAsDevHub({ isDevHub: false, username: 'x' }, null)).toBe(false)
  })
})
