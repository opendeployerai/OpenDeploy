// Feature: mcp-server, Property 33: Redaction removes every secret from every output channel
// **Validates: Requirements 19.4, 19.5, 21.4**
//
// `redactResult` is the one function every output channel (tool results,
// resource contents, prompt text, progress and elicitation messages, audit
// entries) passes through, so the property is checked on it directly.
// Random nested values (arrays, plain objects, Error objects) carry planted
// secrets in string values and object keys: MCP_Tokens, bearer headers, SFDX
// auth URLs, session ids, and Remote URLs with userinfo. Values under
// secret-named keys (varied case and `_`/`-` separators) carry marker strings
// that no text pattern matches, so only the key rule can remove them. No
// planted secret may appear in the redacted output, a second pass changes
// nothing, and the input is left untouched.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isMcpSecretKey, redactResult } from './redact'

// ---------------------------------------------------------------------------
// Planted secrets: the text placed in a string, and the substrings that must
// not survive redaction.
// ---------------------------------------------------------------------------

interface Planted {
  text: string
  secrets: string[]
}

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const B64URL = `${ALNUM}_-`

const charsFrom = (alphabet: string, minLength: number, maxLength: number) =>
  fc
    .array(fc.constantFrom(...alphabet.split('')), { minLength, maxLength })
    .map((cs) => cs.join(''))

/** Distinctive secret material: long enough never to collide with filler. */
const secretChars = (min = 16, max = 32) => charsFrom(ALNUM, min, max)

const randomCase = (word: string) =>
  fc
    .array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((flags) =>
      word
        .split('')
        .map((c, i) => (flags[i] ? c.toUpperCase() : c.toLowerCase()))
        .join(''),
    )

const mcpToken: fc.Arbitrary<Planted> = charsFrom(B64URL, 43, 43).map((body) => ({
  text: `odmcp_${body}`,
  secrets: [`odmcp_${body}`, body],
}))

const bearerHeader: fc.Arbitrary<Planted> = fc
  .record({
    name: randomCase('authorization'),
    scheme: randomCase('bearer'),
    gap1: fc.constantFrom('', ' ', '  ', '\t'),
    gap2: fc.constantFrom(' ', '  ', '\t'),
    token: fc.oneof(
      secretChars(20, 48),
      charsFrom(B64URL, 43, 43).map((b) => `odmcp_${b}`),
    ),
  })
  .map(({ name, scheme, gap1, gap2, token }) => ({
    text: `${name}:${gap1}${scheme}${gap2}${token}`,
    secrets: [token],
  }))

const sfdxAuthUrl: fc.Arbitrary<Planted> = fc
  .record({
    client: secretChars(),
    clientSecret: secretChars(),
    refresh: secretChars(24, 64),
    instance: fc.constantFrom('acme.my.salesforce.com', 'login.salesforce.com', 'test.sandbox.my.salesforce.com'),
  })
  .map(({ client, clientSecret, refresh, instance }) => ({
    text: `force://${client}:${clientSecret}:${refresh}@${instance}`,
    secrets: [client, clientSecret, refresh],
  }))

const sessionId: fc.Arbitrary<Planted> = fc
  .record({ org: charsFrom(ALNUM, 12, 15), body: secretChars(40, 80) })
  .map(({ org, body }) => ({
    text: `00D${org}!${body}`,
    secrets: [`00D${org}!${body}`, body],
  }))

const remoteUrl: fc.Arbitrary<Planted> = fc
  .record({
    scheme: fc.constantFrom('https', 'http', 'ssh', 'git+ssh', 'HTTPS'),
    user: secretChars(),
    pass: fc.option(secretChars(), { nil: undefined }),
    host: fc.constantFrom('github.com', 'gitlab.example.com', 'dev.azure.com:443'),
    repo: fc.constantFrom('/acme/app.git', '/org/repo', '', '?ref=main', '#frag'),
  })
  .map(({ scheme, user, pass, host, repo }) => ({
    text: `${scheme}://${user}${pass === undefined ? '' : `:${pass}`}@${host}${repo}`,
    secrets: pass === undefined ? [user] : [user, pass],
  }))

const planted: fc.Arbitrary<Planted> = fc.oneof(mcpToken, bearerHeader, sfdxAuthUrl, sessionId, remoteUrl)

/** Ordinary surrounding text: no `@`, no quotes, so it cannot hide a secret. */
const filler = charsFrom(`${ALNUM}    \n.,;:=()[]{}-_/`, 0, 12)

