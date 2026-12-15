// The dispatch pipeline every `tools/call` goes through (R6.2, R6.3, R10.3,
// R10.4, R10.11, R17.1, R17.5, R17.6, R19.4, R23.1, R27.2).
//
// `dispatch(tool, rawArgs, extra)` runs nine stages in order:
//
// 1. Access gate: while Agent_Access is off, every tool except the two meta
//    tools is refused with `agent_access_off` and the settings address. It
//    runs before validation, so a switched-off server confirms nothing about
//    its schemas (R6.2).
// 2. Validate: the input schema, with unknown top-level fields refused, gives
//    `invalid_input` naming the failing fields in `details.fields` (R10.4).
// 3. Authorize: `serviceAvailable` for `tool.needs` (R17.5), then
//    `loadTargetFacts` and `authorize` (R6). An unknown label, or one hidden
//    at level `off`, is `not_found` with the valid labels listed (R10.11).
// 4. Rate limit: the session limiter (R20). Before idempotency, so a refused
//    call leaves no `running` key, and a replay still counts as a call.
// 5. Idempotency, for tools whose readOnlyHint is false (R18).
// 6. Handler. A thrown error becomes `internal_error` through
//    `toToolError({ from: 'thrown' })` and the server keeps serving (R17.6).
// 7. Redact the summary and every string in `structuredContent` (R19.4).
// 8. Cap at 64 KB (R19.1), then check the output schema: a mismatch is a bug,
//    so it throws under tests and is logged to stderr otherwise.
// 9. Audit, in a `finally`, for every call: refusals, errors, replays, and
//    successes (R23.1).
//
// Settings and levels are read from storage on every call (R6.3). Only MCP
// calls reach this module; the in-app Deployment_Assistant never does (R27.2).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import type { OrgSourceMode, Storage } from '@/lib/storage/types'
import {
  authorize,
  type Denial,
  loadTargetFacts,
  type LoadTargetFactsDeps,
  META_TOOL_NAMES,
  type TargetFacts,
  type TargetLookupFailure,
} from './access/authorize'
import type { ToolCategory } from './access/levels'
import { addresses } from './addresses'
import { AuditWriter, type AuditOutcome, truncateArguments } from './audit'
import { serviceAvailable as defaultServiceAvailable } from './availability'
import { type ErrorSource, type InputIssue, toToolError, type ToolFailure } from './errors'
import { createIdempotencyGate, type IdempotencyGate, type StoredToolResult } from './idempotency'
import type { SessionLimiter } from './rate-limit'
import { redactResult } from './redact'
import { buildSummary, capResult, clipSummary } from './results'
import { WaitAborted } from './jobs/service'
import { getMcpServices, type McpServices } from './services'
import {
  type AnyToolDefinition,
  type ClientIdentity,
  type ElicitationPort,
  IDEMPOTENCY_KEY_FIELD,
  type RelatedIds,
  type ServiceArea,
  type TargetRef,
  type ToolContext,
} from './tool'

// --- Types -------------------------------------------------------------------

/** What one MCP_Session contributes to every call it makes. Built by the transport adapter. */
export type SessionContext = {
  id: string
  transport: 'stdio' | 'http'
  /** Self-reported at initialize; null before it. */
  client: ClientIdentity | null
  capabilities: ClientCapabilities | undefined
  /** One per MCP_Session (R20). */
  limiter: SessionLimiter
  elicit: ElicitationPort
}

/** A `notifications/progress` message, as the SDK's `extra.sendNotification` accepts it. */
export type ProgressNotification = {
  method: 'notifications/progress'
  params: { progressToken: string | number; progress: number; total?: number; message?: string }
}

/** The per-request part of a call, taken from the SDK handler's `extra`. */
export type DispatchExtra = {
  session: SessionContext
  /** The SDK's request signal; aborted when the client cancels or disconnects. */
  signal?: AbortSignal
  /** `_meta.progressToken` of the request, when the client sent one. */
  progressToken?: string | number
  sendNotification?: (notification: ProgressNotification) => Promise<void> | void
}

