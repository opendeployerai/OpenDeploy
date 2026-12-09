import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { redactGitText } from '@/lib/git/redact'
import { redactText } from './redact'

// Feature: mcp-server, Property 15
// Redaction removes every MCP_Token and bearer header occurrence from any text.
// **Validates: Requirements 3.5, 19.5**

/**
 * A generated document is a list of segments joined with no separator, so
 * tokens and headers can sit directly next to each other or next to filler
 * made of token characters. Each segment records the secrets that must not
 * survive redaction.
 */
interface Segment {
  text: string
  secrets: string[]
}

const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'

const tokenChar = fc.constantFrom(...TOKEN_CHARS.split(''))

/** `odmcp_` + 43 base64url characters, the MCP_Token shape. */
const tokenBody = fc.string({ unit: tokenChar, minLength: 43, maxLength: 43 })
const mcpToken = tokenBody.map((body) => ({ token: `odmcp_${body}`, body }))

/**
 * Filler mixes token characters (so filler can extend a token on either
 * side), whitespace, punctuation, and fragments of the patterns themselves.
 */
const fillerUnit = fc.oneof(
  { weight: 6, arbitrary: tokenChar },
  { weight: 2, arbitrary: fc.constantFrom(' ', '\t', '\n', '\r\n') },
  { weight: 2, arbitrary: fc.constantFrom('.', ',', ':', ';', '"', "'", '<', '>', '/', '=', '@', '{', '}', '!') },
  { weight: 1, arbitrary: fc.constantFrom('odmcp_', 'odmcp', 'Bearer', 'Authorization:', 'https://', '[redacted]') },
  { weight: 1, arbitrary: fc.string({ maxLength: 3 }) },
)
const filler = fc.array(fillerUnit, { maxLength: 12 }).map((parts) => parts.join(''))

const whitespace = (min: number) =>
  fc.array(fc.constantFrom(' ', '\t', '\n'), { minLength: min, maxLength: 3 }).map((ws) => ws.join(''))

/** Non-whitespace bearer value that is not an MCP_Token, long enough never to occur by chance. */
const opaqueBearerValue = fc.string({
  unit: fc.constantFrom(...`${TOKEN_CHARS}.~+/=@:`.split('')),
  minLength: 16,
  maxLength: 60,
})

const tokenSegment: fc.Arbitrary<Segment> = fc
  .tuple(mcpToken, fc.string({ unit: tokenChar, maxLength: 6 }))
  .map(([{ token, body }, tail]) => ({ text: `${token}${tail}`, secrets: [token, body] }))

const bearerSegment: fc.Arbitrary<Segment> = fc
  .tuple(
    fc.mixedCase(fc.constant('Authorization')),
    whitespace(0),
    fc.mixedCase(fc.constant('Bearer')),
    whitespace(1),
    fc.oneof(
      mcpToken.map(({ token, body }) => ({ value: token, secrets: [token, body] })),
      opaqueBearerValue.map((value) => ({ value, secrets: [value] })),
    ),
  )
  .map(([auth, ws1, bearer, ws2, { value, secrets }]) => ({
    text: `${auth}:${ws1}${bearer}${ws2}${value}`,
    secrets,
  }))

const document = fc
  .array(
    fc.oneof(
      { weight: 2, arbitrary: filler.map((text): Segment => ({ text, secrets: [] })) },
      { weight: 1, arbitrary: tokenSegment },
      { weight: 1, arbitrary: bearerSegment },
    ),
    { minLength: 1, maxLength: 10 },
  )
  .filter((segments) => segments.some((s) => s.secrets.length > 0))
  .map((segments) => ({
    text: segments.map((s) => s.text).join(''),
    secrets: segments.flatMap((s) => s.secrets),
  }))

const BEARER_WORD = /Bearer\s+(\S+)/gi

function assertRedacted(output: string, secrets: string[]): void {
  for (const secret of secrets) {
    expect(output).not.toContain(secret)
  }
  // No `Bearer <value>` pair may carry any of the inserted secrets.
  for (const match of output.matchAll(BEARER_WORD)) {
    for (const secret of secrets) {
      expect(match[1]).not.toContain(secret)
    }
  }
}

describe('Property 15: MCP_Token and bearer header redaction', () => {
  const redactors = [
    ['redactText', redactText],
    ['redactGitText', redactGitText],
  ] as const

  for (const [name, fn] of redactors) {
    it(`${name} removes every inserted token and bearer value`, () => {
      fc.assert(
        fc.property(document, ({ text, secrets }) => {
          assertRedacted(fn(text), secrets)
        }),
        { numRuns: 200 },
      )
    })

    it(`${name} is idempotent`, () => {
      fc.assert(
        fc.property(document, ({ text }) => {
          const once = fn(text)
          expect(fn(once)).toBe(once)
        }),
        { numRuns: 200 },
      )
    })
  }

  it('redacts adjacent tokens and a token followed by extra token characters', () => {
    const a = `odmcp_${'A'.repeat(43)}`
    const b = `odmcp_${'b'.repeat(43)}`
    const text = `${a}${b}-_xyz`
    const out = redactText(text)
    expect(out).not.toContain('A'.repeat(43))
    expect(out).not.toContain('b'.repeat(43))
    expect(out).toBe('[redacted][redacted]-_xyz')
  })
})
