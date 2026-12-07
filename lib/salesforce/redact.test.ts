import { describe, expect, it } from 'vitest'
import { REDACTED, redact, redactText } from './redact'

const SESSION = '00D5g000004XyZaEAK!AQ0AQH1sT6nVc8c7m3bJqXyZ.abcdefghijklmnopqrstuvwxyz0123456789'
const AUTH_URL = 'force://PlatformCLI::5Aep861abc.def==@myorg.my.salesforce.com'

describe('redactText', () => {
  it('removes SFDX auth URLs and session ids', () => {
    const text = `url=${AUTH_URL} token ${SESSION} done`
    const out = redactText(text)
    expect(out).toBe(`url=${REDACTED} token ${REDACTED} done`)
  })

  it('leaves ordinary text alone, including short org ids', () => {
    const text = 'Org 00D5g000004XyZaEAK deployed to https://x.my.salesforce.com'
    expect(redactText(text)).toBe(text)
  })
})

describe('redact', () => {
  it('replaces secret-named properties at any depth, case-insensitively', () => {
    const input = {
      result: {
        username: 'me@example.com',
        AccessToken: 'abc',
        nested: [{ refreshToken: 'r', password: 'p', ClientSecret: 'c', authCode: 'a' }],
        sfdxAuthUrl: { anything: 1 },
      },
    }
    expect(redact(input)).toEqual({
      result: {
        username: 'me@example.com',
        AccessToken: REDACTED,
        nested: [{ refreshToken: REDACTED, password: REDACTED, ClientSecret: REDACTED, authCode: REDACTED }],
        sfdxAuthUrl: REDACTED,
      },
    })
  })

  it('redacts embedded secrets inside string values', () => {
    const out = redact({ message: `bad ${SESSION}`, list: [AUTH_URL, 'ok'] })
    expect(out).toEqual({ message: `bad ${REDACTED}`, list: [REDACTED, 'ok'] })
  })

  it('returns a deep copy and does not mutate the input', () => {
    const input = { a: { accessToken: 't', n: 1 } }
    const out = redact(input)
    expect(out).not.toBe(input)
    expect(out.a).not.toBe(input.a)
    expect(input.a.accessToken).toBe('t')
  })

  it('passes primitives through and handles cycles', () => {
    expect(redact(42)).toBe(42)
    expect(redact(null)).toBe(null)
    const cyclic: Record<string, unknown> = { password: 'x' }
    cyclic.self = cyclic
    const out = redact(cyclic) as Record<string, unknown>
    expect(out.password).toBe(REDACTED)
    expect(out.self).toBe(out)
  })

  it('converts errors to plain objects with redacted messages', () => {
    const out = redact(new Error(`failed with ${SESSION}`)) as unknown as Record<string, unknown>
    expect(out.message).toBe(`failed with ${REDACTED}`)
    expect(JSON.stringify(out)).not.toContain(SESSION)
  })
})
