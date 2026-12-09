import { describe, expect, it } from 'vitest'
import { redactGitText, redactRemoteUrl } from './redact'

const SESSION = '00D5g000004XyZaEAK!AQ0AQH1sT6nVc8c7m3bJqXyZ.abcdefghijklmnopqrstuvwxyz0123456789'
const AUTH_URL = 'force://PlatformCLI::5Aep861abc.def==@myorg.my.salesforce.com'

describe('redactGitText', () => {
  it('replaces https userinfo in git stderr', () => {
    const text = "fatal: unable to access 'https://alice:ghp_secret123@github.com/acme/repo.git/': 403"
    expect(redactGitText(text)).toBe(
      "fatal: unable to access 'https://[redacted]@github.com/acme/repo.git/': 403",
    )
  })

  it('replaces a user-only ssh userinfo and every URL in the text', () => {
    const text = 'From ssh://deploy@git.example.com/r\n * branch main -> https://tok@host.io/x'
    expect(redactGitText(text)).toBe(
      'From ssh://[redacted]@git.example.com/r\n * branch main -> https://[redacted]@host.io/x',
    )
  })

  it('covers an unencoded @ inside the password', () => {
    const out = redactGitText('https://bob:p@ss@host.com/repo')
    expect(out).toBe('https://[redacted]@host.com/repo')
    expect(out).not.toContain('ss@')
  })

  it('also removes SFDX auth URLs and session ids', () => {
    const out = redactGitText(`auth ${AUTH_URL} sid ${SESSION}`)
    expect(out).toBe('auth [redacted] sid [redacted]')
  })

  it('leaves URLs without userinfo, SCP remotes, and emails alone', () => {
    const text =
      'https://github.com/acme/repo.git?a=b@c git@github.com:acme/repo.git Author: Me <me@example.com>'
    expect(redactGitText(text)).toBe(text)
  })
})

describe('redactRemoteUrl', () => {
  it('redacts the userinfo and keeps scheme, host, and path', () => {
    expect(redactRemoteUrl('https://user:token@dev.azure.com/org/_git/repo')).toBe(
      'https://[redacted]@dev.azure.com/org/_git/repo',
    )
  })

  it('is idempotent', () => {
    const once = redactRemoteUrl('https://user:token@host/repo')
    expect(redactRemoteUrl(once)).toBe(once)
  })

  it('returns a credential-free URL unchanged', () => {
    expect(redactRemoteUrl('git@github.com:acme/repo.git')).toBe('git@github.com:acme/repo.git')
  })
})

describe('URL userinfo matching cost', () => {
  // The previous regex restarted the scheme scan at every letter, so a long
  // unbroken run took quadratic time (about 400 ms for 18,000 characters).
  it('redacts 100,000 unbroken characters well under 100 ms', () => {
    const inputs = ['abcdefghij'.repeat(10_000), `${'a'.repeat(50_000)}://${'b'.repeat(49_997)}`, 'a://'.repeat(25_000)]
    for (const text of inputs) {
      const started = performance.now()
      expect(redactGitText(text)).toBe(text)
      expect(performance.now() - started).toBeLessThan(100)
    }
  })
})
