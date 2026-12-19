/**
 * Basic checks of the login, open, Dev Hub, and quota routes (org-lifecycle
 * R1.3, R1.7, R1.8, R1.10, R1.14, R3.3, R3.4, R3.6, R4.1, R4.4, R5.6) in
 * sample mode on MemoryStorage, plus the error code mapping in
 * `lib/api/org-lifecycle-errors.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as openRoute from '@/app/api/orgs/[username]/open/route'
import * as quotaRoute from '@/app/api/orgs/dev-hub/quota/route'
import * as devHubRoute from '@/app/api/orgs/dev-hub/route'
import * as loginRoute from '@/app/api/orgs/login/route'
import { orgLifecycleErrorResponse, orgLifecycleErrorStatus } from '@/lib/api/org-lifecycle-errors'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { resetOrgLifecycleGatewayForTests, setOrgLifecycleGatewayForTests, type LoginInput, type LoginResult } from '@/lib/orgs'
import { getLoginManager, resetLoginManagerForTests } from '@/lib/orgs/login'
import { SampleLifecycleGateway } from '@/lib/orgs/sample-gateway'
import { resetOrgLifecycleServiceForTests } from '@/lib/orgs/service'
import { OrgGatewayError, setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/orgs'

function req(pathname: string, method = 'GET', body?: unknown): Request {
  return new Request(`${BASE}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

/** A sample gateway whose login stays in the browser until it is aborted. */
class WaitingLoginGateway extends SampleLifecycleGateway {
  override login(input: LoginInput): Promise<LoginResult> {
    return new Promise((_resolve, reject) => {
      input.signal?.addEventListener('abort', () =>
        reject(new OrgGatewayError({ kind: 'canceled', name: 'Canceled', message: 'canceled' })),
      )
    })
  }
}

let previousOrgSource: string | undefined

function resetAll() {
  resetLoginManagerForTests()
  resetOrgLifecycleServiceForTests()
  resetOrgLifecycleGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(() => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  setStorageForTests(new MemoryStorage())
  resetAll()
})

afterEach(async () => {
  await getLoginManager().settled()
  resetAll()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

describe('org lifecycle error mapping', () => {
  it('maps validation, lookup, conflict, and CLI codes to statuses', () => {
    expect(orgLifecycleErrorStatus('invalid_alias')).toBe(400)
    expect(orgLifecycleErrorStatus('not_dev_hub')).toBe(400)
    expect(orgLifecycleErrorStatus('confirmation_mismatch')).toBe(400)
    expect(orgLifecycleErrorStatus('unknown_org')).toBe(404)
    expect(orgLifecycleErrorStatus('login_in_progress')).toBe(409)
    expect(orgLifecycleErrorStatus('devhub_unavailable')).toBe(409)
    expect(orgLifecycleErrorStatus('cli_error')).toBe(502)
    expect(orgLifecycleErrorStatus('cli_error', 'not_installed')).toBe(503)
  })

  it('sends the CLI error kind but never its payload', async () => {
    const response = orgLifecycleErrorResponse({
      code: 'cli_error',
      message: 'limits failed',
      cliError: { kind: 'command_failed', name: 'X', message: 'limits failed', payload: { result: { secret: 1 } } },
    })
    const { status, body } = await json(response)
    expect(status).toBe(502)
    expect(body).toEqual({ code: 'cli_error', error: 'limits failed', cliErrorKind: 'command_failed' })
  })
})

describe('/api/orgs/login', () => {
  it('rejects an invalid alias and an unknown login type with 400', async () => {
    const alias = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'production', alias: '-bad' })))
    expect(alias.status).toBe(400)
    expect(alias.body.code).toBe('invalid_alias')
    const type = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'other', alias: 'ok' })))
    expect(type.status).toBe(400)
    expect(type.body.code).toBe('invalid_login_type')
  })

  it('starts a login, refuses a second one, and cancels the waiting one', async () => {
    setOrgLifecycleGatewayForTests(new WaitingLoginGateway())
    const started = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'sandbox', alias: 'feature' })))
    expect(started.status).toBe(202)
    expect(started.body).toMatchObject({ state: 'waiting', alias: 'feature' })

    const second = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'production', alias: 'other' })))
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ code: 'login_in_progress', waitingAlias: 'feature' })

    expect((await json(await loginRoute.GET())).body.state).toBe('waiting')

    const missing = await loginRoute.DELETE(req('/login', 'DELETE'))
    expect(missing.status).toBe(400)

    const canceled = await json(await loginRoute.DELETE(req(`/login?id=${started.body.id}`, 'DELETE')))
    expect(canceled.status).toBe(200)
    expect(canceled.body.state).toBe('canceled')
  })

  it('reports a successful login through GET', async () => {
    const started = await json(await loginRoute.POST(req('/login', 'POST', { loginType: 'production', alias: 'newone' })))
    expect(started.status).toBe(202)
    await getLoginManager().settled()
    const state = await json(await loginRoute.GET())
    expect(state.body).toMatchObject({ state: 'succeeded', org: { alias: 'newone' } })
  })
})

describe('/api/orgs/[username]/open', () => {
  const ctx = (username: string) => ({ params: Promise.resolve({ username }) })

  it('opens a known org without returning a URL', async () => {
    const { status, body } = await json(await openRoute.POST(req('/sample-dev/open', 'POST'), ctx('sample-dev')))
    expect(status).toBe(200)
    expect(body).toEqual({ opened: true })
  })

  it('returns 404 unknown_org for an org that is not authorized', async () => {
    const { status, body } = await json(await openRoute.POST(req('/nobody/open', 'POST'), ctx('nobody@example.com')))
    expect(status).toBe(404)
    expect(body.code).toBe('unknown_org')
  })
})

describe('/api/orgs/dev-hub and /quota', () => {
  it('designates, reads the quota, and clears the Dev Hub', async () => {
    const empty = await json(await devHubRoute.GET(req('/dev-hub')))
    expect(empty.body.designation).toBeNull()
    expect((await json(await quotaRoute.GET(req('/dev-hub/quota')))).body.code).toBe('devhub_missing')

    const notHub = await json(await devHubRoute.PUT(req('/dev-hub', 'PUT', { username: 'sample-dev@opendeploy.sample' })))
    expect(notHub.status).toBe(400)
    expect(notHub.body.code).toBe('not_dev_hub')

    const designated = await json(await devHubRoute.PUT(req('/dev-hub', 'PUT', { username: SAMPLE_DEV_HUB_USERNAME })))
    expect(designated.status).toBe(200)
    expect(designated.body.designation.username).toBe(SAMPLE_DEV_HUB_USERNAME)
    expect(designated.body.quota.ok).toBe(true)

    const quota = await json(await quotaRoute.GET(req('/dev-hub/quota?refresh=1')))
    expect(quota.status).toBe(200)
    expect(quota.body.gate.allowed).toBe(true)

    const cleared = await json(await devHubRoute.DELETE())
    expect(cleared.status).toBe(200)
    expect(cleared.body.designation).toBeNull()
  })

  it('rejects a body without a username', async () => {
    const response = await devHubRoute.PUT(req('/dev-hub', 'PUT', {}))
    expect(response.status).toBe(400)
  })
})
