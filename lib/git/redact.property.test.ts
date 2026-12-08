import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { REDACTED } from '@/lib/salesforce/redact'
import { redactGitText, redactRemoteUrl } from './redact'

// Feature: local-projects-and-version-control, Property 13
// Credentials are redacted from URLs and output.
// **Validates: Requirements 8.7**

/**
 * Each generated segment carries its input text, the exact text
 * `redactGitText` must produce for it, and the credential substrings that must
 * not survive.
 *
 * Benign text and hosts/paths use lowercase letters only, while credentials are
 * uppercase letters and digits of at least 8 characters, so a credential can
 * never appear in the expected output by accident.
 */
interface Segment {
  input: string
  expected: string
  secrets: string[]
}

const RUNS = 200

const benignText = fc.stringMatching(/^[a-z ]{0,12}$/)
const cred = (min: number, max: number) => fc.stringMatching(new RegExp(`^[A-Z0-9]{${min},${max}}$`))
const word = fc.stringMatching(/^[a-z]{1,8}$/)

const scheme = fc.mixedCase(fc.constantFrom('https', 'http', 'ssh', 'git+ssh', 'git'))

/** user, user:token, or user:pa@ss (an unencoded '@' inside the password). */
const userinfo = fc.oneof(
  cred(8, 12).map((user) => ({ text: user, secrets: [user] })),
  fc.tuple(cred(8, 12), cred(16, 30)).map(([user, token]) => ({
    text: `${user}:${token}`,
    secrets: [user, token],
  })),
  fc.tuple(cred(8, 12), cred(8, 15), cred(8, 15)).map(([user, a, b]) => ({
    text: `${user}:${a}@${b}`,
    secrets: [user, a, b, `${a}@${b}`],
  })),
)

/** host, optional port, path, optional query and fragment. */
const hostAndPath = fc
  .tuple(
    word,
    fc.constantFrom('com', 'org', 'io'),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
    fc.array(word, { minLength: 1, maxLength: 3 }),
    fc.option(word, { nil: undefined }),
    fc.option(word, { nil: undefined }),
  )
  .map(([host, tld, port, segs, query, frag]) =>
    `${host}.${tld}${port ? `:${port}` : ''}/${segs.join('/')}.git` +
    (query ? `?q=${query}` : '') +
    (frag ? `#${frag}` : ''),
  )

const credentialUrl: fc.Arbitrary<Segment> = fc
  .tuple(scheme, userinfo, hostAndPath)
  .map(([s, info, rest]) => ({
    input: `${s}://${info.text}@${rest}`,
    expected: `${s}://${REDACTED}@${rest}`,
    secrets: info.secrets,
  }))

/** A URL with no userinfo is left unchanged. */
const plainUrl: fc.Arbitrary<Segment> = fc
  .tuple(scheme, hostAndPath)
  .map(([s, rest]) => ({ input: `${s}://${rest}`, expected: `${s}://${rest}`, secrets: [] }))

/** `force://<client>:<secret>:<token>@<instance>` is fully replaced. */
const sfdxAuthUrl: fc.Arbitrary<Segment> = fc
  .tuple(cred(8, 12), cred(16, 30), cred(16, 30), word)
  .map(([client, secret, refresh, host]) => ({
    input: `force://${client}:${secret}:${refresh}@${host}.my.salesforce.com`,
    expected: REDACTED,
    secrets: [client, secret, refresh],
  }))

/** `00D` + 12–15 characters + `!` + 40 or more token characters. */
const sessionId: fc.Arbitrary<Segment> = fc
  .tuple(fc.stringMatching(/^[A-Z0-9]{12,15}$/), fc.stringMatching(/^[A-Za-z0-9._-]{40,60}$/))
  .map(([org, tail]) => ({ input: `00D${org}!${tail}`, expected: REDACTED, secrets: [tail] }))

/** Benign text and secret-bearing items joined by single spaces. */
const document = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: credentialUrl },
      { weight: 1, arbitrary: plainUrl },
      { weight: 1, arbitrary: sfdxAuthUrl },
      { weight: 1, arbitrary: sessionId },
    ),
    { minLength: 1, maxLength: 5 },
  )
  .chain((items) =>
    fc.array(benignText, { minLength: items.length + 1, maxLength: items.length + 1 }).map((texts) => {
      const input: string[] = [texts[0]]
      const expected: string[] = [texts[0]]
      items.forEach((item, i) => {
        input.push(` ${item.input} `, texts[i + 1])
        expected.push(` ${item.expected} `, texts[i + 1])
      })
      return {
        input: input.join(''),
        expected: expected.join(''),
        secrets: items.flatMap((i) => i.secrets),
      }
    }),
  )

/** Arbitrary text biased toward URL-ish characters, to probe idempotence. */
const urlishText = fc
  .array(
    fc.oneof(
      fc.constantFrom('://', '@', ':', '/', '?', '#', ' ', '"', '`', 'force://', 'https://', '00D', '!'),
      fc.string({ maxLength: 6 }),
    ),
    { maxLength: 20 },
  )
  .map((parts) => parts.join(''))

describe('Property 13: credentials are redacted from URLs and output', () => {
  it('redactGitText replaces every userinfo and SFDX secret and keeps scheme, host, and path', () => {
    fc.assert(
      fc.property(document, ({ input, expected, secrets }) => {
        const out = redactGitText(input)
        expect(out).toBe(expected)
        for (const secret of secrets) expect(out).not.toContain(secret)
      }),
      { numRuns: RUNS },
    )
  })

  it('redactRemoteUrl removes the credential from a single Remote URL', () => {
    fc.assert(
      fc.property(credentialUrl, ({ input, expected, secrets }) => {
        const out = redactRemoteUrl(input)
        expect(out).toBe(expected)
        for (const secret of secrets) expect(out).not.toContain(secret)
      }),
      { numRuns: RUNS },
    )
  })

  it('redactRemoteUrl is idempotent', () => {
    fc.assert(
      fc.property(fc.oneof(credentialUrl.map((s) => s.input), plainUrl.map((s) => s.input), urlishText), (u) => {
        const once = redactRemoteUrl(u)
        expect(redactRemoteUrl(once)).toBe(once)
      }),
      { numRuns: RUNS },
    )
  })

  it('leaves the SCP form git@host:org/repo intact', () => {
    fc.assert(
      fc.property(word, word, word, (host, org, repo) => {
        const scp = `git@${host}.com:${org}/${repo}.git`
        expect(redactGitText(scp)).toBe(scp)
      }),
      { numRuns: RUNS },
    )
  })
})
