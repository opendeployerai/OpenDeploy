// Feature: mcp-server, Property 30: Every failure source maps to exactly one
// Error_Code with a message and a next action.
//
// For any ErrorSource (every service failure reason, registry code, CLI kind,
// Git and repo kind, story, promotion and retrieve failure, approval failure,
// access denial, lookup, input, cursor, limit, idempotency, size,
// availability, and any thrown value), `toToolError` never throws and returns
// one code from ERROR_CODES with a non-empty message and next action; the
// same source always gives the same result; a run-gate failure picks one code
// by the stated priority for any order of its reasons and lists every reason
// in details.reasons; rate_limited carries an integer retryAfterSeconds >= 1;
// and secrets in thrown or CLI messages never reach the message.
//
// **Validates: Requirements 17.1, 17.2, 17.3, 13.5, 20.5**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { RunGateReason } from '@/lib/deployments/run-gate'
import { UnknownOrgError } from '@/lib/salesforce/args'
import { OrgGatewayError } from '@/lib/salesforce/gateway'
import { ProjectPathError } from '@/lib/projects/path'
import { cursorFailure } from './results'
import { ERROR_CODES, gateErrorCode, toToolError, type ErrorCode, type ErrorSource, type ToolFailure } from './errors'

const RUNS = { numRuns: 200 }

// --- Shared pieces ----------------------------------------------------------------

const GATE_REASONS: readonly RunGateReason[] = [
  'not_queued',
  'source_removed',
  'source_unavailable',
  'target_removed',
  'target_unavailable',
  'target_busy',
  'validation_required',
  'validation_stale',
  'confirmation_mismatch',
]

/** The design's priority, written out independently of `gateErrorCode`. */
function expectedGateCode(reasons: readonly RunGateReason[]): ErrorCode {
  const has = (r: RunGateReason) => reasons.includes(r)
  if (has('not_queued')) return 'invalid_input'
  if (has('source_removed') || has('source_unavailable') || has('target_removed') || has('target_unavailable')) {
    return 'environment_unavailable'
  }
  if (has('target_busy')) return 'target_busy'
  if (has('validation_required') || has('validation_stale')) return 'validation_required'
  return 'internal_error'
}

const text = fc.string({ maxLength: 40 })
const id = fc.string({ minLength: 1, maxLength: 12 })
const files = fc.array(fc.string({ minLength: 1, maxLength: 20 }), { maxLength: 4 })
const ids = fc.array(id, { maxLength: 4 })
const side = fc.constantFrom('source' as const, 'target' as const)
const labels = fc.option(fc.record({ source: id, target: id }), { nil: undefined })
const loginCommands = fc.record({ source: fc.option(text, { nil: null }), target: fc.option(text, { nil: null }) })
const gateReasons = fc.array(fc.constantFrom(...GATE_REASONS), { minLength: 1, maxLength: 9 })
const projectBusy = fc.record({
  ok: fc.constant(false as const),
  reason: fc.constant('project_busy' as const),
  projectId: id,
  heldBy: fc.record({ operation: id, since: fc.constant('2024-01-01T00:00:00.000Z') }),
})

const cliError = fc.record({
  kind: fc.constantFrom('not_installed' as const, 'timeout' as const, 'command_failed' as const, 'bad_output' as const),
  name: text,
  message: text,
})

const GIT_KINDS = [
  'not_installed',
  'not_allowed',
  'bad_cwd',
  'timeout',
  'auth_failed',
  'not_a_repo',
  'conflict',
  'non_fast_forward',
  'dirty_tree',
  'command_failed',
  'invalid_path',
  'invalid_branch',
  'invalid_remote',
  'invalid_ref',
  'empty_message',
  'nothing_staged',
  'no_remote',
  'no_upstream',
  'no_commits',
  'detached_head',
] as const
const gitError = fc.record(
  { kind: fc.constantFrom(...GIT_KINDS), message: text, files },
  { requiredKeys: ['kind', 'message'] },
)

// --- Secrets ----------------------------------------------------------------------

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('')
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
const chars = (set: string[], minLength: number, maxLength: number) =>
  fc.string({ unit: fc.constantFrom(...set), minLength, maxLength })

