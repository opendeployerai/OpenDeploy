import { describe, expect, it } from 'vitest'
import { UnknownOrgError } from '@/lib/salesforce/args'
import { OrgGatewayError } from '@/lib/salesforce/gateway'
import { ERROR_CODE_DOCS, ERROR_CODES, gateErrorCode, toToolError, type ErrorCode, type ErrorSource, type ToolFailure } from './errors'

const LABELS = { source: 'Dev', target: 'Prod' }
const NO_LOGIN = { source: null, target: null }

function map(source: ErrorSource): ToolFailure {
  const failure = toToolError(source, { stderr: () => {} })
  expect(ERROR_CODES).toContain(failure.errorCode)
  expect(failure.message.trim()).not.toBe('')
  expect(failure.nextAction.trim()).not.toBe('')
  return failure
}

function code(source: ErrorSource): ErrorCode {
  return map(source).errorCode
}

describe('ERROR_CODES', () => {
  it('lists the 27 codes of the design table plus the scratch org and data migration codes, in order, each documented', () => {
    expect(ERROR_CODES).toHaveLength(30)
    expect(ERROR_CODES[0]).toBe('agent_access_off')
    expect(ERROR_CODES.slice(11, 14)).toEqual(['devhub_not_saved', 'not_managed_scratch_org', 'production_migration_ui_only'])
    expect(ERROR_CODES[29]).toBe('internal_error')
    expect(Object.keys(ERROR_CODE_DOCS)).toEqual([...ERROR_CODES])
  })
})

