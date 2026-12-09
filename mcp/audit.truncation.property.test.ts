// Feature: mcp-server, Property 43: Stored arguments are valid JSON of at most 4 KB with no secrets
// **Validates: Requirements 23.2**
//
// Random argument values (deep nesting, very long strings with multi-byte
// characters, emoji, lone surrogates and characters JSON must escape, long
// arrays, wide objects, bigints, undefined, cycles) carry planted secrets:
// MCP_Tokens, bearer headers and session ids in string values and keys, and
// marker values under secret-named keys. For every value `truncateArguments`
// returns text that parses as JSON, is at most 4096 UTF-8 bytes, contains no
// planted secret, equals the plain redacted JSON when that fits, and sets
// `argumentsTruncated` exactly when the output differs from that plain JSON.
// Every result is also appended to a SqliteStorage, whose CHECK constraint
// (json_valid and at most 4096 bytes) must accept it.
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { auditEntry } from '@/lib/storage/agent-contract-harness'
import { SqliteStorage } from '@/lib/storage/sqlite'
import { AUDIT_ARGUMENTS_MAX_BYTES, truncateArguments } from './audit'
import { redactResult } from './redact'

// --- Planted secrets -----------------------------------------------------------

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const B64URL = `${ALNUM}_-`

const charsFrom = (alphabet: string, minLength: number, maxLength: number) =>
  fc.array(fc.constantFrom(...alphabet.split('')), { minLength, maxLength }).map((cs) => cs.join(''))

type Planted = { text: string; secrets: string[] }

const mcpToken: fc.Arbitrary<Planted> = charsFrom(B64URL, 43, 43).map((body) => ({
  text: `odmcp_${body}`,
  secrets: [`odmcp_${body}`],
}))

const bearer: fc.Arbitrary<Planted> = fc
  .record({
    header: fc.constantFrom('Authorization: Bearer ', 'authorization:bearer ', 'Bearer ', 'BEARER\t'),
    token: charsFrom(ALNUM, 24, 48),
  })
  .map(({ header, token }) => ({ text: `${header}${token}`, secrets: [token] }))

const sessionId: fc.Arbitrary<Planted> = fc
  .record({ org: charsFrom(ALNUM, 12, 15), body: charsFrom(ALNUM, 40, 80) })
  .map(({ org, body }) => ({ text: `00D${org}!${body}`, secrets: [body] }))

const textSecret = fc.oneof(mcpToken, bearer, sessionId)

const SECRET_KEY_NAMES = [
  'token',
  'Token',
  'accessToken',
  'access_token',
  'REFRESH-TOKEN',
  'password',
  'Authorization',
  'mcp_token',
  'secret',
  'clientSecret',
  'sfdxAuthUrl',
]

/** No text pattern matches the marker, so only the secret-key rule can remove it. */
const marker = charsFrom(ALNUM, 20, 32).map((s) => `zzMARK${s}`)

type Placement =
  | { kind: 'value'; planted: Planted; before: string; after: string; seed: number }
  | { kind: 'key'; planted: Planted; seed: number }
  | { kind: 'secretKey'; key: string; mark: string; nested: boolean; seed: number }

// --- Values --------------------------------------------------------------------

const SPECIAL = ['"', '\\', '\n', '\t', '\u0000', '\u001f', '\u2028', '😀', '👍🏽', 'é', '中', '\ud800', '\udfff', '…']

const unit = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...ALNUM.split('')) },
  { weight: 2, arbitrary: fc.constantFrom(...SPECIAL) },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) },
)

const shortString = fc.string({ unit, maxLength: 40 })
/** A short pattern repeated: strings from tens to thousands of characters. */
const hugeString = fc
  .tuple(fc.string({ unit, minLength: 1, maxLength: 6 }), fc.integer({ min: 20, max: 1500 }))
  .map(([piece, times]) => piece.repeat(times))

const leaf: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 4, arbitrary: shortString },
  { weight: 2, arbitrary: hugeString },
  { weight: 1, arbitrary: fc.integer() },
  { weight: 1, arbitrary: fc.double() },
  { weight: 1, arbitrary: fc.boolean() },
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: fc.bigInt() },
)

const { tree } = fc.letrec<{ tree: unknown }>((tie) => ({
  tree: fc.oneof(
    { depthSize: 'small', withCrossShrink: true, maxDepth: 5 },
    { weight: 3, arbitrary: leaf },
    { weight: 2, arbitrary: fc.array(tie('tree'), { maxLength: 60 }) },
    { weight: 2, arbitrary: fc.dictionary(fc.string({ unit, maxLength: 12 }), tie('tree'), { maxKeys: 30 }) },
    // Wide objects of escape-heavy strings: shortening cuts nothing, so the preview fallback runs.
    {
      weight: 1,
      arbitrary: fc.dictionary(
        fc.string({ unit, minLength: 1, maxLength: 8 }),
        fc.string({ unit: fc.constantFrom(...SPECIAL), minLength: 100, maxLength: 256 }),
        { minKeys: 10, maxKeys: 60 },
      ),
    },
  ),
}))