/** A secret and the part of it that must never be shown. */
type Secret = { text: string; hidden: string }
const mcpToken = chars(B64URL, 43, 43).map((s): Secret => ({ text: `odmcp_${s}`, hidden: `odmcp_${s}` }))
const sessionId = fc
  .tuple(chars(ALNUM, 15, 15), chars([...ALNUM, '.', '_', '-'], 40, 60))
  .map(([org, body]): Secret => ({ text: `00D${org}!${body}`, hidden: body }))
const bearer = chars(ALNUM, 24, 40).map((t): Secret => ({ text: `Authorization: Bearer ${t}`, hidden: t }))
const secret = fc.oneof(mcpToken, sessionId, bearer)

/** Free text with one secret somewhere in it. */
const secretText = fc
  .tuple(text, secret, text)
  .map(([before, s, after]) => ({ value: `${before} ${s.text} ${after}`, hidden: s.hidden }))

// --- Thrown values ------------------------------------------------------------------

const ERROR_CLASSES = [Error, TypeError, RangeError, SyntaxError] as const

/** A thrown value and the secret it carries, if any. */
type Thrown = { error: unknown; hidden?: string }

const thrownWithSecret: fc.Arbitrary<Thrown> = fc.oneof(
  fc.tuple(fc.constantFrom(...ERROR_CLASSES), secretText).map(([E, s]) => ({ error: new E(s.value), hidden: s.hidden })),
  secretText.map((s) => ({ error: s.value, hidden: s.hidden })),
  secretText.map((s) => ({ error: { message: s.value, code: 'E_SOMETHING' }, hidden: s.hidden })),
  fc
    .tuple(fc.constantFrom('command_failed' as const, 'bad_output' as const), secretText)
    .map(([kind, s]) => ({ error: new OrgGatewayError({ kind, name: 'ERR', message: s.value }), hidden: s.hidden })),
  secretText.map((s) => ({ error: new ProjectPathError(s.value), hidden: s.hidden })),
  secretText.map((s) => ({ error: new UnknownOrgError(s.value), hidden: s.hidden })),
)

const oddThrown: fc.Arbitrary<Thrown> = fc.oneof(
  fc.anything().map((error) => ({ error })),
  fc.constantFrom<unknown>(undefined, null, 0, Number.NaN, true, Symbol('s'), BigInt(10), () => 1).map((error) => ({ error })),
  fc.constant(null).map(() => {
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    return { error: circular }
  }),
  fc.constant(null).map(() => ({ error: Object.create(null) as unknown })),
  fc.constant(null).map(() => ({
    error: {
      toJSON() {
        throw new Error('no json')
      },
    },
  })),
  fc.constant(null).map(() => {
    const error = new Error('bad getter')
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('no stack')
      },
    })
    return { error }
  }),
)

const thrown = fc.oneof(thrownWithSecret, oddThrown)

// --- Every ErrorSource ----------------------------------------------------------------

const serviceFailure = fc.oneof(
  fc.record({
    ok: fc.constant(false),
    reason: fc.constantFrom(
      'not_found',
      'invalid_name',
      'same_environment',
      'no_changes',
      'no_job',
      'source_not_supported',
    ),
    message: text,
  }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('wrong_status'), status: fc.constantFrom('draft', 'queued', 'running', 'succeeded'), message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constantFrom('environment_not_saved', 'environment_removed'), side, message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constantFrom('unknown_changes', 'deleted_changes', 'missing_changes'), ids, message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('listing_failed'), error: fc.option(cliError, { nil: null }), message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('cli_error'), error: cliError, message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('environment_unavailable'), reasons: gateReasons, loginCommands, message: text }),
  fc.record({
    ok: fc.constant(false),
    reason: fc.constant('checks_failed'),
    checks: fc.array(
      fc.record({ id: fc.constantFrom('source', 'target', 'selection', 'state'), label: text, passed: fc.boolean(), detail: text }),
      { maxLength: 4 },
    ),
    message: text,
  }),
  fc.record({
    ok: fc.constant(false),
    reason: fc.constant('gate_failed'),
    reasons: gateReasons,
    runningDeployment: fc.option(fc.record({ id, name: text }), { nil: null }),
    loginCommands,
    message: text,
  }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('target_busy'), runningDeployment: fc.record({ id, name: text }), message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('retrieve_failed'), deployment: fc.record({ id }), message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('job_start_failed'), error: cliError, deployment: fc.record({ id }), message: text }),
  fc.record({ ok: fc.constant(false), reason: fc.constant('project_unavailable'), cause: fc.constantFrom('removed', 'missing_root', 'not_a_project'), message: text }),
)