/** The tool result returned to the SDK; structurally a `CallToolResult`. */
export type ToolCallResult = {
  content: { type: 'text'; text: string }[]
  structuredContent: Record<string, unknown>
  isError?: true
}

/** How stage 8 reacts to a result that does not match the output schema. */
export type OutputCheckMode = 'throw' | 'log' | 'off'

/** Injectable dependencies; every member has a production default. */
export type DispatchDeps = {
  storage?: () => Storage
  /** Built only when a handler runs. */
  services?: () => McpServices
  mode?: () => OrgSourceMode
  /** Epoch milliseconds. */
  now?: () => number
  serviceAvailable?: (area: ServiceArea) => boolean
  /** Passed to `loadTargetFacts`, for tests that classify branches without Git. */
  classifyBranch?: LoadTargetFactsDeps['classify']
  audit?: Pick<AuditWriter, 'append'>
  idempotency?: IdempotencyGate
  /** The Agent access settings screen address named in `agent_access_off`. */
  settingsAddress?: () => string
  outputCheck?: OutputCheckMode
  stderr?: (line: string) => void
}

/** A success value that does not match its tool's output schema: a bug in the tool. */
export class OutputSchemaViolation extends Error {
  constructor(
    readonly tool: string,
    readonly issues: readonly InputIssue[],
  ) {
    super(
      `Tool "${tool}" returned structured content that does not match its output schema: ` +
        issues.map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('; '),
    )
    this.name = 'OutputSchemaViolation'
  }
}

/** The tool whose concurrency is counted on its own (R20.2). */
const WAIT_TOOL = 'wait_for_job'

/** The verb a `protected_branch` message uses for each guarded tool (R9.5). */
const BRANCH_ACTION: Record<string, string> = {
  commit_files: 'commit',
  push_branch: 'push',
  pull_branch: 'pull into',
  switch_branch: 'switch to and change',
  create_branch: 'create or switch to',
}

// --- Dispatch ----------------------------------------------------------------

/** Runs one tool call through the nine stages and returns its result. Never throws, except an output schema violation under `outputCheck: 'throw'`. */
export async function dispatch(
  tool: AnyToolDefinition,
  rawArgs: unknown,
  extra: DispatchExtra,
  deps: DispatchDeps = {},
): Promise<ToolCallResult> {
  const now = deps.now ?? Date.now
  const stderr = deps.stderr ?? defaultStderr
  const started = now()
  const call = new CallRecord(tool)

  try {
    const storage = (deps.storage ?? getStorage)()
    const outcome = await runStages(tool, rawArgs, extra, deps, storage, call, now, stderr)
    call.result = outcome
    return outcome
  } catch (error) {
    if (error instanceof OutputSchemaViolation) {
      call.result = errorResult(toToolError({ from: 'thrown', error }, { stderr }))
      call.outcome = 'error'
      throw error
    }
    if (isAbort(error, extra)) return abortedResult(call)
    // A failure outside the handler (storage, target lookup) is still a typed result (R17.6).
    const result = errorResult(toToolError({ from: 'thrown', error }, { stderr }))
    call.result = result
    call.outcome = 'error'
    return result
  } finally {
    // Stage 9: one entry per call, whatever happened (R23.1).
    await writeAudit(tool, rawArgs, extra.session, call, now() - started, deps, stderr)
  }
}

/** What stage 9 needs to know about the call, filled in as the stages run. */
class CallRecord {
  outcome: AuditOutcome = 'error'
  category: ToolCategory
  facts: TargetFacts | null = null
  refs: TargetRef[] = []
  related: RelatedIds = {}
  result: ToolCallResult | null = null
  /** The client aborted the request: audited with no Error_Code and ABORTED_SUMMARY. */
  aborted = false

  constructor(tool: AnyToolDefinition) {
    this.category = tool.category
  }
}