const placement: fc.Arbitrary<Placement> = fc.oneof(
  fc.record({
    kind: fc.constant('value' as const),
    planted: textSecret,
    before: fc.oneof(fc.constant(''), shortString.map((s) => `${s} `), hugeString.map((s) => `${s} `)),
    after: fc.oneof(fc.constant(''), shortString.map((s) => ` ${s}`)),
    seed: fc.nat(),
  }),
  fc.record({ kind: fc.constant('key' as const), planted: textSecret, seed: fc.nat() }),
  fc.record({
    kind: fc.constant('secretKey' as const),
    key: fc.constantFrom(...SECRET_KEY_NAMES),
    mark: marker,
    nested: fc.boolean(),
    seed: fc.nat(),
  }),
)

type Scenario = { value: unknown; secrets: string[] }

function containers(value: unknown, out: object[] = []): object[] {
  if (value !== null && typeof value === 'object') {
    out.push(value)
    for (const child of Object.values(value)) containers(child, out)
  }
  return out
}

/** Puts each secret into a container of the tree, then optionally adds cycles and deep nesting. */
function build(base: unknown, placements: Placement[], cycle: 'none' | 'object' | 'array', depth: number): Scenario {
  let root: unknown = base !== null && typeof base === 'object' ? base : { root: base }
  const secrets: string[] = []
  placements.forEach((p, i) => {
    const all = containers(root)
    const target = all[p.seed % all.length] as Record<string, unknown> | unknown[]
    let key: string
    let value: unknown
    if (p.kind === 'value') {
      key = `s${i}`
      value = `${p.before}${p.planted.text}${p.after}`
      secrets.push(...p.planted.secrets)
    } else if (p.kind === 'key') {
      key = `k${i} ${p.planted.text}`
      value = i
      secrets.push(...p.planted.secrets)
    } else {
      key = p.key
      value = p.nested ? { inner: p.mark, list: [p.mark, 1] } : p.mark
      secrets.push(p.mark)
    }
    if (Array.isArray(target)) target.push({ [key]: value })
    else target[key] = value
  })
  if (cycle === 'object') {
    const holder: Record<string, unknown> = { data: root }
    holder.self = holder
    root = holder
  } else if (cycle === 'array') {
    const holder: unknown[] = [root]
    holder.push(holder)
    root = holder
  }
  for (let d = 0; d < depth; d += 1) root = d % 2 === 0 ? { nest: root } : [root]
  return { value: root, secrets }
}

const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    base: tree,
    placements: fc.array(placement, { maxLength: 6 }),
    cycle: fc.constantFrom('none', 'none', 'object', 'array'),
    depth: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 8 }), fc.integer({ min: 50, max: 200 })),
  })
  .map(({ base, placements, cycle, depth }) => build(structuredClone(base), placements, cycle, depth))

// --- Oracle: the plain redacted JSON -------------------------------------------

/** JSON.stringify's rules, plus bigint as a string and an ancestor cycle as "[circular]". */
function plain(value: unknown, ancestors: object[]): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (ancestors.includes(value)) return '[circular]'
  ancestors.push(value)
  try {
    if (Array.isArray(value)) return value.map((item) => plain(item, ancestors))
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) out[key] = plain(child, ancestors)
    return out
  } finally {
    ancestors.pop()
  }
}

function plainRedactedJson(args: unknown): string {
  return JSON.stringify(plain(redactResult(args), [])) ?? '{}'
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

// --- Property ------------------------------------------------------------------

describe('Property 43: stored arguments are valid JSON of at most 4 KB with no secrets', () => {
  let storage: SqliteStorage

  beforeAll(() => {
    storage = new SqliteStorage({ path: ':memory:' })
  })

  afterAll(() => {
    storage.close?.()
  })

  it('holds for arbitrary argument values', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ value, secrets }) => {
        const { argumentsJson, argumentsTruncated } = truncateArguments(value)

        expect(() => JSON.parse(argumentsJson)).not.toThrow()
        expect(bytes(argumentsJson)).toBeLessThanOrEqual(AUDIT_ARGUMENTS_MAX_BYTES)
        for (const secret of secrets) expect(argumentsJson).not.toContain(secret)

        const reference = plainRedactedJson(value)
        if (bytes(reference) <= AUDIT_ARGUMENTS_MAX_BYTES) expect(argumentsJson).toBe(reference)
        expect(argumentsTruncated).toBe(argumentsJson !== reference)

        const stored = await storage.agentAudit.append(auditEntry({ argumentsJson, argumentsTruncated }))
        expect(stored.argumentsJson).toBe(argumentsJson)
        expect(stored.argumentsTruncated).toBe(argumentsTruncated)
      }),
      { numRuns: 200 },
    )
  })
})
