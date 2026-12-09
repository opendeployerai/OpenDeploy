/**
 * Secret removal for Git output and Remote URLs (R8.7, R17.6).
 *
 * Git prints remote URLs verbatim, including any credentials embedded in the
 * userinfo (`https://user:token@host/repo`). The Salesforce `redactText` only
 * knows SFDX auth URLs and session ids, so this module replaces URL userinfo
 * first and then applies the shared patterns.
 */

import { REDACTED, redactText } from '@/lib/salesforce/redact'

/**
 * `scheme://userinfo@` where userinfo stops at the authority end (`/`, `?`,
 * `#`), whitespace, or a quote. The userinfo match is greedy, so an unencoded
 * `@` inside a password is covered up to the last `@` of the authority.
 * The SCP form `git@host:org/repo` has no `://` and carries no secret, so it
 * is left intact.
 */
//
// This is the language of `/([a-z][a-z0-9+.\-]*:\/\/)[^\s\/?#"'<>`]+@/gi`
// with `$1[redacted]@` as replacement, but matched in linear time. That regex
// retries the scheme from every letter of a long unbroken run, which is
// quadratic. Here scanning is anchored to literal `://` occurrences instead:
// the scheme is the maximal run of scheme characters ending at the `:`,
// starting at its first letter (the leftmost start the regex would find),
// and the userinfo runs from after `://` to the last `@` before a stop
// character. Scheme runs never contain `:` and userinfo runs never contain
// `/`, so each character is visited a bounded number of times.

const SCHEME_CHAR = /[a-z0-9+.\-]/i
const LETTER = /[a-z]/i
/** The userinfo run (it may contain `@`): everything up to a stop character. */
const USERINFO_RUN = /[^\s\/?#"'<>`]*/y

function redactUserinfo(text: string): string {
  let out = ''
  let copied = 0
  let colon = text.indexOf('://')
  while (colon !== -1) {
    let runStart = colon
    while (runStart > copied && SCHEME_CHAR.test(text[runStart - 1])) runStart -= 1
    let schemeStart = runStart
    while (schemeStart < colon && !LETTER.test(text[schemeStart])) schemeStart += 1

    const userStart = colon + 3
    USERINFO_RUN.lastIndex = userStart
    const run = USERINFO_RUN.exec(text)?.[0] ?? ''
    const at = run.lastIndexOf('@')

    if (schemeStart < colon && at > 0) {
      out += `${text.slice(copied, userStart)}${REDACTED}@`
      copied = userStart + at + 1
      colon = text.indexOf('://', copied)
    } else {
      colon = text.indexOf('://', colon + 1)
    }
  }
  return copied === 0 ? text : out + text.slice(copied)
}

/**
 * Replaces the userinfo of any URL (`scheme://user:token@host/...` →
 * `scheme://[redacted]@host/...`) in text, then applies the shared
 * `redactText` for SFDX auth URLs and session ids. Used for all git
 * stdout/stderr and before any Remote URL is stored or logged.
 */
export function redactGitText(text: string): string {
  return redactText(redactUserinfo(text))
}

/** Redacts the userinfo of a single Remote URL for storage/display (R8.7). Idempotent. */
export function redactRemoteUrl(url: string): string {
  return redactGitText(url)
}
