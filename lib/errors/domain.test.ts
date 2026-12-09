import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { ChangeFinderError } from '../changes/finder'
import { ProjectPathError } from '../projects/path'
import { UnknownOrgError } from '../salesforce/args'
import { OrgGatewayError } from '../salesforce/gateway'
import { StorageConstraintError, StorageNotFoundError } from '../storage/errors'
import {
  CLI_NOT_INSTALLED_MESSAGE,
  CLI_TIMEOUT_MESSAGE,
  SF_CLI_INSTALL_URL,
  classifyKnownError,
  cliErrorClass,
} from './domain'

describe('cliErrorClass', () => {
  it('maps each CLI error kind to its class', () => {
    expect(cliErrorClass('not_installed')).toBe('cli_not_installed')
    expect(cliErrorClass('timeout')).toBe('cli_timeout')
    expect(cliErrorClass('command_failed')).toBe('cli_failed')
    expect(cliErrorClass('bad_output')).toBe('cli_failed')
  })
})

describe('classifyKnownError', () => {
  it('classifies a missing CLI with the install URL', () => {
    const known = classifyKnownError(new OrgGatewayError({ kind: 'not_installed', name: '', message: '' }))
    expect(known).toEqual({
      class: 'cli_not_installed',
      code: 'cli_not_installed',
      message: CLI_NOT_INSTALLED_MESSAGE,
      details: { installUrl: SF_CLI_INSTALL_URL },
    })
  })

  it('classifies a CLI timeout', () => {
    const known = classifyKnownError(new OrgGatewayError({ kind: 'timeout', name: '', message: 'slow' }))
    expect(known).toEqual({ class: 'cli_timeout', code: 'cli_timeout', message: CLI_TIMEOUT_MESSAGE, details: {} })
  })

  it('classifies failed and bad-output CLI commands and redacts the message', () => {
    const token = '00D5g000004XyZ1!AQ4AQFakeTokenValue1234567890abcdefghijklmnopqrstuvwxyzABCDEF'
    const failed = classifyKnownError(
      new OrgGatewayError({ kind: 'command_failed', name: 'INVALID_TYPE', message: `bad ${token}` }),
    )
    expect(failed).toMatchObject({ class: 'cli_failed', code: 'cli_command_failed', details: { cliErrorName: 'INVALID_TYPE' } })
    expect(failed?.message).not.toContain(token)

    const bad = classifyKnownError(new OrgGatewayError({ kind: 'bad_output', name: 'X', message: '' }))
    expect(bad).toMatchObject({ class: 'cli_failed', code: 'cli_bad_output', message: 'The Salesforce CLI command failed.' })
  })

  it('classifies an unauthorized org', () => {
    expect(classifyKnownError(new UnknownOrgError('nobody@example.com'))).toMatchObject({
      class: 'org_not_authorized',
      code: 'org_not_authorized',
      details: {},
    })
  })

  it('classifies a rejected project path', () => {
    expect(classifyKnownError(new ProjectPathError('Outside the project.'))).toEqual({
      class: 'invalid_path',
      code: 'invalid_path',
      message: 'Outside the project.',
      details: {},
    })
  })

  it('classifies storage errors', () => {
    expect(classifyKnownError(new StorageNotFoundError('environment', 'env_1'))).toEqual({
      class: 'not_found',
      code: 'not_found',
      message: 'No environment has the id env_1.',
      details: {},
    })
    expect(classifyKnownError(new StorageConstraintError('environment_label_taken', 'Label taken.'))).toEqual({
      class: 'constraint',
      code: 'environment_label_taken',
      message: 'Label taken.',
      details: {},
    })
  })

  it('classifies Change_Finder errors by reason', () => {
    expect(classifyKnownError(new ChangeFinderError('environment_not_found', 'env_1'))).toMatchObject({
      class: 'not_found',
      code: 'environment_not_found',
    })
    expect(classifyKnownError(new ChangeFinderError('environment_removed', 'env_1'))).toMatchObject({
      class: 'environment_removed',
      code: 'environment_removed',
    })
  })

  it('returns null for unknown errors and non-errors', () => {
    expect(classifyKnownError(new Error('boom'))).toBeNull()
    expect(classifyKnownError('boom')).toBeNull()
    expect(classifyKnownError(undefined)).toBeNull()
  })
})

describe('lib/errors/domain.ts imports', () => {
  it('does not import next or lib/api', () => {
    const source = readFileSync(path.join(__dirname, 'domain.ts'), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    for (const spec of imports) {
      expect(spec.startsWith('next')).toBe(false)
      expect(spec.includes('/api/')).toBe(false)
    }
  })
})
