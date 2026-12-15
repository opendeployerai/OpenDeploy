import { describe, expect, it } from 'vitest'
import {
  InvalidOrgArgumentError,
  LOGIN_URLS,
  ORG_TIMEOUTS_MS,
  cleanExpiredArgs,
  createSandboxArgs,
  createScratchArgs,
  deleteActiveScratchOrgRecordArgs,
  deleteSandboxArgs,
  deleteScratchArgs,
  listSandboxesArgs,
  listScratchOrgsArgs,
  loginArgs,
  loginInstanceUrl,
  openOrgArgs,
  pullArgs,
  pushArgs,
  quotaArgs,
  refreshSandboxArgs,
  resumeSandboxArgs,
  resumeScratchArgs,
  sandboxStatusArgs,
  scratchStatusArgs,
  startTestsArgs,
  testProgressArgs,
  testResultArgs,
  validateSandboxDescription,
} from './args'

const ID = '2SR000000000001AAA'
const HUB = 'hub@example.com'

function invalid(fn: () => unknown, argument: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidOrgArgumentError)
    expect((error as InvalidOrgArgumentError).argument).toBe(argument)
    return
  }
  throw new Error(`expected an InvalidOrgArgumentError for ${argument}`)
}

describe('login', () => {
  it('maps login types to instance URLs', () => {
    expect(loginInstanceUrl('production')).toBe('https://login.salesforce.com')
    expect(loginInstanceUrl('sandbox')).toBe('https://test.salesforce.com')
    expect(loginInstanceUrl('custom', 'https://Acme.my.salesforce.com/')).toBe('https://acme.my.salesforce.com')
    invalid(() => loginInstanceUrl('custom', 'http://acme.my.salesforce.com'), 'instanceUrl')
    invalid(() => loginInstanceUrl('custom'), 'instanceUrl')
  })

  it('builds the exact login command', () => {
    expect(loginArgs({ alias: 'uat', instanceUrl: LOGIN_URLS.sandbox })).toEqual([
      'org', 'login', 'web', '--alias', 'uat', '--instance-url', 'https://test.salesforce.com',
    ])
    expect(loginArgs({ alias: 'acme', instanceUrl: 'https://acme.my.salesforce.com' })).toEqual([
      'org', 'login', 'web', '--alias', 'acme', '--instance-url', 'https://acme.my.salesforce.com',
    ])
  })

  it('rejects bad aliases and URLs', () => {
    invalid(() => loginArgs({ alias: '-x', instanceUrl: LOGIN_URLS.production }), 'alias')
    invalid(() => loginArgs({ alias: 'a b', instanceUrl: LOGIN_URLS.production }), 'alias')
    invalid(() => loginArgs({ alias: 'ok', instanceUrl: 'https://evil.example.com' }), 'instanceUrl')
  })
})

describe('Dev Hub and scratch org builders', () => {
  it('builds each command from the design table', () => {
    expect(openOrgArgs('dev')).toEqual(['org', 'open', '--target-org', 'dev'])
    expect(quotaArgs(HUB)).toEqual(['org', 'list', 'limits', '--target-org', HUB])
    expect(listScratchOrgsArgs(HUB)).toEqual([
      'data', 'query', '--target-org', HUB, '--query',
      'SELECT Id, SignupUsername, ScratchOrg, Edition, CreatedBy.Name, CreatedDate, ExpirationDate FROM ActiveScratchOrg ORDER BY CreatedDate DESC',
    ])
    expect(
      createScratchArgs({ devHub: HUB, alias: 'feature1', definitionFile: '/p/config/project-scratch-def.json', durationDays: 7 }),
    ).toEqual([
      'org', 'create', 'scratch', '--target-dev-hub', HUB, '--definition-file', '/p/config/project-scratch-def.json',
      '--alias', 'feature1', '--duration-days', '7', '--async',
    ])
    expect(scratchStatusArgs(HUB, ID)).toEqual([
      'data', 'query', '--target-org', HUB, '--query',
      `SELECT Status, ErrorCode, SignupUsername, ScratchOrg, ExpirationDate FROM ScratchOrgInfo WHERE Id = '${ID}'`,
    ])
    expect(resumeScratchArgs(ID)).toEqual(['org', 'resume', 'scratch', '--job-id', ID, '--wait', '10'])
    expect(deleteScratchArgs('feature1')).toEqual(['org', 'delete', 'scratch', '--target-org', 'feature1', '--no-prompt'])
    expect(deleteActiveScratchOrgRecordArgs(HUB, ID)).toEqual([
      'data', 'delete', 'record', '--sobject', 'ActiveScratchOrg', '--record-id', ID, '--target-org', HUB,
    ])
    expect(cleanExpiredArgs()).toEqual(['org', 'list', '--clean', '--no-prompt'])
  })

  it('rejects ids that could break out of SOQL, and flag-like orgs', () => {
    invalid(() => scratchStatusArgs(HUB, "2SR000000000001' OR Id != '"), 'jobId')
    invalid(() => resumeScratchArgs('2SR00000000000'), 'jobId')
    invalid(() => deleteActiveScratchOrgRecordArgs(HUB, 'x'.repeat(16)), 'recordId')
    invalid(() => openOrgArgs('--target-org'), 'org')
    invalid(() => quotaArgs(''), 'devHub')
  })

  it('rejects an invalid duration, alias, or definition path', () => {
    const base = { devHub: HUB, alias: 'feature1', definitionFile: '/p/def.json', durationDays: 7 }
    invalid(() => createScratchArgs({ ...base, durationDays: 31 }), 'durationDays')
    invalid(() => createScratchArgs({ ...base, durationDays: 1.5 }), 'durationDays')
    invalid(() => createScratchArgs({ ...base, alias: '.x' }), 'alias')
    invalid(() => createScratchArgs({ ...base, definitionFile: '--json' }), 'definitionFile')
  })
})

