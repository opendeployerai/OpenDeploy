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

/** Org id prefix `00D` + 12–15 characters, `!`, then 40 or more token characters. */
const SESSION_ID = /00D[A-Za-z0-9]{12,15}![A-Za-z0-9._\-]{40,}/g

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase())
}

export function redactText(text: string): string {
  return text.replace(SFDX_AUTH_URL, REDACTED).replace(SESSION_ID, REDACTED)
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
