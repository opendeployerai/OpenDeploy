/**
 * Per-MCP_Session limiter (R20).
 *
 * - At most 4 concurrent tool calls, not counting `wait_for_job` (R20.1).
 * - At most 2 concurrent `wait_for_job` calls, on their own counter (R20.2).
 * - At most 30 accepted mutating calls in any 60 s window, kept as a sliding
 *   window log of accepted timestamps (R20.3).
 *
 * Refusals carry `retryAfterSeconds` (R20.5), which the dispatch pipeline maps
 * to `rate_limited`. The HTTP session cap (8) lives in `HttpSessions.handle`.
 * The existing per-target (`target_busy`) and per-project (Project_Lock)
 * limits are not re-implemented here (R20.6).
 *
 * State is in memory: one limiter per MCP_Session, and a session lives in one
 * process.
 */

export const LIMITS = {
  concurrentCalls: 4,
  concurrentWaits: 2,
  mutatingPerMinute: 30,
  httpSessions: 8,
} as const

export const WINDOW_MS = 60_000

export type LimitKind = 'calls' | 'waits' | 'mutations'

export interface LimiterTool {
  name: string
  mutating: boolean
  isWait: boolean
}

export type AcquireResult =
  | { ok: true; release(): void }
  | { ok: false; limit: LimitKind; retryAfterSeconds: number }

export interface SessionLimiter {
  /** Takes a slot or refuses. `release` must be called in a finally block. */
  acquire(tool: LimiterTool): AcquireResult
}

/** Concurrency refusals ask the client to retry after one second. */
const CONCURRENCY_RETRY_SECONDS = 1

export function createSessionLimiter(deps: { now(): number }): SessionLimiter {
  let calls = 0
  let waits = 0
  /** Timestamps of accepted mutating calls, oldest first. */
  const log: number[] = []

  /**
   * Drops entries outside the window `(now - WINDOW_MS, now]`. An entry made
   * exactly `WINDOW_MS` ago no longer counts, so `retryAfterSeconds` is
   * always at least 1 and a retry after that many seconds finds room.
   */
  function prune(now: number): void {
    while (log.length > 0 && log[0] <= now - WINDOW_MS) log.shift()
  }

  return {
    acquire(tool) {
      // Check every limit before taking anything, so a refusal changes no state.
      if (tool.isWait) {
        if (waits >= LIMITS.concurrentWaits) {
          return { ok: false, limit: 'waits', retryAfterSeconds: CONCURRENCY_RETRY_SECONDS }
        }
      } else if (calls >= LIMITS.concurrentCalls) {
        return { ok: false, limit: 'calls', retryAfterSeconds: CONCURRENCY_RETRY_SECONDS }
      }

      const now = deps.now()
      if (tool.mutating) {
        prune(now)
        if (log.length >= LIMITS.mutatingPerMinute) {
          const oldest = log[0]
          return {
            ok: false,
            limit: 'mutations',
            retryAfterSeconds: Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000)),
          }
        }
        log.push(now)
      }

      if (tool.isWait) waits += 1
      else calls += 1

      let released = false
      return {
        ok: true,
        release() {
          // Idempotent: a second release must not free another call's slot.
          if (released) return
          released = true
          if (tool.isWait) waits -= 1
          else calls -= 1
        },
      }
    },
  }
}
