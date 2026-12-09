// Feature: mcp-server, Property 14: The HTTP guard matrix is total and matches
// the stated rules for every input combination.
//
// **Validates: Requirements 2.2, 2.4, 2.5, 2.6, 2.7, 2.9**
//
// The oracle below is written from the design's ordered rule list, not from
// guard.ts. Each generated header carries a tag that says what it is (a valid
// bearer, a wrong scheme, ...), and the oracle decides from the tags, so it
// never re-parses the header the way the code does.

import { createHash } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkMcpRequest, mcpGuardResponse, type McpGuardInput, type McpGuardResult } from './guard'

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('')
const tokenArb = fc
  .array(fc.constantFrom(...TOKEN_CHARS), { minLength: 20, maxLength: 43 })
  .map((cs) => 'odmcp_' + cs.join(''))
const nonceArb = fc.stringMatching(/^[a-z0-9]{8,12}$/)

type HostCase = { kind: string; value: string | null; allowed: boolean }
type OriginCase = { kind: string; value: string | null; own: boolean }
type AuthCase = { kind: string; value: string | null; carriesToken: boolean }
type HashCase = { kind: string; value: string | null; matches: boolean }

function hostArb(port: number): fc.Arbitrary<HostCase> {
  const other = port === 65535 ? port - 1 : port + 1
  return fc.oneof(
    fc.constantFrom<HostCase>(
      { kind: 'ipv4', value: `127.0.0.1:${port}`, allowed: true },
      { kind: 'localhost', value: `localhost:${port}`, allowed: true },
      { kind: 'ipv4-wrong-port', value: `127.0.0.1:${other}`, allowed: false },
      { kind: 'localhost-wrong-port', value: `localhost:${other}`, allowed: false },
      { kind: 'no-port', value: 'localhost', allowed: false },
      { kind: 'ipv4-no-port', value: '127.0.0.1', allowed: false },
      { kind: 'missing', value: null, allowed: false },
      { kind: 'empty', value: '', allowed: false },
      { kind: 'ipv6', value: `[::1]:${port}`, allowed: false },
      { kind: 'uppercase', value: `LOCALHOST:${port}`, allowed: false },
      { kind: 'zero-address', value: `0.0.0.0:${port}`, allowed: false },
    ),
    nonceArb.map((n) => ({ kind: 'foreign', value: `${n}.example:${port}`, allowed: false })),
    nonceArb.map((n) => ({ kind: 'rebinding', value: `127.0.0.1.${n}.example:${port}`, allowed: false })),
  )
}

function originArb(host: string | null, port: number): fc.Arbitrary<OriginCase> {
  const cases: fc.Arbitrary<OriginCase>[] = [
    fc.constant({ kind: 'absent', value: null, own: true }),
    fc.constant({ kind: 'null-literal', value: 'null', own: false }),
    fc.constant({ kind: 'other-loopback', value: `http://127.0.0.1:${port === 65535 ? 1 : port + 1}`, own: false }),
    nonceArb.map((n) => ({ kind: 'foreign', value: `http://${n}.example`, own: false })),
    nonceArb.map((n) => ({ kind: 'junk', value: `${n} not an origin`, own: false })),
  ]
  if (host !== null) {
    cases.push(
      fc.constant({ kind: 'own', value: `http://${host}`, own: true }),
      fc.constant({ kind: 'https', value: `https://${host}`, own: false }),
      fc.constant({ kind: 'trailing-slash', value: `http://${host}/`, own: false }),
    )
  }
  return fc.oneof(...cases)
}

// Whitespace forms an HTTP client may produce around and between the scheme
// and the token. One or more spaces/tabs between, optional outer whitespace.
const sepArb = fc.constantFrom(' ', '  ', '\t', ' \t ')
const padArb = fc.constantFrom('', ' ', '\t')
const schemeArb = fc.constantFrom('Bearer', 'bearer', 'BEARER', 'bEaReR')

function authArb(token: string): fc.Arbitrary<AuthCase> {
  return fc.oneof(
    fc.constant<AuthCase>({ kind: 'absent', value: null, carriesToken: false }),
    fc.constant<AuthCase>({ kind: 'empty', value: '', carriesToken: false }),
    fc
      .tuple(schemeArb, sepArb, padArb, padArb)
      .map(([s, sep, a, b]) => ({ kind: 'valid', value: `${a}${s}${sep}${token}${b}`, carriesToken: true })),
    tokenArb
      .filter((t) => t !== token)
      .map((t) => ({ kind: 'wrong-token', value: `Bearer ${t}`, carriesToken: false })),
    fc
      .constantFrom('Basic', 'Token', 'Bearer:', 'Bearerx')
      .map((s) => ({ kind: 'wrong-scheme', value: `${s} ${token}`, carriesToken: false })),
    fc.constant<AuthCase>({ kind: 'token-only', value: token, carriesToken: false }),
    fc.constant<AuthCase>({ kind: 'scheme-only', value: 'Bearer', carriesToken: false }),
    nonceArb.map((n) => ({ kind: 'extra-tokens', value: `Bearer ${token} ${n}`, carriesToken: false })),
    fc.constant<AuthCase>({ kind: 'double-token', value: `Bearer ${token} ${token}`, carriesToken: false }),
    fc.constant<AuthCase>({ kind: 'double-scheme', value: `Bearer Bearer ${token}`, carriesToken: false }),
  )
}

