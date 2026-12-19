/**
 * Route tests for the org lifecycle API (`app/api/orgs/**`) in sample mode on
 * MemoryStorage (org-lifecycle task 11.4: R1.10, R3.4, R6.5, R6.9, R7.5,
 * R11.9, R12.4).
 *
 * The basic happy paths and some error codes are in
 * `orgs-lifecycle.routes.test.ts`, `orgs-scratch.routes.test.ts`, and
 * `orgs-sandbox.routes.test.ts`. This file covers every other error code of
 * `lib/api/org-lifecycle-errors.ts` that a route can return, the one active
 * Org_Operation per target rule, and the Host and Origin guard of `proxy.ts`
 * for every `/api/orgs/*` path.
 *
 * Gateway failures are injected by overriding one method of the real sample
 * gateways, so every other step runs the real service code.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as openRoute from '@/app/api/orgs/[username]/open/route'
import * as quotaRoute from '@/app/api/orgs/dev-hub/quota/route'
import * as devHubRoute from '@/app/api/orgs/dev-hub/route'
import * as loginRoute from '@/app/api/orgs/login/route'
import * as refreshRoute from '@/app/api/orgs/sandboxes/[name]/refresh/route'
import * as sandboxRoute from '@/app/api/orgs/sandboxes/[name]/route'
import * as sandboxesRoute from '@/app/api/orgs/sandboxes/route'
import * as cleanRoute from '@/app/api/orgs/scratch/clean/route'
import * as pullRoute from '@/app/api/orgs/scratch/pull/route'
import * as pushRoute from '@/app/api/orgs/scratch/push/route'
import * as scratchRoute from '@/app/api/orgs/scratch/route'
import * as testsRoute from '@/app/api/orgs/tests/route'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { resetOrgLifecycleGatewayForTests, setOrgLifecycleGatewayForTests, type LoginInput, type LoginResult } from '@/lib/orgs'
import { getLoginManager, resetLoginManagerForTests } from '@/lib/orgs/login'
import { SampleLifecycleGateway } from '@/lib/orgs/sample-gateway'
import { resetOrgLifecycleServiceForTests } from '@/lib/orgs/service'
import { getProjectLock } from '@/lib/projects/lock'
import { OrgGatewayError, setOrgGatewayForTests, type AuthorizedOrg } from '@/lib/salesforce'
import type { CliErrorKind } from '@/lib/salesforce/cli-runner'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { proxy } from '@/proxy'

const ORIGIN = 'http://127.0.0.1:3000'
const BASE = `${ORIGIN}/api/orgs`
const PROD = 'sample-prod'
const SCRATCH = 'feature-one@opendeploy-scratch.sample'

function req(pathname: string, method = 'POST', body?: unknown): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

const named = (name: string) => ({ params: Promise.resolve({ name }) })
const user = (username: string) => ({ params: Promise.resolve({ username }) })

function cliFailure(kind: CliErrorKind, message: string): OrgGatewayError {
  return new OrgGatewayError({ kind, name: 'SampleFailure', message, payload: { result: { secretPayload: 'p4yl0ad' } } })
}

/** The real sample lifecycle gateway with one method replaced by a CLI failure. */
function failingLifecycleGateway(method: keyof SampleLifecycleGateway, kind: CliErrorKind, message: string) {
  const gateway = new SampleLifecycleGateway()
  Object.assign(gateway, {
    [method]: async () => {
      throw cliFailure(kind, message)
    },
  })
  return gateway
}

/** A sample org list (`sf org list`) that cannot be read. */
class FailingOrgListGateway extends SampleOrgGateway {
  override async listOrgs(): Promise<AuthorizedOrg[]> {
    throw cliFailure('command_failed', 'sf org list failed')
  }
}

/** A sample gateway whose login stays in the browser until it is aborted. */
class WaitingLoginGateway extends SampleLifecycleGateway {
  override login(input: LoginInput): Promise<LoginResult> {
    return new Promise((_resolve, reject) => {
      input.signal?.addEventListener('abort', () => reject(cliFailure('canceled', 'canceled')))
    })
  }
}

let storage: MemoryStorage
let dataDir: string
const previousEnv: Record<string, string | undefined> = {}