const registryError = fc.record(
  {
    code: fc.constantFrom('invalid_label', 'invalid_order', 'org_already_saved', 'org_not_authorized', 'not_found'),
    message: text,
    rule: text,
  },
  { requiredKeys: ['code', 'message'] },
)

const STORY_REASONS = [
  'invalid_title',
  'deleted_selected',
  'empty_message',
  'nothing_selected',
  'invalid_stage',
  'no_pipeline',
  'vc_off',
  'main_missing_commit',
  'branch_exists',
  'project_unavailable',
  'project_unknown',
  'story_unknown',
  'dirty_conflict',
  'identity_required',
  'retrieve_failed',
  'git_error',
] as const
const storyFailure = fc.oneof(
  fc.record(
    {
      ok: fc.constant(false),
      reason: fc.constantFrom(...STORY_REASONS),
      message: text,
      rule: text,
      ids,
      files,
      missing: fc.subarray<'name' | 'email'>(['name', 'email']),
      retrieveReason: text,
      gitError,
    },
    { requiredKeys: ['ok', 'reason', 'message', 'ids', 'files', 'missing', 'rule', 'retrieveReason'] },
  ),
  projectBusy,
)

const PROMOTION_REASONS = [
  'no_stories',
  'story_empty',
  'story_not_in_source',
  'story_already_present',
  'story_not_missing',
  'invalid_stage',
  'stage_not_runnable',
  'feature_branch_missing',
  'wrong_state',
  'no_pipeline',
  'vc_off',
  'project_unknown',
  'story_unknown',
  'promotion_unknown',
  'promotion_active',
  'dirty_tree',
  'conflict',
  'blocked_merge',
  'branches_diverged',
  'run_failed',
  'confirmation_mismatch',
  'start_blocked',
] as const
const promotionFailure = fc.oneof(
  fc.record(
    {
      ok: fc.constant(false),
      reason: fc.constantFrom(...PROMOTION_REASONS),
      message: text,
      storyId: id,
      stageId: id,
      state: fc.constantFrom('deploying', 'awaiting_confirmation', 'failed'),
      promotionId: id,
      conflicts: fc.array(fc.record({ storyId: id, files }), { maxLength: 3 }),
    },
    { requiredKeys: ['ok', 'reason', 'message', 'conflicts'] },
  ),
  projectBusy,
)

const RETRIEVE_REASONS = [
  'project_not_found',
  'project_unavailable',
  'environment_not_found',
  'environment_removed',
  'environment_unavailable',
  'cli_error',
  'invalid_selection',
  'unknown_changes',
  'deleted_changes',
  'retrieve_running',
  'dirty_tree',
  'unsupported',
] as const
const retrieveFailure = fc.oneof(
  fc.record(
    {
      ok: fc.constant(false),
      reason: fc.constantFrom(...RETRIEVE_REASONS),
      message: text,
      availability: fc.constantFrom('missing_root', 'not_a_project'),
      loginCommand: fc.option(text, { nil: null }),
      error: cliError,
      ids,
      files,
    },
    { requiredKeys: ['ok', 'reason', 'message', 'availability', 'loginCommand', 'ids', 'files'] },
  ),
  projectBusy,
)

