import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { REDACTED, isSecretKey, redact, redactText } from './redact'

// Feature: salesforce-cli-integration, Property 7
// Redaction removes every secret and keeps everything else.
// **Validates: Requirements 4.7, 12.6**

/**
 * Each generated node carries the input, the value `redact` must produce, and
 * the secret strings that must not appear anywhere in the serialized output.
 *
 * Benign text uses lowercase letters and spaces only (at most 10 characters),
 * and numbers stay small. Secrets are at least 16 characters and contain
 * uppercase letters or digits, so a secret can never appear inside benign
 * output by accident.
 */
interface Node {
  input: unknown
  expected: unknown
  secrets: string[]
}

const SECRET_NAMES = ['accessToken', 'refreshToken', 'sfdxAuthUrl', 'password', 'clientSecret', 'authCode']

const benignText = fc.stringMatching(/^[a-z ]{0,10}$/)
const benignKey = fc.stringMatching(/^[a-z]{1,8}$/).filter((k) => !isSecretKey(k))
const secretKey = fc.mixedCase(fc.constantFrom(...SECRET_NAMES))
const token = (min: number, max: number) =>
  fc.stringMatching(new RegExp(`^[A-Z0-9]{${min},${max}}$`))

const benignLeaf: fc.Arbitrary<Node> = fc
  .oneof(benignText, fc.integer({ min: -1000, max: 1000 }), fc.boolean(), fc.constant(null))
  .map((v) => ({ input: v, expected: v, secrets: [] }))

/** `force://<client>:<secret>:<token>@<instance>` */
const authUrl = fc
  .tuple(token(4, 12), token(16, 30), token(16, 30), fc.stringMatching(/^[a-z]{1,8}$/))
  .map(([client, secret, refresh, host]) => ({
    text: `force://${client}:${secret}:${refresh}@${host}.my.salesforce.com`,
    parts: [secret, refresh],
  }))

/** `00D` + 12–15 characters + `!` + 40 or more token characters. */
const sessionId = fc
  .tuple(
    fc.stringMatching(/^[A-Za-z0-9]{12,15}$/),
    fc.stringMatching(/^[A-Za-z0-9._-]{40,60}$/),
  )
  .map(([org, tail]) => ({ text: `00D${org}!${tail}`, parts: [tail] }))

/** A string value with an auth URL or session id embedded between benign text. */
const embeddedSecret: fc.Arbitrary<Node> = fc
  .tuple(benignText, fc.oneof(authUrl, sessionId), benignText)
  .map(([before, secret, after]) => ({
    input: `${before} ${secret.text} ${after}`,
    expected: `${before} ${REDACTED} ${after}`,
    secrets: [secret.text, ...secret.parts],
  }))

const { node } = fc.letrec<{ node: Node; leaf: Node; array: Node; object: Node }>((tie) => ({
  leaf: fc.oneof(benignLeaf, embeddedSecret),
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    tie('leaf'),
    tie('array'),
    tie('object'),
  ),
  array: fc.array(tie('node'), { maxLength: 4 }).map((items) => ({
    input: items.map((i) => i.input),
    expected: items.map((i) => i.expected),
    secrets: items.flatMap((i) => i.secrets),
  })),
  object: fc
    .uniqueArray(
      fc.oneof(
        // A non-secret property: its value is redacted recursively.
        fc.tuple(benignKey, tie('node')).map(([key, child]) => ({
          key,
          input: child.input,
          expected: child.expected,
          secrets: child.secrets,
        })),
        // A secret-named property: the whole value, whatever it is, becomes REDACTED.
        fc
          .tuple(secretKey, fc.oneof(token(16, 30).map((s) => ({ input: s, secrets: [s] })), tie('node')))
          .map(([key, child]) => ({
            key,
            input: child.input,
            expected: REDACTED as unknown,
            secrets: child.secrets,
          })),
      ),
      { maxLength: 5, selector: (e) => e.key },
    )
    .map((entries) => ({
      input: Object.fromEntries(entries.map((e) => [e.key, e.input])),
      expected: Object.fromEntries(entries.map((e) => [e.key, e.expected])),
      secrets: entries.flatMap((e) => e.secrets),
    })),
}))