function resetAll() {
  resetLoginManagerForTests()
  resetOrgLifecycleServiceForTests()
  resetOrgLifecycleGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(async () => {
  for (const key of ['OPENDEPLOY_ORG_SOURCE', 'OPENDEPLOY_DATA_DIR', 'PORT']) previousEnv[key] = process.env[key]
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-orgs-errors-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  process.env.PORT = '3000'
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  resetAll()
})

afterEach(async () => {
  await getLoginManager().settled()
  resetAll()
  resetStorageForTests()
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

function org(overrides: Partial<AuthorizedOrg> & { username: string }): AuthorizedOrg {
  return {
    alias: null,
    orgId: '00D0000000TESTORGA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
    ...overrides,
  }
}

function scratchOrg() {
  putSimulatedOrg(org({ username: SCRATCH, alias: 'feature', orgId: '00D0000000SCRATCHA', isScratch: true, expirationDate: '2099-01-01' }))
}

async function designateSampleDevHub() {
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
}

async function project() {
  const root = path.join(dataDir, 'proj')
  await mkdir(path.join(root, 'force-app'), { recursive: true })
  await writeFile(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }))
  return storage.projects.create({ mode: 'sample', label: 'proj', root, defaultPackageDir: 'force-app' })
}

// ---------------------------------------------------------------------------
// Login (R1.5, R1.6, R1.10)

describe('POST /api/orgs/login errors', () => {
  it('rejects a custom domain that is not https with 400 invalid_url and the rule', async () => {
    const { status, body } = await json(
      await loginRoute.POST(req('/login', 'POST', { loginType: 'custom', alias: 'acme', customUrl: 'http://acme.my.salesforce.com' })),
    )
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_url')
    expect(typeof body.rule).toBe('string')
    expect(getLoginManager().status().state).toBe('idle')
  })

  it('rejects an alias that another authorized org already uses with 400 invalid_alias', async () => {
    const { status, body } = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'production', alias: 'sample-qa' })))
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_alias')
  })

  it('refuses a second login while one waits with 409 login_in_progress naming the waiting alias (R1.10)', async () => {
    setOrgLifecycleGatewayForTests(new WaitingLoginGateway())
    const first = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'sandbox', alias: 'waiting1' })))
    expect(first.status).toBe(202)

    const second = await json(
      await loginRoute.POST(req('/login', 'POST', { loginType: 'custom', alias: 'other', customUrl: 'https://acme.my.salesforce.com' })),
    )
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ code: 'login_in_progress', waitingAlias: 'waiting1' })
    expect(second.body.error).toContain('waiting1')

    // The waiting login is still the first one.
    expect(getLoginManager().status()).toMatchObject({ state: 'waiting', id: first.body.id })
    getLoginManager().cancel(first.body.id)
  })

  it('returns 502 cli_error when the org list cannot be read', async () => {
    setOrgGatewayForTests(new FailingOrgListGateway())
    const { status, body } = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'production', alias: 'fresh' })))
    expect(status).toBe(502)
    expect(body.code).toBe('cli_error')
  })

  it('rejects a body that is not JSON with 400 invalid_body', async () => {
    const response = await loginRoute.POST(new Request(`${BASE}/login`, { method: 'POST', body: 'nope' }))
    expect((await json(response)).body.code).toBe('invalid_body')
  })
})

// ---------------------------------------------------------------------------
// Open, Dev Hub, and quota (R3.4, R4)

describe('/api/orgs/[username]/open errors', () => {
  it('maps a CLI timeout to 504 cli_error without the CLI payload', async () => {
    setOrgLifecycleGatewayForTests(failingLifecycleGateway('openOrg', 'timeout', 'sf org open timed out'))
    const { status, body } = await json(await openRoute.POST(req('/sample-dev/open'), user('sample-dev')))
    expect(status).toBe(504)
    expect(body).toEqual({ code: 'cli_error', error: 'sf org open timed out', cliErrorKind: 'timeout' })
  })
})

