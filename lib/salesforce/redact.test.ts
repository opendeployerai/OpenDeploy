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

const OTP = 'c2Vzc2lvbi1vdHAtdmFsdWUtMTIzNDU2Nzg5MA'

/** Shape of `sf org open --json --url-only`. */
const ORG_OPEN_JSON = JSON.stringify({
  status: 0,
  result: {
    orgId: '00D5g000004XyZaEAK',
    url: `https://myorg.my.salesforce.com/secur/frontdoor.jsp?otp=${OTP}&startURL=%2Flightning%2Fsetup&cshc=abc`,
    username: 'me@example.com',
  },
  warnings: [],
})

/** Shape of `sf org login web --json`. */
const LOGIN_WEB_JSON = JSON.stringify({
  status: 0,
  result: {
    accessToken: SESSION,
    instanceUrl: 'https://myorg.my.salesforce.com',
    loginUrl: 'https://login.salesforce.com',
    orgId: '00D5g000004XyZaEAK',
    refreshToken: '5Aep861abcdefREFRESHTOKENvalue',
    username: 'me@example.com',
    isDevHub: false,
  },
  warnings: [],
})

describe('frontdoor URLs', () => {
  it('masks otp and startURL in `sf org open --json` output', () => {
    const raw = redactText(ORG_OPEN_JSON)
    expect(raw).not.toContain(OTP)
    expect(raw).not.toContain('%2Flightning')
    expect(raw).toContain(`frontdoor.jsp?otp=${REDACTED}&startURL=${REDACTED}&cshc=abc`)

    const parsed = redact(JSON.parse(ORG_OPEN_JSON))
    expect(parsed.result.username).toBe('me@example.com')
    expect(JSON.stringify(parsed)).not.toContain(OTP)
  })

  it('masks sid in a legacy frontdoor.jsp URL', () => {
    const url = `https://x.my.salesforce.com/frontdoor.jsp?sid=${SESSION}&retURL=/home`
    expect(redactText(url)).toBe(`https://x.my.salesforce.com/frontdoor.jsp?sid=${REDACTED}&retURL=/home`)
  })

  it('leaves sid-like parameters alone outside frontdoor URLs', () => {
    const url = 'https://example.com/page?sid=keep&otp=keep'
    expect(redactText(url)).toBe(url)
  })

  it('removes tokens from `sf org login web --json` output', () => {
    const raw = redactText(LOGIN_WEB_JSON)
    expect(raw).not.toContain(SESSION)

    const parsed = redact(JSON.parse(LOGIN_WEB_JSON))
    expect(parsed.result.accessToken).toBe(REDACTED)
    expect(parsed.result.refreshToken).toBe(REDACTED)
    expect(parsed.result.username).toBe('me@example.com')
    expect(parsed.result.instanceUrl).toBe('https://myorg.my.salesforce.com')
  })

  it('is idempotent', () => {
    const once = redactText(ORG_OPEN_JSON)
    expect(redactText(once)).toBe(once)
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
