// Agent_Activity_Log (R23): the record types the Storage_Interface reads and
// writes, `truncateArguments` (R23.2, R3.5), the AuditWriter (R23.1, R23.7),
// and the retention sweep (R23.4, R23.6).

import type { AgentStorage } from '@/lib/storage/types'
import type { ToolCategory } from './access/levels'
import type { ErrorCode } from './errors'
import { IDEMPOTENCY_TTL_MS } from './idempotency'
import { redactResult } from './redact'

export type AuditOutcome = 'ok' | 'error' | 'denied' | 'replayed'
export type ApprovalEvent =
  | 'created'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'invalidated'
  | 'canceled'
  | 'failed_to_start'

export type NewAuditEntry = {
  kind: 'tool' | 'approval'
  /** ISO-8601, set by the writer. */
  at: string
  /** null for approvals decided in the UI. */
  transport: 'stdio' | 'http' | null
  sessionId: string | null
  clientName: string | null
  clientVersion: string | null
  /** kind 'tool'. */
  toolName: string | null
  category: ToolCategory | null
  approvalEvent: ApprovalEvent | null
  /** Who caused an approval event; 'system' for expiry and invalidation. */
  channel: 'ui' | 'mcp-elicitation' | 'agent' | 'system' | null
  outcome: AuditOutcome
  errorCode: ErrorCode | null
  /** Redacted, at most 4096 bytes of valid JSON. */
  argumentsJson: string
  argumentsTruncated: boolean
  durationMs: number | null
  environmentIds: string[]
  projectId: string | null
  deploymentId: string | null
  promotionId: string | null
  pipelineRunId: string | null
  storyId: string | null
  approvalId: string | null
  jobId: string | null
  /** Redacted, at most 500 characters. */
  summary: string
}

export type AuditEntry = NewAuditEntry & { id: number }

export type AuditFilter = {
  client?: string
  tool?: string
  outcome?: AuditOutcome
  since?: string
  until?: string
  relatedId?: string
  kind?: 'tool' | 'approval'
  cursor?: string
  limit: number
}

// --- Arguments (R23.2, R3.5) ---------------------------------------------------

/** The stored arguments are valid JSON of at most this many UTF-8 bytes. */
export const AUDIT_ARGUMENTS_MAX_BYTES = 4096
/** When shortening, a longer string keeps this many characters. */
export const AUDIT_STRING_MAX_CHARS = 256
/** When shortening, a longer array keeps this many items. */
export const AUDIT_ARRAY_MAX_ITEMS = 20
/** The `_truncated` fallback keeps at most this many bytes of the serialized text. */
export const AUDIT_PREVIEW_MAX_BYTES = 3500
/** The summary is cut to this many characters. */
export const AUDIT_SUMMARY_MAX_CHARS = 500

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const CIRCULAR = '[circular]'

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * A plain JSON tree with JSON.stringify's rules (toJSON, dropped undefined
 * and functions, null for non-finite numbers), plus bigint as a string and a
 * cycle as "[circular]", so serializing it never throws.
 */
function toJson(value: unknown, ancestors: object[]): Json | undefined {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : null
    case 'bigint':
      return value.toString()
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined
  }
  const object = value as object
  const toJSON = (object as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') {
    let converted: unknown
    try {
      converted = toJSON.call(object)
    } catch {
      return null
    }
    if (converted !== object) return toJson(converted, ancestors)
  }
  if (ancestors.includes(object)) return CIRCULAR
  ancestors.push(object)
  try {
    if (Array.isArray(object)) return object.map((item) => toJson(item, ancestors) ?? null)
    const out: { [key: string]: Json } = {}
    for (const [key, child] of Object.entries(object)) {
      const converted = toJson(child, ancestors)
      if (converted !== undefined) out[key] = converted
    }
    return out
  } finally {
    ancestors.pop()
  }
}

/** Cuts `text` to `max` UTF-16 units without splitting a surrogate pair. */
function prefix(text: string, max: number): string {
  const code = text.charCodeAt(max - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max
  return text.slice(0, end)
}

/** Strings over 256 characters and arrays over 20 items, shortened (R23.2). */
function shorten(value: Json): Json {
  if (typeof value === 'string') {
    if (value.length <= AUDIT_STRING_MAX_CHARS) return value
    return `${prefix(value, AUDIT_STRING_MAX_CHARS)}…(${value.length} chars)`
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, AUDIT_ARRAY_MAX_ITEMS).map(shorten)
    if (value.length > AUDIT_ARRAY_MAX_ITEMS) kept.push(`…(${value.length - AUDIT_ARRAY_MAX_ITEMS} more)`)
    return kept
  }
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: Json } = {}
    for (const [key, child] of Object.entries(value)) out[key] = shorten(child)
    return out
  }
  return value
}

const PREVIEW_ENVELOPE_BYTES = utf8Bytes(JSON.stringify({ _truncated: true, preview: '' }))