describe('/api/orgs/dev-hub errors', () => {
  it('rejects an org without Dev Hub and keeps the previous designation (R3.4)', async () => {
    await designateSampleDevHub()
    const { status, body } = await json(await devHubRoute.PUT(req('/dev-hub', 'PUT', { username: 'sample-qa' })))
    expect(status).toBe(400)
    expect(body.code).toBe('not_dev_hub')
    expect(body.error).toMatch(/Setup/)
    expect((await storage.devHubs.get('sample'))?.username).toBe(SAMPLE_DEV_HUB_USERNAME)
  })

  it('returns 404 unknown_org for an org that is not authorized', async () => {
    const { status, body } = await json(await devHubRoute.PUT(req('/dev-hub', 'PUT', { username: 'nobody@example.com' })))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_org')
  })
})

describe('/api/orgs/dev-hub/quota errors', () => {
  it('returns 409 devhub_unavailable when the Dev Hub is not authorized', async () => {
    await storage.devHubs.set('sample', 'gone-hub@opendeploy.sample')
    const { status, body } = await json(await quotaRoute.GET(req('/dev-hub/quota', 'GET')))
    expect(status).toBe(409)
    expect(body.code).toBe('devhub_unavailable')
  })

  it('maps a missing Salesforce CLI to 503 cli_error', async () => {
    await designateSampleDevHub()
    setOrgLifecycleGatewayForTests(failingLifecycleGateway('readQuota', 'not_installed', 'sf is not installed'))
    const { status, body } = await json(await quotaRoute.GET(req('/dev-hub/quota?refresh=1', 'GET')))
    expect(status).toBe(503)
    expect(body).toMatchObject({ code: 'cli_error', cliErrorKind: 'not_installed' })
    expect(JSON.stringify(body)).not.toContain('p4yl0ad')
  })
})

// ---------------------------------------------------------------------------
// Scratch orgs (R3.9, R6, R7, R12.4)