describe('push, pull, and tests', () => {
  it('adds --ignore-conflicts only when asked', () => {
    expect(pushArgs({ org: 's1', ignoreConflicts: false })).toEqual(['project', 'deploy', 'start', '--target-org', 's1'])
    expect(pushArgs({ org: 's1', ignoreConflicts: true })).toEqual([
      'project', 'deploy', 'start', '--target-org', 's1', '--ignore-conflicts',
    ])
    expect(pullArgs({ org: 's1', ignoreConflicts: true })).toEqual([
      'project', 'retrieve', 'start', '--target-org', 's1', '--ignore-conflicts',
    ])
  })

  it('builds test commands by level or class names', () => {
    expect(startTestsArgs({ org: 's1', level: 'RunLocalTests' })).toEqual([
      'apex', 'run', 'test', '--target-org', 's1', '--test-level', 'RunLocalTests', '--code-coverage',
    ])
    expect(startTestsArgs({ org: 's1', classNames: ['FooTest', 'Bar_Test'] })).toEqual([
      'apex', 'run', 'test', '--target-org', 's1', '--class-names', 'FooTest', '--class-names', 'Bar_Test', '--code-coverage',
    ])
    invalid(() => startTestsArgs({ org: 's1', classNames: [] }), 'classNames')
    invalid(() => startTestsArgs({ org: 's1', classNames: ['-Foo'] }), 'classNames')
    invalid(() => startTestsArgs({ org: 's1', level: 'RunAllTestsInOrg' as 'RunLocalTests' }), 'level')
  })

  it('builds test progress and result commands', () => {
    const run = '707000000000001'
    expect(testProgressArgs('s1', run)).toEqual([
      'data', 'query', '--target-org', 's1', '--query',
      `SELECT Status, MethodsCompleted, MethodsEnqueued, MethodsFailed FROM ApexTestRunResult WHERE AsyncApexJobId = '${run}'`,
    ])
    expect(testResultArgs('s1', run)).toEqual([
      'apex', 'get', 'test', '--test-run-id', run, '--target-org', 's1', '--code-coverage',
    ])
    invalid(() => testProgressArgs('s1', "707' --"), 'testRunId')
  })
})

