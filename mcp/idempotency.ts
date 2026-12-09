// Idempotency_Key records and the IdempotencyGate (R18).
//
// `fingerprint` hashes a call so a repeated key can be told apart from a key
// reused with other arguments. `createIdempotencyGate` wraps a mutating tool's
// execution in `storage.idempotency.begin`: a new key runs the call, a finished
// key replays the stored result, a key with other arguments conflicts, and a
// key whose first call is still running is polled until that call finishes.

import { createHash } from 'node:crypto'
import type { Storage } from '../lib/storage/types'
import { toToolError, type ToolFailure } from './errors'
import { redactResult } from './redact'
import type { RelatedIds } from './tool'

/** A key is kept for 24 h; an older row counts as absent (R18). Defined with the storage rules. */
export { IDEMPOTENCY_TTL_MS } from '../lib/storage/agent-rules'
/** How long a repeated call waits for the first call with its key (R18.4). */
export const IDEMPOTENCY_IN_FLIGHT_WAIT_MS = 45_000
/** How often a waiting call reads the key's row again. */
export const IDEMPOTENCY_POLL_MS = 250
/** A `running` row older than this belongs to a caller that died; it is replaced. */
export { IDEMPOTENCY_STALE_RUNNING_MS } from '../lib/storage/agent-rules'
/** `details.reason` of the `rate_limited` refusal after the 45 s wait. */
export const IDEMPOTENT_CALL_IN_PROGRESS = 'idempotent_call_in_progress'

/** A successful tool result kept for replay. Errors are never stored. */
export type StoredToolResult = {
  isError: false
  /** Already redacted. */
  text: string
  /** Already redacted and capped. */
  structuredContent: Record<string, unknown>
  related?: RelatedIds
}

export type IdempotencyBegin =
  | { state: 'new' }
  | { state: 'replay'; result: StoredToolResult }
  | { state: 'conflict' }
  | { state: 'in_flight' }

export type IdempotencyRecord = {
  key: string
  toolName: string
  argsHash: string
  state: 'running' | 'done'
  result: StoredToolResult | null
  createdAt: string
  completedAt: string | null
}

// --- Fingerprint -------------------------------------------------------------

/**
 * JSON with object keys sorted at every level and `undefined` properties
 * dropped. Array order is kept, and an `undefined` array item becomes `null`,
 * as in `JSON.stringify`.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? 'null'
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString()
    if (typeof value === 'function' || typeof value === 'symbol') return undefined
    return value
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item) ?? null)
  if (value instanceof Date) return value.toISOString()
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const item = canonicalize((value as Record<string, unknown>)[key])
    if (item !== undefined) out[key] = item
  }
  return out
}

/**
 * sha256 hex of the canonical JSON of `{ tool, args }`. `args` is the parsed
 * input, so defaults are already applied; `idempotencyKey` is left out (R18.2).
 */
export function fingerprint(toolName: string, args: Record<string, unknown>): string {
  const { idempotencyKey: _key, ...rest } = args
  return createHash('sha256')
    .update(canonicalJson({ tool: toolName, args: rest }))
    .digest('hex')
}

// --- Gate --------------------------------------------------------------------

/**
 * What the wrapped execution produced. `success` carries the redacted, capped
 * result to store; `failure` is any refusal or error, which is never stored.
 * The production `awaiting_approval` response of `deploy` is a success.
 */
export type GateExecution<T> =
  | { outcome: 'success'; result: StoredToolResult; value: T }
  | { outcome: 'failure'; value: T }

export type GateOutcome<T> =
  /** The handler ran (no key, or a new key). */
  | { kind: 'executed'; value: T }
  /** A finished first call's stored result; the handler did not run (R18.2, R18.4). */
  | { kind: 'replayed'; result: StoredToolResult }
  /** `idempotency_conflict` (R18.3), or `rate_limited` after the 45 s wait (R18.4). */
  | { kind: 'refused'; error: ToolFailure }

export type IdempotencyGateDeps = {
  storage: Pick<Storage, 'idempotency'>
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Defaults to a `setTimeout` promise. */
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
  pollMs?: number
}

export type IdempotencyGate = {
  run<T>(
    toolName: string,
    args: Record<string, unknown>,
    key: string | undefined,
    execute: () => Promise<GateExecution<T>>,
  ): Promise<GateOutcome<T>>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createIdempotencyGate(deps: IdempotencyGateDeps): IdempotencyGate {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const waitMs = deps.waitMs ?? IDEMPOTENCY_IN_FLIGHT_WAIT_MS
  const pollMs = deps.pollMs ?? IDEMPOTENCY_POLL_MS
  const store = deps.storage.idempotency
  const iso = () => new Date(now()).toISOString()

  async function runFresh<T>(key: string, execute: () => Promise<GateExecution<T>>): Promise<GateOutcome<T>> {
    let execution: GateExecution<T>
    try {
      execution = await execute()
    } catch (error) {
      await releaseQuietly(key)
      throw error
    }
    if (execution.outcome !== 'success' || execution.result.isError !== false) {
      // A refusal has no effect, so a retry after fixing the cause runs again.
      await releaseQuietly(key)
      return { kind: 'executed', value: execution.value }
    }
    try {
      // Second line of defence: what is stored is always the redacted copy (R19.4).
      await store.complete(key, redactResult(execution.result), iso())
    } catch {
      // The work is done; a retry must not hang on a row that never completes.
      await releaseQuietly(key)
    }
    return { kind: 'executed', value: execution.value }
  }

  async function releaseQuietly(key: string): Promise<void> {
    try {
      await store.release(key)
    } catch {
      // A leftover `running` row is replaced after 120 s anyway.
    }
  }

  return {
    async run(toolName, args, key, execute) {
      if (key === undefined) return { kind: 'executed', value: (await execute()).value }
      const argsHash = fingerprint(toolName, args)
      const deadline = now() + waitMs
      for (;;) {
        // `begin` treats rows older than 24 h, and `running` rows older than
        // 120 s, as absent and starts over with `new`.
        const begin = await store.begin(key, toolName, argsHash, iso())
        switch (begin.state) {
          case 'new':
            return runFresh(key, execute)
          case 'replay':
            return { kind: 'replayed', result: begin.result }
          case 'conflict':
            return { kind: 'refused', error: toToolError({ from: 'idempotency', kind: 'conflict', key }) }
          case 'in_flight': {
            const remaining = deadline - now()
            if (remaining <= 0) return { kind: 'refused', error: inProgress(key) }
            await sleep(Math.min(pollMs, remaining))
          }
        }
      }
    },
  }
}

function inProgress(key: string): ToolFailure {
  const error = toToolError({ from: 'idempotency', kind: 'in_flight_timeout', key })
  return { ...error, details: { ...error.details, reason: IDEMPOTENT_CALL_IN_PROGRESS } }
}
