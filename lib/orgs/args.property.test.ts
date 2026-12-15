import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  InvalidOrgArgumentError,
  LOGIN_URLS,
  SANDBOX_DESCRIPTION_MAX_LENGTH,
  SANDBOX_LICENSE_TYPES,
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
import { CUSTOM_DOMAIN_SUFFIXES } from './validate'

/**
 * Feature: org-lifecycle-management
 *
 * **Property 5: Argument builders produce safe argument lists**
 * For all inputs that pass their validators, every builder in `lib/orgs/args.ts`
 * returns a list in which each user-supplied value appears exactly once,
 * directly after its flag, and does not start with `-`. The login builder
 * returns exactly `['org','login','web','--alias',alias,'--instance-url',url]`,
 * where `url` is the Login_Type's URL or the validated custom URL. No builder
 * output contains `config` followed by `set`.
 *
 * **Validates: Requirements 1.3, 14.2**
 */

const RUNS = { numRuns: 150 }

/** Every fixed token the builders emit. User values are kept distinct from these. */
const RESERVED = new Set([
  'org', 'login', 'web', 'open', 'list', 'limits', 'data', 'query', 'create', 'scratch', 'resume', 'delete',
  'record', 'project', 'deploy', 'retrieve', 'start', 'apex', 'run', 'test', 'get', 'sandbox', 'refresh',
  'ActiveScratchOrg', 'RunLocalTests', 'config', 'set', '10',
  ...SANDBOX_LICENSE_TYPES,
])

const notReserved = (s: string) => !RESERVED.has(s)

// ---------------------------------------------------------------------------
// Generators for values that pass their validators

const alnumChar = fc.constantFrom(...'abcxyzABCXYZ0189'.split(''))
const letterChar = fc.constantFrom(...'abcmxyzABCMXYZ'.split(''))
const aliasTailChar = fc.constantFrom(...'aZ09_.-'.split(''))

/** Valid Org_Alias values (start with a letter or digit, then letters, digits, `_`, `.`, `-`). */
const alias = fc
  .tuple(alnumChar, fc.array(aliasTailChar, { maxLength: 30 }))
  .map(([first, rest]) => first + rest.join(''))
  .filter(notReserved)

/** Org usernames or aliases that already passed `assertKnownOrg`. */
const orgRef = fc.oneof(
  alias,
  fc
    .tuple(fc.array(alnumChar, { minLength: 1, maxLength: 10 }), fc.array(alnumChar, { minLength: 1, maxLength: 8 }))
    .map(([local, domain]) => `${local.join('')}@${domain.join('')}.com`),
)

const sandboxName = fc
  .tuple(letterChar, fc.array(alnumChar, { maxLength: 9 }))
  .map(([first, rest]) => first + rest.join(''))
  .filter(notReserved)

const salesforceId = fc
  .tuple(fc.array(alnumChar, { minLength: 15, maxLength: 15 }), fc.boolean(), fc.array(alnumChar, { minLength: 3, maxLength: 3 }))
  .map(([base, long, extra]) => base.join('') + (long ? extra.join('') : ''))
  .filter(notReserved)

const apexClassName = fc
  .tuple(letterChar, fc.array(fc.constantFrom(...'aZ09_'.split('')), { maxLength: 40 }))
  .map(([first, rest]) => first + rest.join(''))
  .filter(notReserved)

const duration = fc.integer({ min: 1, max: 30 })

const definitionFile = fc
  .array(fc.constantFrom(...'abc/_.XYZ09'.split('')), { minLength: 1, maxLength: 30 })
  .map((cs) => `config/${cs.join('')}.json`)

const description = fc
  .string({ minLength: 1, maxLength: SANDBOX_DESCRIPTION_MAX_LENGTH })
  .filter((d) => validateSandboxDescription(d).ok && notReserved(d))