describe('toToolError: one example per Error_Code', () => {
  it('agent_access_off names the settings address', () => {
    const f = map({ from: 'denial', denial: { code: 'not_enabled', errorCode: 'agent_access_off', settingsAddress: '/settings/agent' } })
    expect(f).toMatchObject({ errorCode: 'agent_access_off', message: 'Agent access is off in OpenDeployer.' })
    expect(f.nextAction).toContain('/settings/agent')
  })

  it('permission_denied states the level and what the tool needs', () => {
    const f = map({
      from: 'denial',
      denial: { code: 'access_denied', errorCode: 'permission_denied', scope: 'environment', label: 'UAT', level: 'read-only', needs: 'non-production' },
    })
    expect(f.errorCode).toBe('permission_denied')
    expect(f.message).toBe('UAT is at level read-only; this tool needs non-production.')
  })

  it('invalid_input names the field from zod issues', () => {
    const f = map({ from: 'input', issues: [{ path: ['target', 'label'], message: 'Required' }] })
    expect(f.errorCode).toBe('invalid_input')
    expect(f.message).toBe('Invalid input: target.label: Required.')
  })

  it('not_found lists the valid labels from a lookup', () => {
    const f = map({ from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: 'QA', validLabels: ['Dev', 'UAT'] } })
    expect(f.errorCode).toBe('not_found')
    expect(f.message).toBe('Environment "QA" was not found. Valid labels: Dev, UAT.')
    expect(f.nextAction).toContain('list_environments')
  })

  it('not_available names the area', () => {
    const f = map({ from: 'unavailable', area: 'git' })
    expect(f).toMatchObject({ errorCode: 'not_available', message: 'Git tools need local-projects-and-version-control, which is not set up.' })
  })

  it('validation_required comes from the approval service', () => {
    expect(code({ from: 'approval', result: { reason: 'validation_required' } })).toBe('validation_required')
  })

  it('awaiting_approval names the approval address', () => {
    const f = map({
      from: 'approval',
      result: { reason: 'pending', approvalId: 'AP0001', action: 'deploy', target: 'Prod', approvalAddress: 'http://localhost:3000/approvals/AP0001' },
    })
    expect(f.errorCode).toBe('awaiting_approval')
    expect(f.message).toBe('Waiting for the Local_User to approve deploy on Prod.')
    expect(f.nextAction).toContain('/approvals/AP0001')
  })

  it('approval_rejected, approval_expired, approval_invalidated', () => {
    expect(code({ from: 'approval', result: { reason: 'rejected', approvalId: 'AP1' } })).toBe('approval_rejected')
    expect(code({ from: 'approval', result: { reason: 'expired', approvalId: 'AP1' } })).toBe('approval_expired')
    const f = map({ from: 'approval', result: { reason: 'invalidated', approvalId: 'AP1', invalidatedBy: 'selection' } })
    expect(f.errorCode).toBe('approval_invalidated')
    expect(f.message).toBe('Approval AP1 no longer matches the deployment (selection changed).')
  })

  it('environment_unavailable carries the login command', () => {
    const f = map({
      from: 'service',
      labels: LABELS,
      failure: {
        ok: false,
        reason: 'environment_unavailable',
        reasons: ['target_unavailable'],
        loginCommands: { source: null, target: 'sf org login web --alias prod' },
        message: 'x',
      },
    })
    expect(f.errorCode).toBe('environment_unavailable')
    expect(f.message).toBe('Environment "Prod" is not available: not authorized or disconnected.')
    expect(f.nextAction).toBe('ask the Local_User to run `sf org login web --alias prod`')
  })

  it('target_busy names the running deployment', () => {
    const f = map({
      from: 'service',
      labels: LABELS,
      failure: { ok: false, reason: 'target_busy', runningDeployment: { id: 'd2', name: 'Release 4' }, message: 'busy' },
    })
    expect(f).toMatchObject({ errorCode: 'target_busy', message: 'Deployment "Release 4" is already running on Prod.' })
  })

  it('project_busy names the holding operation', () => {
    const f = map({
      from: 'project_busy',
      projectLabel: 'Core',
      busy: { ok: false, reason: 'project_busy', projectId: 'p1', heldBy: { operation: 'git.commit', since: '2024-01-01T00:00:00.000Z' } },
    })
    expect(f).toMatchObject({ errorCode: 'project_busy', message: 'Project Core is busy with git.commit.' })
  })

  it('working_tree_dirty lists the files (R13.5, R12.4)', () => {
    const f = map({ from: 'git', error: { kind: 'dirty_tree', message: 'would be overwritten', files: ['a.cls', 'b.cls'] } })
    expect(f).toMatchObject({ errorCode: 'working_tree_dirty', message: 'Uncommitted changes would be overwritten: a.cls, b.cls.' })
    expect(f.details?.files).toEqual(['a.cls', 'b.cls'])
    const story = map({ from: 'story', failure: { ok: false, reason: 'dirty_conflict', files: ['c.cls'], message: 'm' } })
    expect(story).toMatchObject({ errorCode: 'working_tree_dirty', details: { files: ['c.cls'] } })
  })

  it('merge_conflict on a promotion lists files and stories with the retry next action (R14.9)', () => {
    const f = map({
      from: 'promotion',
      failure: {
        ok: false,
        reason: 'conflict',
        message: 'conflict',
        promotionId: 'P0001',
        conflicts: [
          { storyId: 'US-0001', files: ['a.cls'] },
          { storyId: 'US-0002', files: ['a.cls', 'b.cls'] },
        ],
      },
    })
    expect(f.errorCode).toBe('merge_conflict')
    expect(f.message).toBe('Merge conflict in a.cls, b.cls for stories US-0001, US-0002.')
    expect(f.nextAction).toBe('resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`')
    expect(f.details).toMatchObject({ files: ['a.cls', 'b.cls'], stories: ['US-0001', 'US-0002'] })
  })

  it('merge_conflict from a pull suggests pulling again', () => {
    const f = map({ from: 'git', error: { kind: 'conflict', message: 'CONFLICT', files: ['x.cls'] } })
    expect(f.errorCode).toBe('merge_conflict')
    expect(f.nextAction).toContain('pull_branch')
  })

  it('protected_branch names the branch and action', () => {
    const f = map({ from: 'denial', action: 'push', denial: { code: 'protected_branch', errorCode: 'protected_branch', branch: 'env/uat' } })
    expect(f).toMatchObject({ errorCode: 'protected_branch', message: 'env/uat is an Environment_Branch; agents cannot push on it.' })
  })

  it('path_not_allowed from the file allow-list and from git bad_cwd', () => {
    const f = map({ from: 'path', path: '.env', decision: { ok: false, reason: 'path_not_allowed' } })
    expect(f).toMatchObject({ errorCode: 'path_not_allowed', message: '.env is outside the project or is a protected file.' })
    expect(code({ from: 'git', error: { kind: 'bad_cwd', message: 'outside' } })).toBe('path_not_allowed')
  })

  it('git_identity_missing from the commit check and from a story (R13.4)', () => {
    const f = map({ from: 'git_identity', projectLabel: 'Core', missing: ['email'] })
    expect(f).toMatchObject({ errorCode: 'git_identity_missing', message: 'Git user name or email is not set for project Core.' })
    expect(f.nextAction).toContain('OpenDeployer')
    expect(code({ from: 'story', failure: { ok: false, reason: 'identity_required', missing: ['name'], message: 'm' } })).toBe(
      'git_identity_missing',
    )
  })

  it('git_auth_failed names the remote and keeps a redacted Git message', () => {
    const f = map({
      from: 'git',
      remote: 'origin',
      error: { kind: 'auth_failed', message: 'fatal: Authentication failed for https://user:secret@github.com/x.git' },
    })
    expect(f.errorCode).toBe('git_auth_failed')
    expect(f.nextAction).toContain('origin')
    expect(JSON.stringify(f)).not.toContain('secret')
  })

  it('git_failed picks the next action from the kind', () => {
    const f = map({ from: 'git', operation: 'push', error: { kind: 'non_fast_forward', message: 'rejected' } })
    expect(f).toMatchObject({ errorCode: 'git_failed', message: 'Git push failed: rejected.', details: { kind: 'non_fast_forward' } })
    expect(f.nextAction).toBe('call `pull_branch`, then retry')
    expect(map({ from: 'git', error: { kind: 'no_upstream', message: 'x' } }).nextAction).toContain('push_branch')
    expect(code({ from: 'promotion', failure: { ok: false, reason: 'run_failed', message: 'x', promotionId: 'P1' } })).toBe('git_failed')
  })

  it('cli_not_installed, cli_timeout, cli_failed', () => {
    expect(code({ from: 'cli', error: { kind: 'not_installed', name: '', message: '' } })).toBe('cli_not_installed')
    expect(code({ from: 'cli', error: { kind: 'timeout', name: '', message: '' } })).toBe('cli_timeout')
    const f = map({ from: 'cli', error: { kind: 'command_failed', name: 'INVALID_TYPE', message: 'Bad type' } })
    expect(f).toMatchObject({ errorCode: 'cli_failed', message: 'The Salesforce CLI command failed: Bad type.' })
  })

  it('idempotency_conflict names the key', () => {
    const f = map({ from: 'idempotency', kind: 'conflict', key: 'k-1' })
    expect(f).toMatchObject({ errorCode: 'idempotency_conflict', message: 'Idempotency key k-1 was used with different arguments or another tool.' })
  })

  it('rate_limited carries retryAfterSeconds and the limit (R20.5)', () => {
    const f = map({ from: 'limit', limit: 'mutations', retryAfterSeconds: 12 })
    expect(f).toMatchObject({
      errorCode: 'rate_limited',
      message: 'Limit reached: 30 changes a minute.',
      nextAction: 'wait 12 seconds, then call again',
      details: { retryAfterSeconds: 12, limit: 'mutations' },
    })
    expect(map({ from: 'idempotency', kind: 'in_flight_timeout', key: 'k' }).errorCode).toBe('rate_limited')
  })

  it('result_too_large points at the paged source', () => {
    const f = map({ from: 'size', sizeBytes: 100 * 1024, fullAt: 'opendeploy://deployments/d1/log' })
    expect(f).toMatchObject({ errorCode: 'result_too_large', message: 'The result is 100 KB; the limit is 64 KB.' })
    expect(f.nextAction).toContain('opendeploy://deployments/d1/log')
  })

  it('internal_error for an unknown thrown error, with a redacted message and the stack on stderr (R17.6)', () => {
    const lines: string[] = []
    const error = new Error('boom force://PlatformCLI::abc123@example.my.salesforce.com')
    const f = toToolError({ from: 'thrown', error }, { stderr: (line) => lines.push(line) })
    expect(f.errorCode).toBe('internal_error')
    expect(f.message.startsWith('Something went wrong in OpenDeployer: boom')).toBe(true)
    expect(f.message).not.toContain('abc123')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('boom')
    expect(lines[0]).not.toContain('abc123')
  })
})