async function runStages(
  tool: AnyToolDefinition,
  rawArgs: unknown,
  extra: DispatchExtra,
  deps: DispatchDeps,
  storage: Storage,
  call: CallRecord,
  now: () => number,
  stderr: (line: string) => void,
): Promise<ToolCallResult> {
  const refuse = (source: ErrorSource): ToolCallResult => {
    call.outcome = 'denied'
    return errorResult(toToolError(source, { stderr }))
  }
  const settingsAddress = (deps.settingsAddress ?? (() => addresses().agentAccessSettings()))()

  // Stage 1: the access gate, read from storage on every call (R6.2, R6.3).
  const settings = await storage.agentSettings.get()
  if (!settings.enabled && !META_TOOL_NAMES.has(tool.name)) {
    return refuse({ from: 'denial', denial: { code: 'not_enabled', errorCode: 'agent_access_off', settingsAddress } })
  }

  // Stage 2: validate (R10.4).
  const parsed = validate(tool, rawArgs)
  if (!parsed.ok) return refuse({ from: 'input', issues: parsed.issues })
  const input = parsed.value
  call.refs = safeTargets(tool, input)

  // Stage 3: authorize (R17.5, R6, R10.11).
  const available = deps.serviceAvailable ?? defaultServiceAvailable
  const missing = tool.needs.find((area) => !available(area))
  if (missing) return refuse({ from: 'unavailable', area: missing })

  const mode = (deps.mode ?? (() => getConfig().orgSource))()
  const loaded = await loadTargetFacts(tool, input, {
    storage: () => storage,
    mode: () => mode,
    ...(deps.classifyBranch ? { classify: deps.classifyBranch } : {}),
  })
  if (!loaded.ok) return refuse({ from: 'lookup', failure: loaded.failure })
  const facts = loaded.facts
  call.facts = facts
  call.category = tool.categoryFor ? tool.categoryFor(input, facts) : tool.category

  const decision = authorize(
    { name: tool.name, category: call.category, annotations: { readOnlyHint: tool.annotations.readOnlyHint } },
    { settings: { enabled: settings.enabled }, targets: facts, client: extra.session.client, settingsAddress },
  )
  if (!decision.allow) return refuse(await denialSource(decision.denial, tool.name, storage, mode))

  // Stage 4: rate limit (R20).
  const mutating = !tool.annotations.readOnlyHint
  const slot = extra.session.limiter.acquire({ name: tool.name, mutating, isWait: tool.name === WAIT_TOOL })
  if (!slot.ok) return refuse({ from: 'limit', limit: slot.limit, retryAfterSeconds: slot.retryAfterSeconds })

  try {
    // Stage 5: idempotency, mutating tools only (R18.1).
    const key = mutating ? (input[IDEMPOTENCY_KEY_FIELD] as string | undefined) : undefined
    const gate = deps.idempotency ?? createIdempotencyGate({ storage, now })
    const execute = () => executeTool(tool, input, extra, deps, call, now, stderr)
    const gated = await gate.run(tool.name, input, key, execute)
    switch (gated.kind) {
      case 'executed':
        return gated.value
      case 'replayed':
        call.outcome = 'replayed'
        call.related = gated.result.related ?? {}
        return successResult(gated.result.text, gated.result.structuredContent)
      case 'refused':
        call.outcome = 'denied'
        return errorResult(gated.error)
    }
  } finally {
    // After stage 8, whatever happened in stages 5 to 8 (R20.1).
    slot.release()
  }
}