/**
 * `{"_truncated":true,"preview":...}` with the longest prefix of `text` that
 * is at most 3500 bytes and keeps the whole value within 4096 bytes once
 * escaped. Code points are never split.
 */
function previewEnvelope(text: string): string {
  const budget = AUDIT_ARGUMENTS_MAX_BYTES - PREVIEW_ENVELOPE_BYTES
  let rawBytes = 0
  let escapedBytes = 0
  let end = 0
  for (const char of text) {
    const raw = utf8Bytes(char)
    // JSON.stringify escapes quotes, backslashes, control characters, and lone surrogates.
    const escaped = utf8Bytes(JSON.stringify(char)) - 2
    if (rawBytes + raw > AUDIT_PREVIEW_MAX_BYTES || escapedBytes + escaped > budget) break
    rawBytes += raw
    escapedBytes += escaped
    end += char.length
  }
  return JSON.stringify({ _truncated: true, preview: text.slice(0, end) })
}

/**
 * The stored form of a call's arguments (R23.2). Deep `redactResult` first
 * (R3.5), then serialize. Above 4096 bytes: shorten long strings and arrays
 * and serialize again; still above: the `_truncated` preview. The result is
 * always valid JSON of at most 4096 bytes, and `argumentsTruncated` is true
 * when anything was cut. `undefined` arguments are stored as `{}`.
 */
export function truncateArguments(args: unknown): { argumentsJson: string; argumentsTruncated: boolean } {
  const tree = toJson(redactResult(args), []) ?? {}
  const full = JSON.stringify(tree)
  if (utf8Bytes(full) <= AUDIT_ARGUMENTS_MAX_BYTES) return { argumentsJson: full, argumentsTruncated: false }
  const short = JSON.stringify(shorten(tree))
  if (utf8Bytes(short) <= AUDIT_ARGUMENTS_MAX_BYTES) return { argumentsJson: short, argumentsTruncated: true }
  return { argumentsJson: previewEnvelope(short), argumentsTruncated: true }
}

/** Redacted and cut to 500 characters, never splitting a surrogate pair. */
export function auditSummary(text: string): string {
  const redacted = redactResult(text)
  if (redacted.length <= AUDIT_SUMMARY_MAX_CHARS) return redacted
  return `${prefix(redacted, AUDIT_SUMMARY_MAX_CHARS - 1)}…`
}

// --- Writer (R23.1, R23.7) -----------------------------------------------------

/** A failed append is reported on stderr at most once per this interval. */
export const AUDIT_ERROR_LOG_INTERVAL_MS = 60_000

/** An entry as handed to the writer; `at` defaults to the writer's clock. */
export type AuditWriteInput = Omit<NewAuditEntry, 'at'> & { at?: string }