describe('toToolError: thrown errors go through classifyKnownError', () => {
  it('maps known classes to their codes without writing to stderr', () => {
    const lines: string[] = []
    const stderr = (line: string) => lines.push(line)
    const cli = toToolError({ from: 'thrown', error: new OrgGatewayError({ kind: 'timeout', name: '', message: '' }) }, { stderr })
    expect(cli.errorCode).toBe('cli_timeout')
    expect(toToolError({ from: 'thrown', error: new UnknownOrgError('x') }, { stderr }).errorCode).toBe('environment_unavailable')
    expect(lines).toEqual([])
  })

  it('stays total for odd thrown values', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const error of [undefined, null, 'text', 42, circular, Object.create(null)]) {
      expect(map({ from: 'thrown', error }).errorCode).toBe('internal_error')
    }
  })
})

describe('run gate priority (R17.3)', () => {
  it('picks one code by the stated priority', () => {
    expect(gateErrorCode(['validation_required', 'not_queued', 'target_busy'])).toBe('invalid_input')
    expect(gateErrorCode(['validation_stale', 'target_busy', 'source_removed'])).toBe('environment_unavailable')
    expect(gateErrorCode(['validation_required', 'target_busy'])).toBe('target_busy')
    expect(gateErrorCode(['confirmation_mismatch', 'validation_stale'])).toBe('validation_required')
    expect(gateErrorCode(['confirmation_mismatch'])).toBe('internal_error')
  })

  it('puts every reason in details.reasons', () => {
    const f = map({
      from: 'service',
      labels: LABELS,
      failure: {
        ok: false,
        reason: 'gate_failed',
        reasons: ['validation_required', 'target_busy'],
        runningDeployment: { id: 'd9', name: 'Other' },
        loginCommands: NO_LOGIN,
        message: 'refused',
      },
    })
    expect(f.errorCode).toBe('target_busy')
    expect(f.details?.reasons).toEqual([
      { code: 'validation_required', message: 'Deployments to Prod need a successful validation first.' },
      { code: 'target_busy', message: 'Another deployment (Other) is running on Prod.' },
    ])
  })

  it('maps confirmation_mismatch alone to internal_error', () => {
    const f = map({
      from: 'service',
      labels: LABELS,
      failure: { ok: false, reason: 'gate_failed', reasons: ['confirmation_mismatch'], runningDeployment: null, loginCommands: NO_LOGIN, message: 'x' },
    })
    expect(f.errorCode).toBe('internal_error')
    expect(code({ from: 'promotion', failure: { ok: false, reason: 'confirmation_mismatch', message: 'x' } })).toBe('internal_error')
  })

  it('maps an approval that failed to start by the same priority', () => {
    expect(
      code({ from: 'approval', result: { reason: 'failed_to_start', approvalId: 'AP1', gateReasons: ['target_removed'], labels: LABELS } }),
    ).toBe('environment_unavailable')
  })
})

describe('one code per CLI and Git error, whatever the wrapper', () => {
  it('a CLI error inside a service failure keeps the CLI mapping', () => {
    const error = { kind: 'not_installed' as const, name: '', message: '' }
    expect(code({ from: 'service', failure: { ok: false, reason: 'cli_error', error, message: 'x' } })).toBe('cli_not_installed')
    expect(code({ from: 'cli', error })).toBe('cli_not_installed')
  })

  it('a Git error inside a story failure keeps the Git mapping', () => {
    const gitError = { kind: 'auth_failed' as const, message: 'denied' }
    expect(code({ from: 'story', failure: { ok: false, reason: 'git_error', gitError, message: 'x' } })).toBe('git_auth_failed')
    expect(code({ from: 'git', error: gitError })).toBe('git_auth_failed')
  })
})