describe('POST /api/orgs/scratch errors', () => {
  beforeEach(designateSampleDevHub)

  it('rejects a duration outside 1 to 30 days with 400 invalid_duration and starts nothing (R6.5)', async () => {
    for (const durationDays of [0, 31, 2.5]) {
      const { status, body } = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature', durationDays })))
      expect(status).toBe(400)
      expect(body.code).toBe('invalid_duration')
      expect(body.error).toMatch(/30/)
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('accepts the boundary durations 1 and 30', async () => {
    const one = await scratchRoute.POST(req('/scratch', 'POST', { alias: 'short1', durationDays: 1 }))
    expect(one.status).toBe(202)
    const thirty = await scratchRoute.POST(req('/scratch', 'POST', { alias: 'long30', durationDays: 30 }))
    expect(thirty.status).toBe(202)
  })

  it('rejects a definition file of an unregistered project with 400 invalid_definition', async () => {
    const { status, body } = await json(
      await scratchRoute.POST(
        req('/scratch', 'POST', { alias: 'feature', definition: { kind: 'project', projectId: 'nope', path: 'config/def.json' } }),
      ),
    )
    expect(status).toBe(400)
    expect(body).toMatchObject({ code: 'invalid_definition', rule: 'not_found' })
  })

  it('rejects a definition file that is not valid JSON with 400 invalid_definition', async () => {
    const { id, root } = await project()
    await mkdir(path.join(root, 'config'), { recursive: true })
    await writeFile(path.join(root, 'config', 'project-scratch-def.json'), '{ not json')
    const { status, body } = await json(
      await scratchRoute.POST(
        req('/scratch', 'POST', { alias: 'feature', definition: { kind: 'project', projectId: id, path: 'config/project-scratch-def.json' } }),
      ),
    )
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_definition')
    expect(typeof body.rule).toBe('string')
  })

  it('rejects an Environment label that breaks the rules with 400 invalid_label (R6.8)', async () => {
    const { status, body } = await json(
      await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature', saveAsEnvironment: { label: '   ' } })),
    )
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_label')
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('returns 404 unknown_project for an unregistered project to push', async () => {
    const { status, body } = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature', pushProjectId: 'nope' })))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_project')
  })

  it('refuses a creation with 409 quota_exhausted naming the limit reached (R6.9)', async () => {
    for (const [quota, limit] of [
      [{ active: { max: 5, remaining: 0 }, daily: { max: 10, remaining: 3 } }, 'active'],
      [{ active: { max: 5, remaining: 2 }, daily: { max: 10, remaining: 0 } }, 'daily'],
    ] as const) {
      resetOrgLifecycleServiceForTests()
      setOrgLifecycleGatewayForTests(new SampleLifecycleGateway({ quota }))
      // The quota is a stored Org_Detail; a stale copy is read again by the creation gate.
      await storage.orgDetails.markStale('sample', 'dev_hub_quota', SAMPLE_DEV_HUB_USERNAME, null, new Date().toISOString())
      const { status, body } = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature' })))
      expect(status).toBe(409)
      expect(body.code).toBe('quota_exhausted')
      expect(body.error.toLowerCase()).toContain(limit)
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses a second creation for the same alias with 409 org_busy naming the running one (R12.4)', async () => {
    const first = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature' })))
    expect(first.status).toBe(202)

    const second = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature' })))
    expect(second.status).toBe(409)
    expect(second.body.code).toBe('org_busy')
    expect(second.body.blocker).toBeDefined()
    expect(await storage.orgOperations.list('sample')).toHaveLength(1)
  })

  it('returns 409 devhub_unavailable for list, create, and delete when the Dev Hub is not authorized (R3.9)', async () => {
    await storage.devHubs.set('sample', 'gone-hub@opendeploy.sample')
    const list = await json(await scratchRoute.GET(req('/scratch', 'GET')))
    const create = await json(await scratchRoute.POST(req('/scratch', 'POST', { alias: 'feature' })))
    const remove = await json(await scratchRoute.DELETE(req('/scratch', 'DELETE', { targets: [SCRATCH] })))
    for (const result of [list, create, remove]) {
      expect(result.status).toBe(409)
      expect(result.body.code).toBe('devhub_unavailable')
    }
  })
})

describe('DELETE /api/orgs/scratch outcomes', () => {
  beforeEach(designateSampleDevHub)

  it('refuses to delete a scratch org that a running Test_Run uses, naming it (R7.5)', async () => {
    scratchOrg()
    const run = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'feature', level: 'RunLocalTests' })))
    expect(run.status).toBe(202)

    const { status, body } = await json(await scratchRoute.DELETE(req('/scratch', 'DELETE', { targets: ['feature'] })))
    expect(status).toBe(200)
    expect(body.outcomes).toHaveLength(1)
    expect(body.outcomes[0]).toMatchObject({ target: 'feature', ok: false, error: { code: 'org_busy' } })
    expect(body.outcomes[0].error.blocker).toBeDefined()
  })

  it('reports not_scratch_org for an org that is not a scratch org', async () => {
    const { body } = await json(await scratchRoute.DELETE(req('/scratch', 'DELETE', { targets: ['sample-qa'] })))
    expect(body.outcomes[0]).toMatchObject({ ok: false, error: { code: 'not_scratch_org' } })
  })
})

describe('POST /api/orgs/scratch/clean errors', () => {
  it('maps a failed clean to 502 cli_error', async () => {
    setOrgLifecycleGatewayForTests(failingLifecycleGateway('cleanExpired', 'command_failed', 'clean failed'))
    const { status, body } = await json(await cleanRoute.POST())
    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'cli_error', cliErrorKind: 'command_failed', error: 'clean failed' })
  })
})

// ---------------------------------------------------------------------------
// Push, pull, and tests (R8.8, R9.3, R12.4)

describe('/api/orgs/scratch/push and /pull errors', () => {
  it('returns 404 unknown_org for an org that is not authorized', async () => {
    const { id } = await project()
    const { status, body } = await json(await pushRoute.POST(req('/scratch/push', 'POST', { projectId: id, org: 'nobody@example.com' })))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_org')
  })

  it('refuses while the Project_Lock is held with 409 project_busy naming the holder (R8.8)', async () => {
    scratchOrg()
    const { id } = await project()
    const handle = await getProjectLock().acquire(id, 'git.commit')
    expect(handle.ok).toBe(true)
    try {
      for (const route of [pushRoute, pullRoute]) {
        const { status, body } = await json(await route.POST(req('/scratch/x', 'POST', { projectId: id, org: 'feature' })))
        expect(status).toBe(409)
        expect(body.code).toBe('project_busy')
        expect(body.heldBy.operation).toBe('git.commit')
      }
    } finally {
      if (handle.ok) await handle.release()
    }
  })

  it('refuses a push to a scratch org that another operation uses with 409 org_busy (R12.4)', async () => {
    scratchOrg()
    const { id } = await project()
    const run = await testsRoute.POST(req('/tests', 'POST', { org: 'feature', level: 'RunLocalTests' }))
    expect(run.status).toBe(202)
    const { status, body } = await json(await pushRoute.POST(req('/scratch/push', 'POST', { projectId: id, org: 'feature' })))
    expect(status).toBe(409)
    expect(body.code).toBe('org_busy')
  })
})

