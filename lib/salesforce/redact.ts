/**
 * Secret removal for Salesforce CLI output and anything derived from it
 * (Req 4.7, 12.6).
 *
 * `redact` deep-copies a value. Properties with a secret name are replaced
 * with REDACTED, and every string (values and keys) has SFDX auth URLs and
 * session ids replaced. `redactText` applies only the string patterns and is
 * meant for raw stdout and stderr.
 */

export const REDACTED = '[redacted]'

const SECRET_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'sfdxauthurl',
  'password',
  'clientsecret',
  'authcode',
])

/** `force://<client>:<secret>:<token>@<instance>` as printed by `sf org display --verbose`. */
const SFDX_AUTH_URL = /force:\/\/[^\s"'<>@]*@[^\s"'<>]+/gi

/**
 * Org id prefix `00D` + 12–15 characters, `!`, then 40 or more token
 * characters. The body stops where another session id begins, so two ids
 * written back to back are both matched.
 */
const SESSION_ID = /00D[A-Za-z0-9]{12,15}!(?:(?!00D[A-Za-z0-9]{12,15}!)[A-Za-z0-9._\-]){40,}/g

/** MCP_Token: `odmcp_` + base64url of 32 random bytes (43 characters), mcp-server R3.5. */
const MCP_TOKEN = /odmcp_[A-Za-z0-9_-]{43}/g

/**
 * A bearer credential, with or without its `Authorization:` header name,
 * mcp-server R3.5 and R19.5. The value is a run of non-whitespace that stops
 * where another `[Authorization:]Bearer<ws>` begins, so two headers written
 * back to back are both matched. A value that is already `[redacted]` is
 * left alone, which keeps `Bearer [redacted]` stable. Applied first, so the
 * session id and SFDX auth URL patterns cannot consume the header name and
 * leave the value behind.
 */
const BEARER =
  /(?:Authorization:\s*)?Bearer\s+(?!\[redacted\])(?:(?!(?:Authorization:\s*)?Bearer\s)\S)+/gi

const PATTERNS = [BEARER, SFDX_AUTH_URL, SESSION_ID, MCP_TOKEN] as const

/**
 * An http(s) URL that contains `frontdoor.jsp` (including
 * `secur/frontdoor.jsp`), as printed by `sf org open --json`
 * (org-lifecycle-management R1.15, R5.7).
 */
const FRONTDOOR_URL = /https?:\/\/[^\s"'<>]*frontdoor\.jsp[^\s"'<>]*/gi

/**
 * The value of a `sid`, `otp`, or `startURL` query parameter inside a
 * frontdoor URL. `;` is accepted as a separator so HTML-escaped `&amp;`
 * is covered. The value stops at the next parameter or fragment.
 */
const FRONTDOOR_PARAM = /([?&;](?:sid|otp|startURL)=)[^&#\s"'<>]*/gi

function redactFrontdoor(text: string): string {
  return text.replace(FRONTDOOR_URL, (url) => url.replace(FRONTDOOR_PARAM, `$1${REDACTED}`))
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase())
}

/**
 * Applies every pattern until the text stops changing, so the result is
 * idempotent even when one replacement exposes another match. Each
 * replacement removes at least one literal anchor (`Bearer`, `force://`,
 * `00D`, `odmcp_`) and adds none, so the loop terminates. Frontdoor query
 * values are replaced first and map `[redacted]` to itself, so they do not
 * keep the loop going.
 */
export function redactText(text: string): string {
  let current = text
  for (;;) {
    let next = redactFrontdoor(current)
    for (const pattern of PATTERNS) next = next.replace(pattern, REDACTED)
    if (next === current) return current
    current = next
  }
}

export function redact<T>(value: T): T
export function redact(value: unknown): unknown {
  return redactValue(value, new WeakMap())
}

function redactValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value

  const existing = seen.get(value)
  if (existing !== undefined) return existing

  if (Array.isArray(value)) {
    const out: unknown[] = []
    seen.set(value, out)
    for (const item of value) out.push(redactValue(item, seen))
    return out
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: redactText(value.name),
      message: redactText(value.message),
    }
    seen.set(value, out)
    copyProperties(value, out, seen)
    return out
  }

  if (!isPlainObject(value)) return value

  const out: Record<string, unknown> = {}
  seen.set(value, out)
  copyProperties(value, out, seen)
  return out
}

function copyProperties(
  source: object,
  target: Record<string, unknown>,
  seen: WeakMap<object, unknown>,
): void {
  for (const [key, child] of Object.entries(source)) {
    const safeKey = redactText(key)
    target[safeKey] = isSecretKey(key) ? REDACTED : redactValue(child, seen)
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