const approvalFailure = fc.oneof(
  fc.constantFrom(
    { reason: 'validation_required' as const },
    { reason: 'wrong_status' as const },
    { reason: 'target_not_production' as const },
  ),
  fc.record({ reason: fc.constant('pending' as const), approvalId: id, action: text, target: text, approvalAddress: text }),
  fc.record({ reason: fc.constantFrom('rejected' as const, 'expired' as const, 'canceled' as const), approvalId: id }),
  fc.record({
    reason: fc.constant('invalidated' as const),
    approvalId: id,
    invalidatedBy: fc.constantFrom(
      'selection' as const,
      'validation' as const,
      'target' as const,
      'test_level' as const,
      'branch_commit' as const,
      'deployment_gone' as const,
    ),
  }),
  fc.record({ reason: fc.constant('not_found' as const), approvalId: id }, { requiredKeys: ['reason'] }),
  fc.record({ reason: fc.constant('not_pending' as const), approvalId: id, status: text }, { requiredKeys: ['reason', 'approvalId'] }),
  fc.record({ reason: fc.constant('label_mismatch' as const), approvalId: id }, { requiredKeys: ['reason'] }),
  fc.record(
    { reason: fc.constant('failed_to_start' as const), approvalId: id, gateReasons, labels: fc.record({ source: id, target: id }), loginCommands },
    { requiredKeys: ['reason', 'approvalId', 'gateReasons'] },
  ),
)

const LEVELS = ['off', 'read-only', 'non-production', 'full'] as const
const denial = fc.oneof(
  fc.record({ code: fc.constant('not_enabled' as const), errorCode: fc.constant('agent_access_off' as const), settingsAddress: text }),
  fc.record({ code: fc.constant('not_found' as const), errorCode: fc.constant('not_found' as const), scope: fc.constantFrom('environment' as const, 'project' as const), label: text }),
  fc.record({
    code: fc.constant('access_denied' as const),
    errorCode: fc.constant('permission_denied' as const),
    scope: fc.constantFrom('environment' as const, 'project' as const),
    label: text,
    level: fc.constantFrom(...LEVELS),
    needs: fc.constantFrom(...LEVELS),
  }),
  fc.record({ code: fc.constant('protected_branch' as const), errorCode: fc.constant('protected_branch' as const), branch: text }),
)