describe('POST /api/orgs/tests errors', () => {
  it('refuses a second Test_Run in the same org with 409 org_busy (R12.4)', async () => {
    const first = await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', level: 'RunLocalTests' }))
    expect(first.status).toBe(202)
    const { status, body } = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', classNames: ['MyTest'] })))
    expect(status).toBe(409)
    expect(body.code).toBe('org_busy')
  })

  it('rejects both or neither of a level and class names with 400 invalid_class_name', async () => {
    const both = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', level: 'RunLocalTests', classNames: ['A'] })))
    const neither = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa' })))
    for (const result of [both, neither]) {
      expect(result.status).toBe(400)
      expect(result.body).toMatchObject({ code: 'invalid_class_name', rule: 'selection' })
    }
  })

  it('returns 404 unknown_org for an org that is not authorized', async () => {
    const { status, body } = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'nobody', level: 'RunLocalTests' })))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_org')
  })

  it('maps a failed start to 502 cli_error and stores the failed operation', async () => {
    setOrgLifecycleGatewayForTests(failingLifecycleGateway('startTests', 'command_failed', 'apex run test failed'))
    const { status, body } = await json(await testsRoute.POST(req('/tests', 'POST', { org: 'sample-qa', level: 'RunLocalTests' })))
    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'cli_error', cliErrorKind: 'command_failed' })
    const stored = await storage.orgOperations.get(body.operationId)
    expect(stored).toMatchObject({ status: 'failed', errorMessage: 'apex run test failed' })
  })
})

// ---------------------------------------------------------------------------
// Sandboxes (R10.4, R11.7, R11.9, R11.10)

describe('POST /api/orgs/sandboxes errors', () => {
  const input = { productionOrg: PROD, name: 'Feat1', licenseType: 'DEVELOPER', confirmed: true }

  it('rejects a bad or duplicate name with 400 invalid_sandbox_name', async () => {
    for (const name of ['1bad', 'toolongname1', 'dev']) {
      const { status, body } = await json(await sandboxesRoute.POST(req('/sandboxes', 'POST', { ...input, name })))
      expect(status).toBe(400)
      expect(body.code).toBe('invalid_sandbox_name')
      expect(typeof body.rule).toBe('string')
    }
  })

  it('rejects an unknown license type, a bad description, a bad alias, and a bad label', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ licenseType: 'GOLD' }, 'invalid_license_type'],
      [{ description: '-flag' }, 'invalid_description'],
      [{ alias: '-bad' }, 'invalid_alias'],
      [{ saveAsEnvironment: { label: '' } }, 'invalid_label'],
    ]
    for (const [override, code] of cases) {
      const { status, body } = await json(await sandboxesRoute.POST(req('/sandboxes', 'POST', { ...input, ...override })))
      expect([status, body.code]).toEqual([400, code])
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('returns 409 org_unavailable with a reconnect plan for a disconnected production org', async () => {
    putSimulatedOrg(org({ username: 'expired-prod@example.com', alias: 'expiredprod', connectedStatus: 'RefreshTokenAuthError' }))
    const { status, body } = await json(await sandboxesRoute.GET(req('/sandboxes?productionOrg=expiredprod', 'GET')))
    expect(status).toBe(409)
    expect(body.code).toBe('org_unavailable')
    expect(body.reconnect).toBeTruthy()
  })

  it('returns 404 unknown_org for a production org that is not authorized', async () => {
    const { status, body } = await json(await sandboxesRoute.POST(req('/sandboxes', 'POST', { ...input, productionOrg: 'nobody' })))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_org')
  })
})