/** Custom domain URLs that `validateCustomDomain` accepts, in mixed case and with an optional trailing slash. */
const customUrl = fc
  .tuple(
    fc.array(fc.array(fc.constantFrom(...'abcxyzABC019'.split('')), { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 3 }),
    fc.constantFrom(...CUSTOM_DOMAIN_SUFFIXES),
    fc.boolean(),
  )
  .map(([labels, suffix, slash]) => `https://${labels.map((l) => l.join('')).join('.')}${suffix}${slash ? '/' : ''}`)

// ---------------------------------------------------------------------------
// Checks

function expectNoConfigSet(args: readonly string[]): void {
  for (let i = 0; i < args.length - 1; i++) {
    expect(args[i] === 'config' && args[i + 1] === 'set').toBe(false)
  }
}

/** Every `[flag, value]` pair: value appears exactly once, directly after its flag, and is not flag-like. */
function expectSafe(args: readonly string[], pairs: ReadonlyArray<readonly [string, string]>): void {
  for (const a of args) expect(typeof a).toBe('string')
  for (const [flag, value] of pairs) {
    expect(value.startsWith('-')).toBe(false)
    expect(args.filter((a) => a === value)).toHaveLength(1)
    const at = args.indexOf(value)
    expect(at).toBeGreaterThan(0)
    expect(args[at - 1]).toBe(flag)
  }
  expectNoConfigSet(args)
}

/** The SOQL string sits directly after `--query` and embeds `value` once, inside single quotes. */
function expectQueryEmbeds(args: readonly string[], value: string): void {
  const at = args.indexOf('--query')
  expect(at).toBeGreaterThanOrEqual(0)
  const query = args[at + 1]
  expect(query.split(`'${value}'`)).toHaveLength(2)
  expect(value.includes("'")).toBe(false)
}

const distinct = (...values: string[]) => new Set(values).size === values.length

// ---------------------------------------------------------------------------

describe('Property 5: Argument builders produce safe argument lists', () => {
  it('loginArgs returns exactly the login command with the Login_Type URL or the validated custom URL', () => {
    fc.assert(
      fc.property(alias, fc.oneof(fc.constantFrom(LOGIN_URLS.production, LOGIN_URLS.sandbox), customUrl), (a, url) => {
        const expectedUrl = url === LOGIN_URLS.production || url === LOGIN_URLS.sandbox ? url : loginInstanceUrl('custom', url)
        expect(expectedUrl).toBe(new URL(url).origin)
        const args = loginArgs({ alias: a, instanceUrl: url })
        expect(args).toEqual(['org', 'login', 'web', '--alias', a, '--instance-url', expectedUrl])
        expectSafe(args, [['--alias', a], ['--instance-url', expectedUrl]])
      }),
      RUNS,
    )
  })

  it('loginInstanceUrl maps production and sandbox to their fixed URLs', () => {
    expect(loginInstanceUrl('production')).toBe(LOGIN_URLS.production)
    expect(loginInstanceUrl('sandbox')).toBe(LOGIN_URLS.sandbox)
  })

  it('single-org builders place the org directly after --target-org', () => {
    const builders: Array<(o: string) => string[]> = [
      openOrgArgs,
      quotaArgs,
      listScratchOrgsArgs,
      deleteScratchArgs,
      deleteSandboxArgs,
      (o) => pushArgs({ org: o, ignoreConflicts: false }),
      (o) => pushArgs({ org: o, ignoreConflicts: true }),
      (o) => pullArgs({ org: o, ignoreConflicts: false }),
      (o) => pullArgs({ org: o, ignoreConflicts: true }),
      (o) => startTestsArgs({ org: o, level: 'RunLocalTests' }),
      (o) => listSandboxesArgs(o).infos,
      (o) => listSandboxesArgs(o).processes,
    ]
    fc.assert(
      fc.property(orgRef, fc.constantFrom(...builders), (o, build) => {
        expectSafe(build(o), [['--target-org', o]])
      }),
      RUNS,
    )
  })

  it('createScratchArgs places Dev Hub, definition file, alias, and duration after their flags', () => {
    fc.assert(
      fc.property(orgRef, alias, definitionFile, duration, (devHub, a, file, days) => {
        fc.pre(distinct(devHub, a, file, String(days)))
        const args = createScratchArgs({ devHub, alias: a, definitionFile: file, durationDays: days })
        expectSafe(args, [
          ['--target-dev-hub', devHub],
          ['--definition-file', file],
          ['--alias', a],
          ['--duration-days', String(days)],
        ])
      }),
      RUNS,
    )
  })

  it('record-id builders place the id after its flag or inside the SOQL string', () => {
    fc.assert(
      fc.property(orgRef, salesforceId, (o, id) => {
        fc.pre(distinct(o, id))
        expectSafe(resumeScratchArgs(id), [['--job-id', id]])
        expectSafe(deleteActiveScratchOrgRecordArgs(o, id), [['--record-id', id], ['--target-org', o]])
        expectSafe(testResultArgs(o, id), [['--test-run-id', id], ['--target-org', o]])

        const status = scratchStatusArgs(o, id)
        expectSafe(status, [['--target-org', o]])
        expectQueryEmbeds(status, id)

        const progress = testProgressArgs(o, id)
        expectSafe(progress, [['--target-org', o]])
        expectQueryEmbeds(progress, id)
      }),
      RUNS,
    )
  })

  it('startTestsArgs gives each Apex class its own --class-names pair', () => {
    fc.assert(
      fc.property(orgRef, fc.uniqueArray(apexClassName, { minLength: 1, maxLength: 8 }), (o, classes) => {
        fc.pre(!classes.includes(o))
        const args = startTestsArgs({ org: o, classNames: classes })
        expectSafe(args, [['--target-org', o], ...classes.map((c) => ['--class-names', c] as const)])
        expect(args.filter((a) => a === '--class-names')).toHaveLength(classes.length)
        expect(args).not.toContain('--test-level')
      }),
      RUNS,
    )
  })

  it('createSandboxArgs places every supplied value after its flag', () => {
    fc.assert(
      fc.property(
        orgRef,
        sandboxName,
        fc.constantFrom(...SANDBOX_LICENSE_TYPES),
        fc.option(description, { nil: undefined }),
        fc.option(alias, { nil: null }),
        fc.option(sandboxName, { nil: null }),
        (prod, name, license, desc, a, source) => {
          const values = [prod, name, license, ...(desc ? [desc] : []), ...(a ? [a] : []), ...(source ? [source] : [])]
          fc.pre(distinct(...values))
          const args = createSandboxArgs({
            productionOrg: prod,
            name,
            licenseType: license,
            description: desc,
            alias: a,
            sourceSandboxName: source,
          })
          const pairs: Array<readonly [string, string]> = [
            ['--target-org', prod],
            ['--name', name],
            ['--license-type', license],
          ]
          if (desc) pairs.push(['--description', desc])
          else expect(args).not.toContain('--description')
          if (a) pairs.push(['--alias', a])
          else expect(args).not.toContain('--alias')
          if (source) pairs.push(['--source-sandbox-name', source])
          else expect(args).not.toContain('--source-sandbox-name')
          expectSafe(args, pairs)
        },
      ),
      RUNS,
    )
  })

  it('sandbox status, resume, and refresh builders place the name and production org after their flags', () => {
    fc.assert(
      fc.property(orgRef, sandboxName, (prod, name) => {
        fc.pre(distinct(prod, name))
        expectSafe(resumeSandboxArgs({ productionOrg: prod, name }), [['--name', name], ['--target-org', prod]])
        expectSafe(refreshSandboxArgs({ productionOrg: prod, name }), [['--name', name], ['--target-org', prod]])
        const status = sandboxStatusArgs(prod, name)
        expectSafe(status, [['--target-org', prod]])
        expectQueryEmbeds(status, name)
      }),
      RUNS,
    )
  })

  it('refuses flag-like values with InvalidOrgArgumentError', () => {
    const dashed = fc.string({ maxLength: 20 }).map((s) => `-${s}`)
    fc.assert(
      fc.property(dashed, (v) => {
        expect(() => openOrgArgs(v)).toThrow(InvalidOrgArgumentError)
        expect(() => pushArgs({ org: v, ignoreConflicts: false })).toThrow(InvalidOrgArgumentError)
        expect(() => loginArgs({ alias: v, instanceUrl: LOGIN_URLS.production })).toThrow(InvalidOrgArgumentError)
        expect(() => startTestsArgs({ org: 'dev', classNames: [v] })).toThrow(InvalidOrgArgumentError)
        expect(() =>
          createSandboxArgs({ productionOrg: 'prod', name: 'Box1', licenseType: 'DEVELOPER', description: v }),
        ).toThrow(InvalidOrgArgumentError)
        expect(() =>
          createScratchArgs({ devHub: 'hub', alias: 'a1', definitionFile: v, durationDays: 7 }),
        ).toThrow(InvalidOrgArgumentError)
      }),
      RUNS,
    )
  })
})