const limitSeconds = fc.oneof(
  fc.integer({ min: -5, max: 120 }),
  fc.double({ noNaN: false }),
  fc.constantFrom(0, -0, 0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
)

const errorSource = fc.oneof(
  fc.record({ from: fc.constant('service'), failure: serviceFailure, labels, deploymentId: fc.option(id, { nil: undefined }) }),
  fc.record({ from: fc.constant('registry'), error: registryError, label: fc.option(id, { nil: undefined }) }),
  fc.record({ from: fc.constant('cli'), error: cliError }),
  fc.record(
    {
      from: fc.constant('git'),
      error: gitError,
      operation: id,
      remote: id,
      stories: ids,
      promotion: fc.boolean(),
    },
    { requiredKeys: ['from', 'error'] },
  ),
  fc.record({ from: fc.constant('git_identity'), projectLabel: id, missing: fc.subarray<'name' | 'email'>(['name', 'email']) }),
  fc.record({ from: fc.constant('story'), failure: storyFailure, projectLabel: id, storyId: id }, { requiredKeys: ['from', 'failure'] }),
  fc.record(
    { from: fc.constant('promotion'), failure: promotionFailure, projectLabel: id, promotionId: id, gateReasons },
    { requiredKeys: ['from', 'failure'] },
  ),
  fc.record({ from: fc.constant('retrieve'), failure: retrieveFailure, projectLabel: id }, { requiredKeys: ['from', 'failure'] }),
  fc.record({ from: fc.constant('project_busy'), busy: projectBusy, projectLabel: id }, { requiredKeys: ['from', 'busy'] }),
  fc.record({ from: fc.constant('approval'), result: approvalFailure }),
  fc.record({ from: fc.constant('denial'), denial, action: text }, { requiredKeys: ['from', 'denial'] }),
  fc.record({
    from: fc.constant('lookup'),
    failure: fc.record(
      {
        code: fc.constant('not_found'),
        errorCode: fc.constant('not_found'),
        scope: fc.constantFrom('environment', 'project'),
        label: text,
        validLabels: fc.array(id, { maxLength: 4 }),
      },
      { requiredKeys: ['code', 'errorCode', 'scope', 'label'] },
    ),
  }),
  fc.record(
    {
      from: fc.constant('path'),
      decision: fc.record({ ok: fc.constant(false as const), reason: fc.constantFrom('path_not_allowed' as const, 'not_found' as const) }),
      path: text,
    },
    { requiredKeys: ['from', 'decision'] },
  ),
  fc.record({
    from: fc.constant('input'),
    issues: fc.array(fc.record({ path: fc.array(fc.oneof(id, fc.nat({ max: 9 })), { maxLength: 3 }), message: text }), { maxLength: 3 }),
  }),
  fc.record({
    from: fc.constant('cursor'),
    failure: fc
      .tuple(fc.constantFrom('bad_cursor' as const, 'stale_cursor' as const, 'cursor_mismatch' as const), id)
      .map(([reason, tool]) => cursorFailure(reason, tool)),
  }),
  fc.record({
    from: fc.constant('limit'),
    limit: fc.constantFrom('calls' as const, 'waits' as const, 'mutations' as const, 'http_sessions' as const),
    retryAfterSeconds: limitSeconds,
  }),
  fc.record({ from: fc.constant('idempotency'), kind: fc.constant('conflict' as const), key: id }),
  fc.record(
    { from: fc.constant('idempotency'), kind: fc.constant('in_flight_timeout' as const), key: id, retryAfterSeconds: limitSeconds },
    { requiredKeys: ['from', 'kind', 'key'] },
  ),
  fc.record(
    { from: fc.constant('size'), sizeBytes: fc.nat({ max: 10_000_000 }), fullAt: id, capBytes: fc.integer({ min: 1024, max: 1_048_576 }) },
    { requiredKeys: ['from', 'sizeBytes', 'fullAt'] },
  ),
  fc.record({ from: fc.constant('unavailable'), area: fc.constantFrom('projects' as const, 'git' as const, 'pipeline' as const) }),
  thrown.map(({ error }) => ({ from: 'thrown' as const, error })),
) as fc.Arbitrary<ErrorSource>

// --- Helpers ----------------------------------------------------------------------

const quiet = { stderr: () => {} }

function expectWellFormed(failure: ToolFailure): void {
  expect(ERROR_CODES).toContain(failure.errorCode)
  expect(typeof failure.message).toBe('string')
  expect(failure.message.trim()).not.toBe('')
  expect(typeof failure.nextAction).toBe('string')
  expect(failure.nextAction.trim()).not.toBe('')
  if (failure.errorCode === 'rate_limited') {
    const seconds = failure.details?.retryAfterSeconds
    expect(Number.isInteger(seconds)).toBe(true)
    expect(seconds as number).toBeGreaterThanOrEqual(1)
  }
}

// --- Properties -------------------------------------------------------------------

describe('Property 30: every failure source maps to exactly one Error_Code', () => {
  it('never throws and returns one listed code with a non-empty message and next action, the same every time', () => {
    fc.assert(
      fc.property(errorSource, (source) => {
        let first: ToolFailure | undefined
        expect(() => {
          first = toToolError(source, quiet)
        }).not.toThrow()
        expectWellFormed(first as ToolFailure)
        const second = toToolError(source, quiet)
        expect(second.errorCode).toBe(first!.errorCode)
        expect(second).toEqual(first)
      }),
      RUNS,
    )
  })

  it('a thrown value never throws, even when the stderr sink throws, and keeps secrets out of the message and the log', () => {
    fc.assert(
      fc.property(thrown, fc.boolean(), ({ error, hidden }, sinkThrows) => {
        const lines: string[] = []
        const stderr = (line: string) => {
          lines.push(line)
          if (sinkThrows) throw new Error('stderr closed')
        }
        let failure: ToolFailure | undefined
        expect(() => {
          failure = toToolError({ from: 'thrown', error }, { stderr })
        }).not.toThrow()
        expectWellFormed(failure as ToolFailure)
        if (hidden !== undefined) {
          expect(failure!.message).not.toContain(hidden)
          expect(failure!.nextAction).not.toContain(hidden)
          for (const line of lines) expect(line).not.toContain(hidden)
        }
        expect(toToolError({ from: 'thrown', error }, quiet).errorCode).toBe(failure!.errorCode)
      }),
      RUNS,
    )
  })

  it('a CLI error message with a secret never shows the secret, whatever wraps it', () => {
    fc.assert(
      fc.property(fc.constantFrom('command_failed' as const, 'bad_output' as const), secretText, (kind, s) => {
        const error = { kind, name: 'ERR', message: s.value }
        const sources: ErrorSource[] = [
          { from: 'cli', error },
          { from: 'service', failure: { ok: false, reason: 'cli_error', error, message: 'x' } },
          { from: 'thrown', error: new OrgGatewayError(error) },
        ]
        for (const source of sources) {
          const failure = toToolError(source, quiet)
          expect(failure.errorCode).toBe('cli_failed')
          expect(failure.message).not.toContain(s.hidden)
        }
      }),
      RUNS,
    )
  })

  it('run-gate failures pick the priority code for any order of reasons and list every reason in details.reasons', () => {
    const reasonsAndShuffle = gateReasons.chain((reasons) =>
      fc.tuple(fc.constant(reasons), fc.shuffledSubarray(reasons, { minLength: reasons.length, maxLength: reasons.length })),
    )
    fc.assert(
      fc.property(reasonsAndShuffle, labels, loginCommands, ([reasons, shuffled], lbls, login) => {
        const expected = expectedGateCode(reasons)
        expect(gateErrorCode(reasons)).toBe(expected)
        expect(gateErrorCode(shuffled)).toBe(expected)

        const build = (rs: RunGateReason[]): ErrorSource[] => [
          {
            from: 'service',
            labels: lbls,
            failure: { ok: false, reason: 'gate_failed', reasons: rs, runningDeployment: null, loginCommands: login, message: 'refused' },
          },
          {
            from: 'service',
            labels: lbls,
            failure: { ok: false, reason: 'environment_unavailable', reasons: rs, loginCommands: login, message: 'refused' },
          },
          { from: 'approval', result: { reason: 'failed_to_start', approvalId: 'AP1', gateReasons: rs, labels: lbls, loginCommands: login } },
          { from: 'promotion', gateReasons: rs, failure: { ok: false, reason: 'start_blocked', message: 'blocked' } },
        ]
        for (const rs of [reasons, shuffled]) {
          for (const source of build(rs)) {
            const failure = toToolError(source, quiet)
            expectWellFormed(failure)
            expect(failure.errorCode).toBe(expected)
            const listed = failure.details?.reasons as { code: string; message: string }[]
            expect(listed.map((r) => r.code)).toEqual(rs)
            for (const r of listed) expect(r.message.trim()).not.toBe('')
          }
        }
      }),
      RUNS,
    )
  })

  it('rate_limited carries an integer retryAfterSeconds >= 1 that the next action names', () => {
    const source = fc.oneof(
      fc.record({
        from: fc.constant('limit' as const),
        limit: fc.constantFrom('calls' as const, 'waits' as const, 'mutations' as const, 'http_sessions' as const),
        retryAfterSeconds: limitSeconds,
      }),
      fc.record(
        { from: fc.constant('idempotency' as const), kind: fc.constant('in_flight_timeout' as const), key: id, retryAfterSeconds: limitSeconds },
        { requiredKeys: ['from', 'kind', 'key'] },
      ),
    )
    fc.assert(
      fc.property(source, (src) => {
        const failure = toToolError(src, quiet)
        expect(failure.errorCode).toBe('rate_limited')
        expectWellFormed(failure)
        const seconds = failure.details?.retryAfterSeconds as number
        expect(failure.nextAction).toContain(`wait ${seconds} seconds`)
        const asked = src.retryAfterSeconds
        if (typeof asked === 'number' && Number.isFinite(asked) && asked >= 1) {
          expect(seconds).toBeGreaterThanOrEqual(asked)
        }
      }),
      RUNS,
    )
  })
})