export type AuditWriterDeps = {
  storage: Pick<AgentStorage, 'agentAudit'>
  /** Epoch milliseconds. */
  now?: () => number
  /** One line, without a trailing newline. */
  stderr?: (line: string) => void
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`)
}

function errorMessage(error: unknown): string {
  return redactResult(error instanceof Error ? error.message : String(error))
}

/**
 * Appends Agent_Activity_Log entries through the Storage_Interface. A failed
 * append never throws and never changes the tool result: it resolves to
 * `null` and is logged on stderr at most once per minute, with the count of
 * failures since the last line.
 */
export class AuditWriter {
  private readonly now: () => number
  private readonly stderr: (line: string) => void
  private lastLoggedAt: number | null = null
  private unlogged = 0

  constructor(private readonly deps: AuditWriterDeps) {
    this.now = deps.now ?? Date.now
    this.stderr = deps.stderr ?? defaultStderr
  }

  async append(input: AuditWriteInput): Promise<AuditEntry | null> {
    try {
      const entry: NewAuditEntry = {
        ...input,
        at: input.at ?? new Date(this.now()).toISOString(),
        summary: auditSummary(input.summary),
      }
      return await this.deps.storage.agentAudit.append(entry)
    } catch (error) {
      this.report(input, error)
      return null
    }
  }

  private report(input: AuditWriteInput, error: unknown): void {
    try {
      this.unlogged += 1
      const now = this.now()
      if (this.lastLoggedAt !== null && now - this.lastLoggedAt < AUDIT_ERROR_LOG_INTERVAL_MS) return
      const what = input.kind === 'tool' ? `tool ${input.toolName ?? '?'}` : `approval ${input.approvalEvent ?? '?'}`
      this.stderr(
        `[opendeploy] Agent_Activity_Log write failed (${this.unlogged} entr${this.unlogged === 1 ? 'y' : 'ies'} ` +
          `not recorded since the last report; latest: ${what}): ${errorMessage(error)}`,
      )
      this.lastLoggedAt = now
      this.unlogged = 0
    } catch {
      // Logging must not throw either.
    }
  }
}

// --- Retention (R23.4, R23.6) --------------------------------------------------

export const DAY_MS = 86_400_000
/** `agent_sessions` rows without a heartbeat for longer than this are removed (R24.6). */
export const AGENT_SESSION_STALE_MS = 30_000
/** `change_feed` rows last written more than this long ago are removed. */
export const CHANGE_FEED_RETENTION_MS = 7 * DAY_MS

export type RetentionStep = 'audit' | 'jobs' | 'approvals' | 'origins' | 'idempotency' | 'sessions' | 'changeFeed'

export type RetentionSweepResult = {
  /** Rows removed per step; 0 for a step that failed or was skipped. */
  removed: Record<RetentionStep, number>
  /** Steps that threw, or were skipped because the retention period could not be read. */
  failed: RetentionStep[]
}

export type AuditRetentionDeps = {
  storage: Pick<
    AgentStorage,
    'agentSettings' | 'agentAudit' | 'agentJobs' | 'approvals' | 'agentOrigins' | 'idempotency' | 'agentSessions' | 'changeFeed'
  >
  stderr?: (line: string) => void
}

/**
 * Deletes expired agent rows (R23.6). Run at process start and every 24 h in
 * the Web_App and the stdio process; deleting is idempotent, so no lease.
 *
 * With `cutoff = now - auditRetentionDays * 86_400_000`, rows with a time
 * strictly before the cutoff are removed from `agent_audit` (`at`), finished
 * `agent_jobs` (`finishedAt`), final `approvals` (`requestedAt`; never
 * `pending`), and orphaned `agent_origins` (`createdAt`). Idempotency keys
 * older than 24 h and sessions stale for 30 s are removed as well.
 *
 * `change_feed` has no timestamp, only a sequence number. The sweep keeps
 * (time, currentSeq) checkpoints in memory and, once a checkpoint is older
 * than 7 days, removes the rows with a smaller seq: those were last written
 * before that checkpoint. The newest row is never below a checkpoint, so the
 * sequence never goes back. A process younger than 7 days removes nothing.
 *
 * One failing step does not stop the others; failures go to stderr. `run`
 * never throws.
 */
export class AuditRetentionSweep {
  private readonly stderr: (line: string) => void
  /** Ascending by time. */
  private checkpoints: { at: number; seq: number }[] = []

  constructor(private readonly deps: AuditRetentionDeps) {
    this.stderr = deps.stderr ?? defaultStderr
  }

  async run(now: number): Promise<RetentionSweepResult> {
    const { storage } = this.deps
    const result: RetentionSweepResult = {
      removed: { audit: 0, jobs: 0, approvals: 0, origins: 0, idempotency: 0, sessions: 0, changeFeed: 0 },
      failed: [],
    }
    const step = async (name: RetentionStep, fn: () => Promise<number>) => {
      try {
        result.removed[name] = await fn()
      } catch (error) {
        result.failed.push(name)
        this.log(`retention sweep step ${name} failed: ${errorMessage(error)}`)
      }
    }

    let days: number | null = null
    try {
      days = (await storage.agentSettings.get()).auditRetentionDays
    } catch (error) {
      this.log(`retention sweep could not read the retention period: ${errorMessage(error)}`)
    }
    if (days === null) {
      result.failed.push('audit', 'jobs', 'approvals', 'origins')
    } else {
      const cutoff = new Date(now - days * DAY_MS).toISOString()
      await step('audit', () => storage.agentAudit.purgeOlderThan(cutoff))
      await step('jobs', () => storage.agentJobs.purgeFinishedOlderThan(cutoff))
      await step('approvals', () => storage.approvals.purgeTerminalOlderThan(cutoff))
      await step('origins', () => storage.agentOrigins.purgeOrphansOlderThan(cutoff))
    }
    await step('idempotency', () =>
      storage.idempotency.purgeOlderThan(new Date(now - IDEMPOTENCY_TTL_MS).toISOString()),
    )
    await step('sessions', () => storage.agentSessions.purgeStale(now, AGENT_SESSION_STALE_MS))
    await step('changeFeed', () => this.purgeFeed(now))
    return result
  }

  private async purgeFeed(now: number): Promise<number> {
    const { changeFeed } = this.deps.storage
    const seq = await changeFeed.currentSeq()
    const cutoff = now - CHANGE_FEED_RETENTION_MS
    // The newest checkpoint strictly older than the cutoff.
    let index = -1
    for (let i = 0; i < this.checkpoints.length; i += 1) {
      if (this.checkpoints[i].at < cutoff) index = i
    }
    let removed = 0
    if (index >= 0) {
      removed = await changeFeed.purgeOlderThan(this.checkpoints[index].seq)
      // Older checkpoints are no longer needed; the chosen one is kept for the next run.
      this.checkpoints = this.checkpoints.slice(index)
    }
    this.checkpoints.push({ at: now, seq })
    return removed
  }

  private log(message: string): void {
    try {
      this.stderr(`[opendeploy] ${message}`)
    } catch {
      // Logging must not throw.
    }
  }
}
