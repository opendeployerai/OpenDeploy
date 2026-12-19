/**
 * CliOrgGateway reads used by the Org_Tracker: the SetupAuditTrail page query
 * (R10.1), SourceMember changes since a date (R10.5), and one type's listing (R10.4).
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import {
  AUDIT_TRAIL_SELECT,
  buildAuditTrailQuery,
  CliOrgGateway,
  InvalidGatewayArgumentError,
  parseAuditTrail,
  soqlDateTime,
} from './cli-gateway'
import { resetSfLocationForTests } from './cli-locate'
import { memoryOrgDetailService } from '../org-details/testing'

const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
const saved = {
  sfPath: process.env.OPENDEPLOY_SF_PATH,
  scenario: process.env.FAKE_SF_SCENARIO,
  log: process.env.FAKE_SF_LOG,
}

let workDir: string
let logDir: string

async function useScenario(scenario: Record<string, unknown>): Promise<void> {
  const file = path.join(workDir, 'scenario.json')
  await writeFile(file, JSON.stringify({ 'org list': { fixture: 'org-list.json' }, ...scenario }))
  process.env.FAKE_SF_SCENARIO = file
}

async function argvs(): Promise<string[][]> {
  const names = await readdir(logDir)
  const records = await Promise.all(
    names.map(async (n) => JSON.parse(await readFile(path.join(logDir, n), 'utf8')) as { argv: string[]; start: number }),
  )
  return records.sort((a, b) => a.start - b.start).map((r) => r.argv)
}

beforeEach(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-gw-history-'))
  logDir = path.join(workDir, 'log')
  await mkdir(logDir)
  process.env.FAKE_SF_LOG = logDir
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  resetConfigForTests()
  resetSfLocationForTests()
  return () => rm(workDir, { recursive: true, force: true })
})

afterAll(() => {
  for (const [key, value] of [
    ['OPENDEPLOY_SF_PATH', saved.sfPath],
    ['FAKE_SF_SCENARIO', saved.scenario],
    ['FAKE_SF_LOG', saved.log],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  resetSfLocationForTests()
})

const gateway = () => new CliOrgGateway({ stagingRoot: path.join(workDir, 'staging'), orgDetails: memoryOrgDetailService() })

describe('audit query building', () => {
  it('generates the SOQL date literal from a parsed date, truncated to seconds', () => {
    expect(soqlDateTime('2026-12-13T10:42:07.913Z')).toBe('2026-12-13T10:42:07Z')
    expect(soqlDateTime('2026-12-13T12:42:07+02:00')).toBe('2026-12-13T10:42:07Z')
    expect(() => soqlDateTime("2026-01-01' OR Id != null")).toThrow(InvalidGatewayArgumentError)
  })

  it('pages forward with LIMIT 2000 and reads the newest entry', () => {
    expect(buildAuditTrailQuery({ since: '2026-01-01T00:00:00.000Z', limit: 2000 })).toBe(
      `${AUDIT_TRAIL_SELECT} WHERE CreatedDate >= 2026-01-01T00:00:00Z ORDER BY CreatedDate ASC, Id ASC LIMIT 2000`,
    )
    expect(buildAuditTrailQuery({ since: null, limit: 1, order: 'desc' })).toBe(
      `${AUDIT_TRAIL_SELECT} ORDER BY CreatedDate DESC, Id DESC LIMIT 1`,
    )
    expect(() => buildAuditTrailQuery({ since: null, limit: 2001 })).toThrow(InvalidGatewayArgumentError)
  })

  it('parses SetupAuditTrail rows', () => {
    expect(
      parseAuditTrail({
        records: [
          {
            Id: '0Ym000000000001',
            CreatedDate: '2026-01-02T03:04:05.000+0000',
            CreatedBy: { Name: 'Jane Admin' },
            Action: 'changedApexClass',
            Section: 'Apex Class',
            Display: 'Changed Alpha',
          },
          { Id: null, CreatedDate: '2026-01-02T03:04:05.000+0000' },
          { Id: '0Ym000000000002', CreatedDate: '2026-01-02T03:04:06.000+0000', CreatedBy: null, Section: null },
        ],
      }),
    ).toEqual([
      {
        id: '0Ym000000000001',
        date: '2026-01-02T03:04:05.000Z',
        user: 'Jane Admin',
        action: 'changedApexClass',
        section: 'Apex Class',
        display: 'Changed Alpha',
      },
      { id: '0Ym000000000002', date: '2026-01-02T03:04:06.000Z', user: '', action: '', section: '', display: '' },
    ])
  })
})

describe('CliOrgGateway org-history reads', () => {
  it('runs the audit query against a known org', async () => {
    await useScenario({
      'data query': {
        json: {
          status: 0,
          result: { records: [{ Id: '0Ym000000000001', CreatedDate: '2026-01-02T03:04:05.000+0000', Section: 'Flows' }] },
        },
      },
    })
    const entries = await gateway().queryAuditTrail('acme-prod', { since: '2026-01-01T00:00:00.000Z', limit: 2000 })
    expect(entries).toMatchObject([{ id: '0Ym000000000001', section: 'Flows' }])
    const query = (await argvs()).find((argv) => argv[0] === 'data')!
    expect(query).toContain(buildAuditTrailQuery({ since: '2026-01-01T00:00:00.000Z', limit: 2000 }))
    expect(query).not.toContain('--use-tooling-api')
  })

  it('lists one type as full name to last-modified date', async () => {
    await useScenario({ 'org list metadata ApexClass': { fixture: 'list-metadata-apexclass.json' } })
    const listing = await gateway().listMetadataComponents('acme-prod', 'ApexClass')
    expect(listing.get('AccountService')).toBe('2026-05-03T09:30:00.000Z')
    await expect(gateway().listMetadataComponents('acme-prod', 'NotAType')).rejects.toThrow(InvalidGatewayArgumentError)
  })

  it('returns SourceMember changes, or null when the org has no Source_Tracking', async () => {
    await useScenario({ 'data query': { fixture: 'source-member-query.json' } })
    const changes = await gateway().listSourceMemberChanges('acme-prod', '2026-01-01T00:00:00.000Z')
    expect(changes).toBeInstanceOf(Map)
    expect(changes!.size).toBeGreaterThan(0)
    const query = (await argvs()).find((argv) => argv[0] === 'data')!
    expect(query).toContain('--use-tooling-api')
    expect(query.join(' ')).toContain('WHERE LastModifiedDate >= 2026-01-01T00:00:00Z')

    await useScenario({ 'data query': { fixture: 'source-member-invalid-type.json' } })
    expect(await gateway().listSourceMemberChanges('acme-prod', '2026-01-01T00:00:00.000Z')).toBeNull()
  })
})