describe('Property 7: redaction removes every secret and keeps everything else', () => {
  it('redact(value) contains no secret and keeps every non-secret path', () => {
    fc.assert(
      fc.property(node, ({ input, expected, secrets }) => {
        const out = redact(input)
        const serialized = JSON.stringify(out)
        for (const secret of secrets) {
          expect(serialized).not.toContain(secret)
        }
        expect(out).toEqual(expected)
      }),
      { numRuns: 200 },
    )
  })
})

// Feature: org-lifecycle-management, Property 8
// No secrets leave the server: login and `org open` output, once redacted,
// contains no access token, refresh token, SFDX auth URL, or frontdoor
// `sid` / `otp` / `startURL` value, and redacting twice equals redacting once.
// **Validates: Requirements 1.15, 5.7**

/** A generated secret: the text placed in CLI output and the substrings that must vanish. */
interface Secret {
  text: string
  parts: string[]
}

const host = fc.stringMatching(/^[a-z]{1,8}$/)

/** Frontdoor URL with sid, otp and optional startURL in any order, `&` or `&amp;` separated. */
const frontdoorUrl: fc.Arbitrary<Secret> = fc
  .tuple(
    host,
    fc.constantFrom('/secur/frontdoor.jsp', '/frontdoor.jsp'),
    sessionId,
    token(16, 30),
    fc.option(token(16, 30), { nil: undefined }),
    fc.constantFrom('&', '&amp;'),
  )
  .chain(([h, path, sid, otp, start, sep]) => {
    const params = [`sid=${sid.text}`, `otp=${otp}`]
    if (start !== undefined) params.push(`startURL=%2F${start}`)
    return fc.shuffledSubarray(params, { minLength: params.length }).map((ordered) => ({
      text: `https://${h}.my.salesforce.com${path}?${ordered.join(sep)}`,
      parts: [sid.text, ...sid.parts, otp, ...(start === undefined ? [] : [start])],
    }))
  })

/** CLI JSON output from `sf org login web` / `sf org display --verbose` / `sf org open --json`. */
const cliOutput = fc
  .tuple(
    fc.stringMatching(/^[a-z]{1,8}@[a-z]{1,8}\.com$/),
    sessionId,
    token(16, 30),
    authUrl,
    frontdoorUrl,
    benignText,
  )
  .map(([username, access, refresh, auth, front, note]) => {
    const result = {
      username,
      accessToken: access.text,
      refreshToken: refresh,
      sfdxAuthUrl: auth.text,
      url: front.text,
      note: `${note} ${access.text} ${front.text} ${auth.text}`,
    }
    const stdout = JSON.stringify({ status: 0, result })
    // Refresh tokens have no recognizable shape, so they are removed by key
    // name only (parsed JSON). Raw text secrets are the pattern-shaped ones.
    const textSecrets = [access.text, ...access.parts, ...auth.parts, auth.text, ...front.parts]
    return { stdout, username, textSecrets, allSecrets: [...textSecrets, refresh] }
  })

describe('Property 8: no secrets leave the server', () => {
  it('redacted CLI output contains no secret and redaction is idempotent', () => {
    fc.assert(
      fc.property(cliOutput, ({ stdout, username, textSecrets, allSecrets }) => {
        const text = redactText(stdout)
        for (const secret of textSecrets) expect(text).not.toContain(secret)
        expect(redactText(text)).toBe(text)

        const parsed = redact(JSON.parse(stdout))
        const serialized = JSON.stringify(parsed)
        for (const secret of allSecrets) expect(serialized).not.toContain(secret)
        expect(redact(parsed)).toEqual(parsed)
        // Non-secret data survives.
        expect(serialized).toContain(username)
        expect(serialized).toContain('frontdoor.jsp')
      }),
      { numRuns: 200 },
    )
  })
})
