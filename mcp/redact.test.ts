import { describe, expect, it } from 'vitest'
import { REDACTED, redactText } from '@/lib/salesforce/redact'
import { SECRET_KEYS, isMcpSecretKey, redactResult } from './redact'

const TOKEN = 'odmcp_' + 'aB3_-xYz09'.repeat(4) + 'Qr7'
const SESSION = '00D5g000004XyZaEAK!AQ0AQH1sT6nVc8c7m3bJqXyZ.abcdefghijklmnopqrstuvwxyz0123456789'

describe('redactText MCP patterns', () => {
  it('removes an MCP_Token', () => {
    expect(TOKEN).toHaveLength(49)
    expect(redactText(`token is ${TOKEN}.`)).toBe(`token is ${REDACTED}.`)
  })

  it('removes an Authorization bearer header, case-insensitively', () => {
    expect(redactText('Authorization: Bearer abc.def-123 next')).toBe(`${REDACTED} next`)
    expect(redactText('authorization:bearer   xyz')).toBe(REDACTED)
    expect(redactText(`Authorization: Bearer ${TOKEN}`)).toBe(REDACTED)
  })

  it('leaves a short odmcp_ string alone', () => {
    expect(redactText('odmcp_short')).toBe('odmcp_short')
  })
})

describe('redactResult', () => {
  it('lists the design secret keys', () => {
    expect([...SECRET_KEYS].sort()).toEqual(
      [
        'accesstoken',
        'authorization',
        'clientsecret',
        'mcptoken',
        'password',
        'refreshtoken',
        'secret',
        'sfdxauthurl',
        'token',
      ].sort(),
    )
  })

  it('matches secret keys ignoring case, _ and -', () => {
    for (const key of ['access_token', 'Client-Secret', 'ACCESSTOKEN', 'mcp_Token', 'sfdx-auth-url']) {
      expect(isMcpSecretKey(key)).toBe(true)
    }
    for (const key of ['label', 'tokenCount', 'secrets', 'name']) {
      expect(isMcpSecretKey(key)).toBe(false)
    }
  })

  it('redacts nested secret keys whatever the value type', () => {
    const out = redactResult({
      org: { access_token: 'x', 'Client-Secret': { nested: 1 }, label: 'Dev' },
      items: [{ Password: 42 }, { authorization: ['a'] }],
    })
    expect(out).toEqual({
      org: { access_token: REDACTED, 'Client-Secret': REDACTED, label: 'Dev' },
      items: [{ Password: REDACTED }, { authorization: REDACTED }],
    })
  })

  it('redacts strings in arrays and nested objects, including Remote URL userinfo', () => {
    const out = redactResult({
      lines: [`use ${TOKEN}`, 'plain', 7, null, true],
      deep: { remote: 'https://user:pat@github.com/o/r.git', log: `sid ${SESSION}` },
      header: 'Authorization: Bearer abc',
    })
    expect(out).toEqual({
      lines: [`use ${REDACTED}`, 'plain', 7, null, true],
      deep: { remote: `https://${REDACTED}@github.com/o/r.git`, log: `sid ${REDACTED}` },
      header: REDACTED,
    })
  })

  it('redacts a top-level string', () => {
    expect(redactResult(`x ${TOKEN}`)).toBe(`x ${REDACTED}`)
  })

  it('is idempotent', () => {
    const input = {
      a: `Authorization: Bearer ${TOKEN}`,
      b: [{ refresh_token: 'r' }, 'https://u:p@host/x', `force://id::secret@my.salesforce.com`],
    }
    const once = redactResult(input)
    expect(redactResult(once)).toEqual(once)
  })

  it('does not mutate its input', () => {
    const input = { token: 'keep', list: [`v ${TOKEN}`], inner: { secret: 's' } }
    const copy = structuredClone(input)
    const out = redactResult(input)
    expect(input).toEqual(copy)
    expect(out).not.toBe(input)
    expect(out.list).not.toBe(input.list)
  })
})