function hashArb(token: string): fc.Arbitrary<HashCase> {
  const good = sha256(token)
  return fc.oneof(
    fc.constant<HashCase>({ kind: 'valid', value: good, matches: true }),
    fc.constant<HashCase>({ kind: 'valid-uppercase', value: good.toUpperCase(), matches: true }),
    fc.constant<HashCase>({ kind: 'null', value: null, matches: false }),
    fc.constant<HashCase>({ kind: 'empty', value: '', matches: false }),
    fc.constant<HashCase>({ kind: 'short', value: good.slice(0, 63), matches: false }),
    fc.constant<HashCase>({ kind: 'long', value: good + '0', matches: false }),
    fc.constant<HashCase>({ kind: 'non-hex', value: 'g' + good.slice(1), matches: false }),
    fc.constant<HashCase>({ kind: 'raw-token', value: token, matches: false }),
    tokenArb
      .filter((t) => t !== token)
      .map((t) => ({ kind: 'other-token', value: sha256(t), matches: false })),
  )
}

const caseArb = fc
  .record({
    port: fc.oneof(fc.constant(3000), fc.integer({ min: 1, max: 65535 })),
    token: tokenArb,
    method: fc.constantFrom('POST', 'GET', 'DELETE', 'OPTIONS', 'post'),
    httpEnabled: fc.boolean(),
  })
  .chain(({ port, token, method, httpEnabled }) =>
    hostArb(port).chain((host) =>
      fc.record({
        port: fc.constant(port),
        token: fc.constant(token),
        method: fc.constant(method),
        httpEnabled: fc.constant(httpEnabled),
        host: fc.constant(host),
        origin: originArb(host.value, port),
        auth: authArb(token),
        hash: hashArb(token),
      }),
    ),
  )

type Case = {
  port: number
  token: string
  method: string
  httpEnabled: boolean
  host: HostCase
  origin: OriginCase
  auth: AuthCase
  hash: HashCase
}

// The design's ordered rule list (design.md, "The request guard for /mcp").
function oracle(c: Case): McpGuardResult {
  if (!c.host.allowed) return { ok: false, status: 403, reason: 'host' }
  if (!c.httpEnabled) return { ok: false, status: 404, reason: 'disabled' }
  if (!c.origin.own) return { ok: false, status: 403, reason: 'origin' }
  if (!c.auth.carriesToken || !c.hash.matches) return { ok: false, status: 401, reason: 'token' }
  return { ok: true }
}

function toInput(c: Case): McpGuardInput {
  return {
    method: c.method,
    host: c.host.value,
    origin: c.origin.value,
    authorization: c.auth.value,
    port: c.port,
    httpEnabled: c.httpEnabled,
    tokenHash: c.hash.value,
  }
}

// Fixed response text, used only to skip short header values (such as the
// bare host `localhost`) that happen to be words of the static message.
const STATIC_TEXT = [
  'The MCP HTTP transport is off. Turn it on in Settings → Agent access, or use stdio.',
  'Requests must be sent to 127.0.0.1 or localhost.',
  'Requests from other websites are not allowed.',
  'Bearer',
].join('\n')

describe('Property 14: HTTP guard matrix', () => {
  it('checkMcpRequest equals the ordered-rule oracle for every combination', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        let actual: McpGuardResult | undefined
        expect(() => {
          actual = checkMcpRequest(toInput(c))
        }).not.toThrow()
        expect(actual).toEqual(oracle(c))
      }),
      { numRuns: 500 },
    )
  })

  it('an absent Origin never causes a denial once host, enabled, and token pass', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const absent: Case = { ...c, origin: { kind: 'absent', value: null, own: true } }
        const r = checkMcpRequest(toInput(absent))
        if (c.host.allowed && c.httpEnabled && c.auth.carriesToken && c.hash.matches) {
          expect(r).toEqual({ ok: true })
        } else {
          expect(r.ok === false && r.reason === 'origin').toBe(false)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('mcpGuardResponse never echoes the token or any header value', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const result = checkMcpRequest(toInput(c))
        if (result.ok) return
        const res = mcpGuardResponse(result)
        expect(res.status).toBe(result.status)

        const body = await res.text()
        const headerText = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n')
        if (result.status === 401) {
          expect(body).toBe('')
          expect(res.headers.get('www-authenticate')).toBe('Bearer')
        }

        const secrets = [c.token, c.hash.value, c.host.value, c.origin.value, c.auth.value]
          .filter((v): v is string => v !== null && v.trim().length > 0)
          .filter((v) => !STATIC_TEXT.includes(v.trim()))
        for (const v of secrets) {
          expect(body).not.toContain(v.trim())
          expect(headerText).not.toContain(v.trim())
        }
      }),
      { numRuns: 300 },
    )
  })
})