describe('sandbox builders', () => {
  const PROD = 'prod@example.com'

  it('lists sandboxes with two Tooling API queries', () => {
    const { infos, processes } = listSandboxesArgs(PROD)
    expect(infos.slice(0, 5)).toEqual(['data', 'query', '--use-tooling-api', '--target-org', PROD])
    expect(infos[6]).toContain('FROM SandboxInfo')
    expect(processes[6]).toContain('FROM SandboxProcess')
  })

  it('builds create with optional flags in order', () => {
    expect(createSandboxArgs({ productionOrg: PROD, name: 'uat', licenseType: 'DEVELOPER' })).toEqual([
      'org', 'create', 'sandbox', '--target-org', PROD, '--name', 'uat', '--license-type', 'DEVELOPER', '--async', '--no-prompt',
    ])
    expect(
      createSandboxArgs({
        productionOrg: PROD,
        name: 'uat2',
        licenseType: 'PARTIAL',
        alias: 'uat2',
        description: 'QA copy',
        sourceSandboxName: 'uat',
      }),
    ).toEqual([
      'org', 'create', 'sandbox', '--target-org', PROD, '--name', 'uat2', '--license-type', 'PARTIAL',
      '--alias', 'uat2', '--description', 'QA copy', '--source-sandbox-name', 'uat', '--async', '--no-prompt',
    ])
  })

  it('rejects bad names, license types, and descriptions', () => {
    const base = { productionOrg: PROD, name: 'uat', licenseType: 'DEVELOPER' as const }
    invalid(() => createSandboxArgs({ ...base, name: "uat'" }), 'name')
    invalid(() => createSandboxArgs({ ...base, name: 'abcdefghijk' }), 'name')
    invalid(() => createSandboxArgs({ ...base, licenseType: 'BIG' as 'FULL' }), 'licenseType')
    invalid(() => createSandboxArgs({ ...base, description: '--no-prompt' }), 'description')
    invalid(() => createSandboxArgs({ ...base, sourceSandboxName: '1abc' }), 'sourceSandboxName')
  })

  it('builds status, resume, refresh, and delete', () => {
    expect(sandboxStatusArgs(PROD, 'uat')).toEqual([
      'data', 'query', '--use-tooling-api', '--target-org', PROD, '--query',
      "SELECT SandboxName, Status, CopyProgress, CreatedDate FROM SandboxProcess WHERE SandboxName = 'uat' ORDER BY CreatedDate DESC LIMIT 1",
    ])
    expect(resumeSandboxArgs({ productionOrg: PROD, name: 'uat' })).toEqual([
      'org', 'resume', 'sandbox', '--name', 'uat', '--target-org', PROD, '--wait', '10',
    ])
    expect(refreshSandboxArgs({ productionOrg: PROD, name: 'uat' })).toEqual([
      'org', 'refresh', 'sandbox', '--name', 'uat', '--target-org', PROD, '--async', '--no-prompt',
    ])
    expect(deleteSandboxArgs('prod@example.com.uat')).toEqual([
      'org', 'delete', 'sandbox', '--target-org', 'prod@example.com.uat', '--no-prompt',
    ])
    invalid(() => sandboxStatusArgs(PROD, "x' OR Name != '"), 'name')
  })
})

describe('validateSandboxDescription', () => {
  it('treats empty values as no description', () => {
    expect(validateSandboxDescription(null)).toEqual({ ok: true, value: null })
    expect(validateSandboxDescription(undefined)).toEqual({ ok: true, value: null })
    expect(validateSandboxDescription('')).toEqual({ ok: true, value: null })
  })

  it('accepts up to 255 characters', () => {
    expect(validateSandboxDescription('a'.repeat(255))).toEqual({ ok: true, value: 'a'.repeat(255) })
  })

  it('rejects a leading dash, length over 255, and control characters', () => {
    expect(validateSandboxDescription('-x')).toMatchObject({ ok: false, rule: 'dash' })
    expect(validateSandboxDescription('a'.repeat(256))).toMatchObject({ ok: false, rule: 'too_long' })
    expect(validateSandboxDescription('line\nbreak')).toMatchObject({ ok: false, rule: 'control' })
    expect(validateSandboxDescription('tab\there')).toMatchObject({ ok: false, rule: 'control' })
    expect(validateSandboxDescription('del\u007f')).toMatchObject({ ok: false, rule: 'control' })
  })
})

describe('safety', () => {
  it('never emits config set', () => {
    const outputs = [
      loginArgs({ alias: 'a', instanceUrl: LOGIN_URLS.production }),
      quotaArgs(HUB),
      createScratchArgs({ devHub: HUB, alias: 'a', definitionFile: '/d.json', durationDays: 1 }),
      cleanExpiredArgs(),
    ]
    for (const args of outputs) expect(args.join(' ')).not.toMatch(/\bconfig set\b/)
  })

  it('exports the design timeouts', () => {
    expect(ORG_TIMEOUTS_MS.login).toBe(300_000)
    expect(ORG_TIMEOUTS_MS.resumeScratch).toBe(660_000)
    expect(ORG_TIMEOUTS_MS.push).toBe(1_800_000)
    expect(ORG_TIMEOUTS_MS.deleteSandbox).toBe(300_000)
  })
})