/** Stages 6 to 8, wrapped by the idempotency gate so only a successful, redacted, capped result is stored. */
async function executeTool(
  tool: AnyToolDefinition,
  input: Record<string, unknown>,
  extra: DispatchExtra,
  deps: DispatchDeps,
  call: CallRecord,
  now: () => number,
  stderr: (line: string) => void,
): Promise<{ outcome: 'success'; result: StoredToolResult; value: ToolCallResult } | { outcome: 'failure'; value: ToolCallResult }> {
  const failed = (failure: ToolFailure) => {
    call.outcome = 'error'
    return { outcome: 'failure' as const, value: errorResult(failure) }
  }

  // Stage 6: the handler. Throwing is allowed and maps to internal_error (R17.6).
  let handled: Awaited<ReturnType<AnyToolDefinition['handler']>>
  try {
    const services = (deps.services ?? getMcpServices)()
    handled = await tool.handler(input, buildContext(extra, services, now))
  } catch (error) {
    // A client that canceled the request is not a server fault: no stack on stderr.
    if (isAbort(error, extra)) return { outcome: 'failure' as const, value: abortedResult(call) }
    return failed(toToolError({ from: 'thrown', error }, { stderr }))
  }
  if (handled.related) call.related = { ...handled.related }
  if (!handled.ok) return failed(toToolError(handled.failure, { stderr }))

  // Stage 7: redact before the cap, so the cap measures what is sent (R19.4).
  let summary: string
  try {
    summary = handled.summary ?? tool.summarize(handled.value)
  } catch (error) {
    return failed(toToolError({ from: 'thrown', error }, { stderr }))
  }
  const text = clipSummary(redactResult(summary))
  const value = redactResult(handled.value) as Record<string, unknown>

  // Stage 8: cap at 64 KB, then check the output schema (R19.1, R10.3).
  const fullAt = `call ${tool.name} with a smaller page or narrower filters`
  const capped = capResult(value, { truncatable: tool.truncatable, fullAt })
  if (!capped.ok) {
    return failed(toToolError({ from: 'size', sizeBytes: capped.details.sizeBytes, fullAt: capped.details.fullAt, capBytes: capped.details.capBytes }))
  }
  checkOutput(tool, capped.value, deps.outputCheck ?? defaultOutputCheck(), stderr)

  call.outcome = 'ok'
  const related = Object.keys(call.related).length > 0 ? call.related : undefined
  const result: StoredToolResult = { isError: false, text, structuredContent: capped.value, ...(related ? { related } : {}) }
  return { outcome: 'success', result, value: successResult(text, capped.value) }
}

// --- Stage helpers -------------------------------------------------------------

type Validated = { ok: true; value: Record<string, unknown> } | { ok: false; issues: InputIssue[] }

/** Closed copies of each tool's input, so unknown top-level fields fail as the advertised schema says. */
const strictInputs = new WeakMap<z.ZodObject, z.ZodObject>()

function strictInput(schema: z.ZodObject): z.ZodObject {
  let strict = strictInputs.get(schema)
  if (!strict) {
    strict = schema.strict() as unknown as z.ZodObject
    strictInputs.set(schema, strict)
  }
  return strict
}

/**
 * The strict schema parse, then the tool's `crossCheck` for rules the schema
 * cannot state (design: cross-field rules are checked here, before target
 * lookup). Both kinds of failure give the same `invalid_input` issues.
 */
function validate(tool: AnyToolDefinition, rawArgs: unknown): Validated {
  const parsed = strictInput(tool.input).safeParse(rawArgs ?? {})
  if (parsed.success) {
    const value = parsed.data as Record<string, unknown>
    const crossIssues = tool.crossCheck ? tool.crossCheck(value) : []
    if (crossIssues.length > 0) return { ok: false, issues: crossIssues }
    return { ok: true, value }
  }
  const issues: InputIssue[] = []
  for (const issue of parsed.error.issues) {
    // An unknown field is reported under its own name, not the object's path.
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) issues.push({ path: [...issue.path, key], message: 'unknown field' })
    } else {
      issues.push({ path: issue.path, message: issue.message })
    }
  }
  return { ok: false, issues }
}

/** A throwing `targets` is a tool bug; the call still gets audited, and stage 3 reports it. */
function safeTargets(tool: AnyToolDefinition, input: Record<string, unknown>): TargetRef[] {
  try {
    return tool.targets(input)
  } catch {
    return []
  }
}

