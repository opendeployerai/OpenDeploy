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
const URL_USERINFO = /([a-z][a-z0-9+.\-]*:\/\/)[^\s\/?#"'<>`]+@/gi

function redactUserinfo(text: string): string {
  return text.replace(URL_USERINFO, `$1${REDACTED}@`)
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