describe('/api/orgs/sandboxes/[name] errors', () => {
  const action = (typedName: string) => ({ productionOrg: PROD, typedName })

  it('rejects a name that breaks the rules with 400 invalid_sandbox_name', async () => {
    const { status, body } = await json(await refreshRoute.POST(req('/sandboxes/x/refresh', 'POST', action('bad-name')), named('bad-name')))
    expect([status, body.code]).toEqual([400, 'invalid_sandbox_name'])
  })

  it('starts nothing for a typed name that differs only in case or spacing (R11.9)', async () => {
    for (const typed of ['DEV', ' Dev', 'Dev ', '']) {
      const refresh = await json(await refreshRoute.POST(req('/sandboxes/Dev/refresh', 'POST', action(typed)), named('Dev')))
      const remove = await json(await sandboxRoute.DELETE(req('/sandboxes/Dev', 'DELETE', action(typed)), named('Dev')))
      expect([refresh.status, refresh.body.code]).toEqual([400, 'confirmation_mismatch'])
      expect([remove.status, remove.body.code]).toEqual([400, 'confirmation_mismatch'])
    }
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses to delete a sandbox that is not authorized with 409 sandbox_not_authorized and a reconnect plan (R11.7)', async () => {
    const { status, body } = await json(await sandboxRoute.DELETE(req('/sandboxes/Gone1', 'DELETE', action('Gone1')), named('Gone1')))
    expect(status).toBe(409)
    expect(body.code).toBe('sandbox_not_authorized')
    expect(body.reconnect).toBeTruthy()
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  /**
   * A sample sandbox `Feat2` whose copy is complete and which is authorized as
   * `sample-prod@opendeploy.sample.feat2`, set up through the sample gateway.
   * (The built-in sample sandboxes Dev, QA, UAT, and Hotfix are not used here:
   * their usernames do not follow `<production username>.<name>`, so the
   * service never finds them as authorized.)
   */
  async function authorizedSandbox() {
    const gateway = new SampleLifecycleGateway()
    setOrgLifecycleGatewayForTests(gateway)
    await gateway.startSandboxCreate({
      productionOrg: SAMPLE_DEV_HUB_USERNAME,
      name: 'Feat2',
      licenseType: 'DEVELOPER',
      description: null,
      alias: null,
      sourceSandboxName: null,
    })
    return (await gateway.resumeSandbox({ productionOrg: SAMPLE_DEV_HUB_USERNAME, name: 'Feat2' })).username
  }

  it('refuses a second refresh and a deletion while a refresh runs, naming it (R11.10, R12.4)', async () => {
    await authorizedSandbox()
    const first = await refreshRoute.POST(req('/sandboxes/Feat2/refresh', 'POST', action('Feat2')), named('Feat2'))
    expect(first.status).toBe(202)

    const again = await json(await refreshRoute.POST(req('/sandboxes/Feat2/refresh', 'POST', action('Feat2')), named('Feat2')))
    const remove = await json(await sandboxRoute.DELETE(req('/sandboxes/Feat2', 'DELETE', action('Feat2')), named('Feat2')))
    for (const result of [again, remove]) {
      expect(result.status).toBe(409)
      expect(result.body.code).toBe('org_busy')
      expect(result.body.blocker).toBeDefined()
    }
    expect(await storage.orgOperations.list('sample')).toHaveLength(1)
  })

  it('refuses to refresh or delete a sandbox whose org runs a Test_Run (R11.10)', async () => {
    const username = await authorizedSandbox()
    const run = await testsRoute.POST(req('/tests', 'POST', { org: username, level: 'RunLocalTests' }))
    expect(run.status).toBe(202)
    const refresh = await json(await refreshRoute.POST(req('/sandboxes/Feat2/refresh', 'POST', action('Feat2')), named('Feat2')))
    const remove = await json(await sandboxRoute.DELETE(req('/sandboxes/Feat2', 'DELETE', action('Feat2')), named('Feat2')))
    for (const result of [refresh, remove]) {
      expect(result.status).toBe(409)
      expect(result.body.code).toBe('org_busy')
    }
  })

  it('returns 400 not_production_org when the parent org is a sandbox', async () => {
    const { status, body } = await json(
      await sandboxRoute.DELETE(req('/sandboxes/Dev', 'DELETE', { productionOrg: 'sample-qa', typedName: 'Dev' }), named('Dev')),
    )
    expect([status, body.code]).toEqual([400, 'not_production_org'])
  })

  it('maps a rejected refresh to 502 cli_error with the message Salesforce reported (R11.11)', async () => {
    setOrgLifecycleGatewayForTests(failingLifecycleGateway('startSandboxRefresh', 'command_failed', 'Refresh interval not reached'))
    const { status, body } = await json(await refreshRoute.POST(req('/sandboxes/Dev/refresh', 'POST', action('Dev')), named('Dev')))
    expect(status).toBe(502)
    expect(body).toMatchObject({ code: 'cli_error', error: 'Refresh interval not reached' })
  })
})

// ---------------------------------------------------------------------------
// Host and Origin guard (proxy.ts, Req 1.5, 1.6)

const ORG_PATHS: [method: string, pathname: string][] = [
  ['GET', '/api/orgs'],
  ['GET', '/api/orgs/login'],
  ['POST', '/api/orgs/login'],
  ['DELETE', '/api/orgs/login'],
  ['POST', '/api/orgs/sample-dev/open'],
  ['GET', '/api/orgs/dev-hub'],
  ['PUT', '/api/orgs/dev-hub'],
  ['DELETE', '/api/orgs/dev-hub'],
  ['GET', '/api/orgs/dev-hub/quota'],
  ['GET', '/api/orgs/scratch'],
  ['POST', '/api/orgs/scratch'],
  ['DELETE', '/api/orgs/scratch'],
  ['POST', '/api/orgs/scratch/clean'],
  ['POST', '/api/orgs/scratch/push'],
  ['POST', '/api/orgs/scratch/pull'],
  ['POST', '/api/orgs/tests'],
  ['GET', '/api/orgs/sandboxes'],
  ['POST', '/api/orgs/sandboxes'],
  ['DELETE', '/api/orgs/sandboxes/Dev'],
  ['POST', '/api/orgs/sandboxes/Dev/refresh'],
  ['GET', '/api/orgs/operations'],
  ['GET', '/api/orgs/operations/abc'],
]

function guarded(method: string, pathname: string, headers: Record<string, string>) {
  return proxy(new NextRequest(`${ORIGIN}${pathname}`, { method, headers }))
}

const passes = (response: Response) => response.headers.get('x-middleware-next') === '1'

describe('proxy Host and Origin guard for /api/orgs/*', () => {
  it('lets local same-origin requests through on every path', () => {
    for (const [method, pathname] of ORG_PATHS) {
      for (const host of ['127.0.0.1:3000', 'localhost:3000']) {
        const response = guarded(method, pathname, { host, origin: `http://${host}` })
        expect(passes(response), `${method} ${pathname} via ${host}`).toBe(true)
      }
    }
  })

  it('rejects a foreign or rebinding Host with 403 on every path', async () => {
    for (const [method, pathname] of ORG_PATHS) {
      for (const host of ['evil.example:3000', '192.168.1.5:3000', '127.0.0.1:3001']) {
        const response = guarded(method, pathname, { host, origin: `http://${host}` })
        expect(response.status, `${method} ${pathname} via ${host}`).toBe(403)
        expect(passes(response)).toBe(false)
        expect(typeof (await response.json()).error).toBe('string')
      }
    }
  })

  it('rejects state-changing requests with a foreign or missing Origin with 403', () => {
    for (const [method, pathname] of ORG_PATHS.filter(([m]) => m !== 'GET')) {
      for (const origin of ['https://evil.example', 'http://localhost:3000', null]) {
        const headers: Record<string, string> = { host: '127.0.0.1:3000' }
        if (origin) headers.origin = origin
        const response = guarded(method, pathname, headers)
        expect(response.status, `${method} ${pathname} from ${origin}`).toBe(403)
      }
    }
  })

  it('allows reads with a foreign Origin, which the browser cannot read back', () => {
    for (const [method, pathname] of ORG_PATHS.filter(([m]) => m === 'GET')) {
      expect(passes(guarded(method, pathname, { host: '127.0.0.1:3000', origin: 'https://evil.example' }))).toBe(true)
    }
  })
})