/**
 * The error source for an `authorize` denial. A target hidden at level `off`
 * answers exactly as an unknown label does, with the visible labels listed,
 * so the two cannot be told apart (R6.7, R10.11).
 */
async function denialSource(denial: Denial, toolName: string, storage: Storage, mode: OrgSourceMode): Promise<ErrorSource> {
  if (denial.code === 'not_found') {
    const failure: TargetLookupFailure = {
      code: 'not_found',
      errorCode: 'not_found',
      scope: denial.scope,
      label: denial.label,
      validLabels: await visibleLabels(storage, mode, denial.scope),
    }
    return { from: 'lookup', failure }
  }
  if (denial.code === 'protected_branch') return { from: 'denial', denial, action: BRANCH_ACTION[toolName] }
  return { from: 'denial', denial }
}

/** Labels of the current mode's records whose level is not `off`. */
async function visibleLabels(storage: Storage, mode: OrgSourceMode, scope: 'environment' | 'project'): Promise<string[]> {
  const records =
    scope === 'environment'
      ? (await storage.environments.list()).filter((env) => env.mode === mode && env.removedAt === null)
      : await storage.projects.list({ mode })
  const levels = new Map((await storage.accessLevels.list(scope)).map((row) => [row.scopeId, row.level] as const))
  return records.filter((record) => (levels.get(record.id) ?? 'off') !== 'off').map((record) => record.label)
}

function buildContext(extra: DispatchExtra, services: McpServices, now: () => number): ToolContext {
  const { session } = extra
  return {
    session: { id: session.id, transport: session.transport, client: session.client, capabilities: session.capabilities },
    signal: extra.signal ?? new AbortController().signal,
    now: () => new Date(now()),
    services,
    progress: progressSender(extra),
    elicit: session.elicit,
  }
}

/**
 * `ctx.progress`: a no-op without a progress token. Each notification's
 * `progress` is larger than the last, as the protocol requires, and the
 * message is redacted (R19.4). Send failures never reach the handler.
 */
function progressSender(extra: DispatchExtra): ToolContext['progress'] {
  const token = extra.progressToken
  const send = extra.sendNotification
  if (token === undefined || !send) return () => {}
  let last = 0
  return (update) => {
    const progress = update.done !== undefined && update.done > last ? update.done : last + 1
    last = progress
    const params: ProgressNotification['params'] = { progressToken: token, progress, message: redactResult(update.step) }
    if (update.total !== undefined) params.total = update.total
    try {
      void Promise.resolve(send({ method: 'notifications/progress', params })).catch(() => {})
    } catch {
      // A closed transport must not fail the call.
    }
  }
}

function defaultOutputCheck(): OutputCheckMode {
  return process.env.VITEST || process.env.NODE_ENV === 'test' ? 'throw' : 'log'
}

function checkOutput(tool: AnyToolDefinition, value: unknown, mode: OutputCheckMode, stderr: (line: string) => void): void {
  if (mode === 'off') return
  const parsed = (tool.output as z.ZodObject).safeParse(value)
  if (parsed.success) return
  const violation = new OutputSchemaViolation(
    tool.name,
    parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
  )
  if (mode === 'throw') throw violation
  try {
    stderr(`[opendeploy-mcp] ${redactResult(violation.message)}`)
  } catch {
    // Logging must not change the result.
  }
}

// --- Aborted requests ------------------------------------------------------------

/** The audit summary of a call the client aborted. */
export const ABORTED_SUMMARY = 'request aborted by the client'

/** A throw caused by the client canceling the request: `WaitAborted`, or anything thrown once the request signal has aborted. */
function isAbort(error: unknown, extra: DispatchExtra): boolean {
  return error instanceof WaitAborted || extra.signal?.aborted === true
}

