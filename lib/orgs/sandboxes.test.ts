import { describe, expect, it } from 'vitest'
import type { SandboxInfoRecord, SandboxProcessRecord } from './gateway'
import { findSandboxUsername, joinSandboxes, sandboxStatusKind, sandboxUsernameFor } from './sandboxes'

const info = (name: string, id = `0GQ${name}`): SandboxInfoRecord => ({
  id,
  name,
  licenseType: 'DEVELOPER',
  description: null,
})

const proc = (name: string, status: string, copyProgress: number, createdDate: string): SandboxProcessRecord => ({
  name,
  status,
  copyProgress,
  createdDate,
})

describe('sandboxStatusKind', () => {
  it('maps Completed to completed', () => {
    expect(sandboxStatusKind('Completed')).toBe('completed')
    expect(sandboxStatusKind(' completed ')).toBe('completed')
  })

  it('maps Error statuses and Discarded to failed', () => {
    expect(sandboxStatusKind('Error')).toBe('failed')
    expect(sandboxStatusKind('ERROR_ACTIVATION')).toBe('failed')
    expect(sandboxStatusKind('Discarded')).toBe('failed')
  })

  it('maps every other status to in progress', () => {
    for (const status of ['Pending', 'Processing', 'Copying', 'Activating', 'Sampling', '']) {
      expect(sandboxStatusKind(status)).toBe('in_progress')
    }
  })
})

describe('joinSandboxes', () => {
  it('returns one row per SandboxInfo in order, with the latest matching process ignoring case', () => {
    const rows = joinSandboxes(
      [info('Dev'), info('UAT'), info('Full')],
      [
        proc('dev', 'Completed', 100, '2025-01-01T00:00:00.000+0000'),
        proc('DEV', 'Processing', 40, '2025-03-01T00:00:00.000+0000'),
        proc('Dev', 'Error', 10, '2025-02-01T00:00:00.000+0000'),
        proc('uat', 'Completed', 100, '2025-01-05T00:00:00.000+0000'),
        proc('Other', 'Pending', 0, '2025-04-01T00:00:00.000+0000'),
      ],
    )
    expect(rows.map((row) => row.name)).toEqual(['Dev', 'UAT', 'Full'])
    expect(rows[0]).toMatchObject({
      id: '0GQDev',
      licenseType: 'DEVELOPER',
      status: 'Processing',
      copyProgress: 40,
      processCreatedDate: '2025-03-01T00:00:00.000+0000',
      statusKind: 'in_progress',
    })
    expect(rows[1]).toMatchObject({ status: 'Completed', copyProgress: 100, statusKind: 'completed' })
    expect(rows[2]).toMatchObject({ status: null, copyProgress: null, processCreatedDate: null, statusKind: null })
  })

  it('ranks a process with a missing date below any dated one', () => {
    const [row] = joinSandboxes([info('Dev')], [proc('Dev', 'Copying', 5, '2025-01-01T00:00:00Z'), proc('Dev', 'Pending', 0, '')])
    expect(row.status).toBe('Copying')
  })

  it('returns an empty list when there are no SandboxInfo records', () => {
    expect(joinSandboxes([], [proc('Dev', 'Completed', 100, '2025-01-01T00:00:00Z')])).toEqual([])
  })
})

describe('sandboxUsernameFor', () => {
  it('appends the lower-cased name to the production username', () => {
    expect(sandboxUsernameFor('admin@acme.com', 'UAT')).toBe('admin@acme.com.uat')
  })
})

describe('findSandboxUsername', () => {
  const orgs = [
    { username: 'admin@acme.com', isSandbox: false },
    { username: 'admin@acme.com.uat', isSandbox: true },
    { username: 'other@globex.com.uat', isSandbox: true },
    { username: 'admin@acme.com.dev', isSandbox: true },
    { username: 'someone@acme.com.full', isSandbox: false },
  ]

  it('prefers the exact <production username>.<name> match, ignoring case', () => {
    expect(findSandboxUsername(orgs, 'UAT', 'ADMIN@acme.com')).toBe('admin@acme.com.uat')
  })

  it('falls back to a unique sandbox username with the name suffix', () => {
    expect(findSandboxUsername(orgs, 'Dev')).toBe('admin@acme.com.dev')
    expect(findSandboxUsername(orgs, 'dev', 'nobody@else.com')).toBe('admin@acme.com.dev')
  })

  it('returns null when the suffix match is ambiguous', () => {
    expect(findSandboxUsername(orgs, 'uat')).toBeNull()
  })

  it('returns null when the sandbox is not authorized or the org is not a sandbox', () => {
    expect(findSandboxUsername(orgs, 'QA', 'admin@acme.com')).toBeNull()
    expect(findSandboxUsername(orgs, 'full')).toBeNull()
    expect(findSandboxUsername(orgs, '')).toBeNull()
  })

  it('does not match a username that is only the suffix', () => {
    expect(findSandboxUsername([{ username: '.uat', isSandbox: true }], 'uat')).toBeNull()
  })
})
