/**
 * Redaction of everything the MCP_Server sends: tool results, resource
 * contents, prompt text, progress and elicitation messages (R3.5, R19.4,
 * R19.5).
 *
 * Every string goes through `redactGitText` (Remote URL userinfo, then the
 * shared `redactText` patterns: SFDX auth URLs, session ids, MCP_Tokens and
 * bearer headers). Values under a secret-named key are replaced with
 * `"[redacted]"` whatever their type. The walk returns a new value and never
 * mutates its input. It is idempotent: `redactResult(redactResult(x))` equals
 * `redactResult(x)`.
 */

import { redactGitText } from '@/lib/git/redact'
import { REDACTED } from '@/lib/salesforce/redact'

/** Normalized secret key names: lower case with `_` and `-` removed. */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  'accesstoken',
  'refreshtoken',
  'sfdxauthurl',
  'password',
  'authorization',
  'mcptoken',
  'token',
  'secret',
  'clientsecret',
])

/** True when `key`, compared case-insensitively and ignoring `_` and `-`, is in SECRET_KEYS. */
export function isMcpSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))
}

export function redactResult<T>(value: T): T
export function redactResult(value: unknown): unknown {
  return walk(value, new WeakMap())
}

function walk(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === 'string') return redactGitText(value)
  if (value === null || typeof value !== 'object') return value

  const existing = seen.get(value)
  if (existing !== undefined) return existing

  if (Array.isArray(value)) {
    const out: unknown[] = []
    seen.set(value, out)
    for (const item of value) out.push(walk(item, seen))
    return out
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: redactGitText(value.name),
      message: redactGitText(value.message),
    }
    seen.set(value, out)
    copyEntries(value, out, seen)
    return out
  }

  if (!isPlainObject(value)) return value

  const out: Record<string, unknown> = {}
  seen.set(value, out)
  copyEntries(value, out, seen)
  return out
}

function copyEntries(
  source: object,
  target: Record<string, unknown>,
  seen: WeakMap<object, unknown>,
): void {
  for (const [key, child] of Object.entries(source)) {
    target[redactGitText(key)] = isMcpSecretKey(key) ? REDACTED : walk(child, seen)
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