/**
 * The result of an aborted call. The SDK sends no response for a canceled
 * request, so this envelope is never read, but it stays well-formed. The
 * audit outcome is `error` with no Error_Code: agent_audit's CHECK allows
 * only ok, error, denied, and replayed, the handler did start (so not
 * `denied`), and no Error_Code names a client cancellation.
 */
function abortedResult(call: CallRecord): ToolCallResult {
  call.aborted = true
  call.outcome = 'error'
  const result = errorResult({
    errorCode: 'internal_error',
    message: 'The request was aborted by the client.',
    nextAction: 'call the tool again if the result is still needed',
  })
  call.result = result
  return result
}

// --- Envelopes -----------------------------------------------------------------

function successResult(text: string, structuredContent: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: 'text', text }], structuredContent }
}

/** `isError` with the error shape as `structuredContent` and the message and next action as text (R17.1). */
function errorResult(failure: ToolFailure): ToolCallResult {
  let shape = redactResult(failure)
  const capped = capResult(shape, { fullAt: 'the OpenDeployer screens' })
  if (capped.ok) shape = capped.value
  else shape = { errorCode: shape.errorCode, message: shape.message, nextAction: shape.nextAction }
  const text = buildSummary({ status: shape.message, nextAction: shape.nextAction })
  return { content: [{ type: 'text', text }], structuredContent: shape as Record<string, unknown>, isError: true }
}

// --- Audit ---------------------------------------------------------------------

async function writeAudit(
  tool: AnyToolDefinition,
  rawArgs: unknown,
  session: SessionContext,
  call: CallRecord,
  durationMs: number,
  deps: DispatchDeps,
  stderr: (line: string) => void,
): Promise<void> {
  try {
    const writer = deps.audit ?? new AuditWriter({ storage: (deps.storage ?? getStorage)(), stderr })
    const related = { ...relatedFromRefs(call.refs), ...call.related }
    const structured = call.result?.structuredContent
    const errorCode =
      call.result?.isError && !call.aborted ? ((structured?.errorCode as ToolFailure['errorCode'] | undefined) ?? 'internal_error') : null
    const { argumentsJson, argumentsTruncated } = truncateArguments(rawArgs ?? {})
    await writer.append({
      kind: 'tool',
      transport: session.transport,
      sessionId: session.id,
      clientName: session.client?.name ?? null,
      clientVersion: session.client?.version ?? null,
      toolName: tool.name,
      category: call.category,
      approvalEvent: null,
      channel: null,
      outcome: call.outcome,
      errorCode,
      argumentsJson,
      argumentsTruncated,
      durationMs: Math.max(0, durationMs),
      environmentIds: call.facts?.environments.map((env) => env.id) ?? [],
      projectId: call.facts?.projects[0]?.id ?? null,
      deploymentId: related.deploymentId ?? null,
      promotionId: related.promotionId ?? null,
      pipelineRunId: related.pipelineRunId ?? null,
      storyId: related.storyId ?? null,
      approvalId: related.approvalId ?? null,
      jobId: related.jobId ?? null,
      summary: call.aborted ? ABORTED_SUMMARY : (call.result?.content[0]?.text ?? ''),
    })
  } catch (error) {
    // A failed audit never changes the tool result.
    try {
      stderr(`[opendeploy-mcp] audit failed for ${tool.name}: ${redactResult(error instanceof Error ? error.message : String(error))}`)
    } catch {
      // Logging must not throw either.
    }
  }
}

/** The ids a refusal can still record, taken from what the arguments name (design: Related ids). */
function relatedFromRefs(refs: readonly TargetRef[]): RelatedIds {
  const related: RelatedIds = {}
  for (const ref of refs) {
    switch (ref.scope) {
      case 'deployment':
        related.deploymentId ??= ref.id
        break
      case 'job':
        related.jobId ??= ref.id
        break
      case 'approval':
        related.approvalId ??= ref.id
        break
      case 'promotion':
        related.promotionId ??= ref.id
        break
      case 'story':
        related.storyId ??= ref.id
        break
    }
  }
  return related
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`)
}