/** A string made of filler and zero or more planted secrets. */
const text: fc.Arbitrary<Planted> = fc
  .tuple(filler, fc.array(fc.tuple(planted, filler), { maxLength: 3 }))
  .map(([head, rest]) => ({
    text: head + rest.map(([p, f]) => p.text + f).join(''),
    secrets: rest.flatMap(([p]) => p.secrets),
  }))

// ---------------------------------------------------------------------------
// Secret-named keys and the values placed under them.
// ---------------------------------------------------------------------------

const SECRET_KEY_WORDS = [
  'accesstoken',
  'refreshtoken',
  'sfdxauthurl',
  'password',
  'authorization',
  'mcptoken',
  'token',
  'secret',
  'clientsecret',
] as const

/** A secret key name with random case and `_`/`-` inserted anywhere. */
const secretKeyName: fc.Arbitrary<string> = fc
  .constantFrom(...SECRET_KEY_WORDS)
  .chain((word) =>
    fc
      .tuple(
        randomCase(word),
        fc.array(fc.constantFrom('', '', '', '_', '-', '__'), {
          minLength: word.length + 1,
          maxLength: word.length + 1,
        }),
      )
      .map(([cased, seps]) => seps[0] + cased.split('').map((c, i) => c + seps[i + 1]).join('')),
  )

const marker = secretChars(20, 32).map((s) => `keyval${s}`)

/** Value under a secret key, of any shape; every marker in it must vanish. */
const secretValue: fc.Arbitrary<{ value: unknown; secrets: string[] }> = fc.oneof(
  marker.map((m) => ({ value: m, secrets: [m] })),
  marker.map((m) => ({ value: `Bearer ${m}`, secrets: [m] })),
  fc.array(marker, { minLength: 1, maxLength: 3 }).map((ms) => ({ value: ms, secrets: ms })),
  fc.tuple(marker, marker).map(([a, b]) => ({ value: { inner: a, deep: { list: [b] } }, secrets: [a, b] })),
)

const plainKey = charsFrom(`${ALNUM}_-`, 1, 10)
  .map((k) => `k${k}`)
  .filter((k) => !isMcpSecretKey(k))

// ---------------------------------------------------------------------------
// Value trees.
// ---------------------------------------------------------------------------

type Built = { value: unknown; secrets: string[] }

const combine = (parts: Built[]) => parts.flatMap((p) => p.secrets)

const tree = fc.letrec<{ node: Built; entry: Built & { key: string } }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    text.map((t) => ({ value: t.text, secrets: t.secrets })),
    fc.oneof(fc.integer(), fc.boolean(), fc.constant(null)).map((v) => ({ value: v, secrets: [] })),
    fc.array(tie('node'), { maxLength: 4 }).map((items) => ({
      value: items.map((i) => i.value),
      secrets: combine(items),
    })),
    fc.array(tie('entry'), { maxLength: 4 }).map((entries) => {
      const value: Record<string, unknown> = {}
      for (const e of entries) value[e.key] = e.value
      return { value, secrets: combine(entries) }
    }),
    fc.tuple(text, fc.option(tie('node'), { nil: undefined })).map(([message, extra]) => {
      const error = new Error(message.text) as Error & { detail?: unknown }
      if (extra !== undefined) error.detail = extra.value
      return { value: error, secrets: [...message.secrets, ...(extra?.secrets ?? [])] }
    }),
  ),
  entry: fc.oneof(
    fc.tuple(plainKey, tie('node')).map(([key, v]) => ({ key, ...v })),
    fc.tuple(secretKeyName, secretValue).map(([key, v]) => ({ key, ...v })),
    // A planted secret in the key itself, e.g. a map keyed by Remote URL.
    fc.tuple(text, tie('node')).map(([k, v]) => ({
      key: `key:${k.text}`,
      value: v.value,
      secrets: [...k.secrets, ...v.secrets],
    })),
  ),
})).node

/** Serializes a value including Error name, message, and own props. */
function snapshot(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) {
      return { __error: [v.name, v.message], ...Object.fromEntries(Object.entries(v)) }
    }
    return v
  })
}

describe('Property 33: Redaction removes every secret from every output channel', () => {
  it('removes every planted secret, is idempotent, and does not mutate its input', () => {
    fc.assert(
      fc.property(tree, ({ value, secrets }) => {
        const before = snapshot(value)

        const once = redactResult(value)
        const out = snapshot(once)
        for (const secret of secrets) {
          expect(out, `secret ${secret} survived redaction`).not.toContain(secret)
        }

        expect(redactResult(once)).toEqual(once)
        expect(snapshot(value)).toBe(before)
      }),
      { numRuns: 200 },
    )
  })
})
