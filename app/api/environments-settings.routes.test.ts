import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cliErrorStatus } from '@/lib/api/errors'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { OrgGatewayError, setOrgGatewayForTests, type AuthorizedOrg, type ChangeListing, type CliError } from '@/lib/salesforce'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

import * as orgsRoute from './orgs/route'
import * as environmentsRoute from './environments/route'
import * as environmentRoute from './environments/[id]/route'
import * as orderRoute from './environments/order/route'
import * as changesRoute from './environments/[id]/changes/route'
import * as settingsRoute from './settings/route'

/** The sample gateway with switches to fail calls and count listings. */
class TestGateway extends SampleOrgGateway {
  listOrgsError: CliError | null = null
  listChangesError: CliError | null = null
  listOrgsCalls = 0
  listChangesCalls = 0

  override async listOrgs(): Promise<AuthorizedOrg[]> {
    this.listOrgsCalls++
    if (this.listOrgsError) throw new OrgGatewayError(this.listOrgsError)
    return super.listOrgs()
  }

  override async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    this.listChangesCalls++
    if (this.listChangesError) throw new OrgGatewayError(this.listChangesError)
    return super.listChanges(org, options)
  }
}

const BASE = 'http://127.0.0.1:3000'
const DEV = 'sample-dev@opendeploy.sample'
const QA = 'sample-qa@opendeploy.sample'

let gateway: TestGateway
let previousOrgSource: string | undefined

function ctx(id: string) {
  return { params: Promise.resolve({ id }) }
}

function json(method: string, path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function save(username: string, label: string) {
  const response = await environmentsRoute.POST(json('POST', '/api/environments', { username, label }))
  return { response, body: await response.json() }
}

beforeEach(() => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  setStorageForTests(new MemoryStorage())
  gateway = new TestGateway()
  setOrgGatewayForTests(gateway)
})

afterEach(() => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  resetOrgRegistryForTests()
  setOrgDetailServiceForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

describe('CLI error mapping', () => {
  it('maps each CLI error kind to its status', () => {
    expect(cliErrorStatus('not_installed')).toBe(503)
    expect(cliErrorStatus('timeout')).toBe(504)
    expect(cliErrorStatus('command_failed')).toBe(502)
    expect(cliErrorStatus('bad_output')).toBe(502)
  })
})

describe('GET /api/orgs', () => {
  it('lists authorized orgs with type, status, and saved environment', async () => {
    await save(DEV, 'Dev')
    const response = await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.orgs).toHaveLength(5)
    const dev = body.orgs.find((org: { username: string }) => org.username === DEV)
    expect(dev).toMatchObject({
      alias: 'sample-dev',
      orgType: 'sandbox',
      connectedStatus: 'Connected',
      isDevHub: false,
      isExpired: false,
      expirationDate: null,
    })
    expect(dev.environment.label).toBe('Dev')
    const prod = body.orgs.find((org: { alias: string }) => org.alias === 'sample-prod')
    expect(prod).toMatchObject({ orgType: 'production', isDevHub: true, environment: null })
  })

  it('reuses the org list and re-reads it with ?refresh=1', async () => {
    await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    expect(gateway.listOrgsCalls).toBe(1)
    await orgsRoute.GET(new Request(`${BASE}/api/orgs?refresh=1`))
    expect(gateway.listOrgsCalls).toBe(2)
  })

  it('returns 503 with the install link when the CLI is not installed', async () => {
    gateway.listOrgsError = { kind: 'not_installed', name: 'NotInstalled', message: 'sf not found' }
    const response = await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.code).toBe('cli_not_installed')
    expect(body.installUrl).toMatch(/^https:\/\//)
  })

  it('returns 504 on a CLI timeout and 502 with the CLI message on a failed command', async () => {
    gateway.listOrgsError = { kind: 'timeout', name: 'Timeout', message: 'timed out' }
    const timeout = await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    expect(timeout.status).toBe(504)
    expect((await timeout.json()).error).toBe('The Salesforce CLI did not respond in time.')

    gateway.listOrgsError = { kind: 'command_failed', name: 'AuthError', message: 'No authorization information found' }
    const failed = await orgsRoute.GET(new Request(`${BASE}/api/orgs`))
    expect(failed.status).toBe(502)
    expect(await failed.json()).toMatchObject({ error: 'No authorization information found', cliErrorName: 'AuthError' })
  })
})

describe('/api/environments', () => {
  it('saves an authorized org and lists it with its availability', async () => {
    const { response, body } = await save(DEV, '  Dev  ')
    expect(response.status).toBe(201)
    expect(body.environment).toMatchObject({ username: DEV, label: 'Dev', orgType: 'sandbox', mode: 'sample' })

    const list = await environmentsRoute.GET(new Request(`${BASE}/api/environments`))
    expect(list.status).toBe(200)
    const { environments } = await list.json()
    expect(environments).toHaveLength(1)
    expect(environments[0].availability).toEqual({ available: true })
  })

  it('rejects invalid labels with the broken rule (400)', async () => {
    const empty = await save(DEV, '   ')
    expect(empty.response.status).toBe(400)
    expect(empty.body).toMatchObject({ code: 'invalid_label', rule: 'empty' })

    const long = await save(DEV, 'x'.repeat(41))
    expect(long.body).toMatchObject({ code: 'invalid_label', rule: 'too_long' })

    await save(DEV, 'Dev')
    const duplicate = await save(QA, 'dev')
    expect(duplicate.response.status).toBe(400)
    expect(duplicate.body).toMatchObject({ code: 'invalid_label', rule: 'duplicate' })
  })

  it('returns 409 for an org saved twice and 400 for an org that is not authorized', async () => {
    await save(DEV, 'Dev')
    const twice = await save(DEV, 'Dev 2')
    expect(twice.response.status).toBe(409)
    expect(twice.body.code).toBe('org_already_saved')

    const unknown = await save('nobody@example.com', 'Nobody')
    expect(unknown.response.status).toBe(400)
    expect(unknown.body.code).toBe('org_not_authorized')
  })

  it('validates the request body at the boundary', async () => {
    const notJson = await environmentsRoute.POST(json('POST', '/api/environments', '{not json'))
    expect(notJson.status).toBe(400)
    const missing = await environmentsRoute.POST(json('POST', '/api/environments', { label: 'Dev' }))
    expect(missing.status).toBe(400)
    expect((await missing.json()).code).toBe('invalid_body')
    const wrongType = await environmentsRoute.POST(json('POST', '/api/environments', { username: DEV, label: 7 }))
    expect(wrongType.status).toBe(400)
  })
})

describe('/api/environments/[id]', () => {
  it('renames an environment and applies the label rules', async () => {
    const dev = (await save(DEV, 'Dev')).body.environment
    await save(QA, 'QA')

    const renamed = await environmentRoute.PATCH(json('PATCH', `/api/environments/${dev.id}`, { label: 'Development' }), ctx(dev.id))
    expect(renamed.status).toBe(200)
    expect((await renamed.json()).environment.label).toBe('Development')

    const clash = await environmentRoute.PATCH(json('PATCH', `/api/environments/${dev.id}`, { label: 'qa' }), ctx(dev.id))
    expect(clash.status).toBe(400)
    expect((await clash.json()).rule).toBe('duplicate')

    const missing = await environmentRoute.PATCH(json('PATCH', '/api/environments/nope', { label: 'X' }), ctx('nope'))
    expect(missing.status).toBe(404)
  })

  it('removes an environment, and a second removal is 404', async () => {
    const dev = (await save(DEV, 'Dev')).body.environment
    const removed = await environmentRoute.DELETE(new Request(`${BASE}/api/environments/${dev.id}`, { method: 'DELETE' }), ctx(dev.id))
    expect(removed.status).toBe(200)

    const list = await (await environmentsRoute.GET(new Request(`${BASE}/api/environments`))).json()
    expect(list.environments).toHaveLength(0)

    const again = await environmentRoute.DELETE(new Request(`${BASE}/api/environments/${dev.id}`, { method: 'DELETE' }), ctx(dev.id))
    expect(again.status).toBe(404)
  })
})

describe('PUT /api/environments/order', () => {
  it('saves a new pipeline order and rejects an incomplete one', async () => {
    const dev = (await save(DEV, 'Dev')).body.environment
    const qa = (await save(QA, 'QA')).body.environment

    const reordered = await orderRoute.PUT(json('PUT', '/api/environments/order', { ids: [qa.id, dev.id] }))
    expect(reordered.status).toBe(200)
    expect((await reordered.json()).environments.map((env: { id: string }) => env.id)).toEqual([qa.id, dev.id])

    const partial = await orderRoute.PUT(json('PUT', '/api/environments/order', { ids: [qa.id] }))
    expect(partial.status).toBe(400)
    expect((await partial.json()).code).toBe('invalid_order')

    const bad = await orderRoute.PUT(json('PUT', '/api/environments/order', { ids: 'nope' }))
    expect(bad.status).toBe(400)
    expect((await bad.json()).code).toBe('invalid_body')
  })
})

describe('GET /api/environments/[id]/changes', () => {
  it('lists changes, reuses the listing, and queries again with ?refresh=1', async () => {
    const dev = (await save(DEV, 'Dev')).body.environment
    const url = `${BASE}/api/environments/${dev.id}/changes`

    const first = await changesRoute.GET(new Request(url), ctx(dev.id))
    expect(first.status).toBe(200)
    const body = await first.json()
    expect(body.changes.length).toBeGreaterThan(0)
    expect(body.windowDays).toBe(30)
    expect(typeof body.fetchedAt).toBe('string')
    expect(body.changes[0].id).toMatch(/^[A-Za-z]+:/)

    await changesRoute.GET(new Request(url), ctx(dev.id))
    expect(gateway.listChangesCalls).toBe(1)
    await changesRoute.GET(new Request(`${url}?refresh=1`), ctx(dev.id))
    expect(gateway.listChangesCalls).toBe(2)
  })

  it('returns 404 for an unknown environment and 409 for a removed one', async () => {
    const unknown = await changesRoute.GET(new Request(`${BASE}/api/environments/nope/changes`), ctx('nope'))
    expect(unknown.status).toBe(404)

    const dev = (await save(DEV, 'Dev')).body.environment
    await environmentRoute.DELETE(new Request(`${BASE}/api/environments/${dev.id}`, { method: 'DELETE' }), ctx(dev.id))
    const removed = await changesRoute.GET(new Request(`${BASE}/api/environments/${dev.id}/changes`), ctx(dev.id))
    expect(removed.status).toBe(409)
    expect((await removed.json()).code).toBe('environment_removed')
  })

  it('returns the CLI error message with 502 when the org cannot be queried', async () => {
    const dev = (await save(DEV, 'Dev')).body.environment
    gateway.listChangesError = { kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }
    const response = await changesRoute.GET(new Request(`${BASE}/api/environments/${dev.id}/changes?refresh=1`), ctx(dev.id))
    expect(response.status).toBe(502)
    expect((await response.json()).error).toBe('Session expired or invalid')
  })
})

describe('/api/settings', () => {
  it('returns the default window of 30 days', async () => {
    const response = await settingsRoute.GET()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ settings: { recentChangesWindowDays: 30, showManagedComponents: false } })
  })

  it('saves showManagedComponents without changing the window', async () => {
    await settingsRoute.PUT(json('PUT', '/api/settings', { recentChangesWindowDays: 12 }))
    const response = await settingsRoute.PUT(json('PUT', '/api/settings', { showManagedComponents: true }))
    expect(response.status).toBe(200)
    expect((await response.json()).settings).toEqual({ recentChangesWindowDays: 12, showManagedComponents: true })
  })

  it('saves a window within 1–365', async () => {
    for (const days of [1, 90, 365]) {
      const response = await settingsRoute.PUT(json('PUT', '/api/settings', { recentChangesWindowDays: days }))
      expect(response.status).toBe(200)
      expect((await response.json()).settings.recentChangesWindowDays).toBe(days)
    }
  })

  it('rejects values outside 1–365 and keeps the previous window', async () => {
    await settingsRoute.PUT(json('PUT', '/api/settings', { recentChangesWindowDays: 45 }))
    for (const value of [0, 366, -5, 2.5, '30', null]) {
      const response = await settingsRoute.PUT(json('PUT', '/api/settings', { recentChangesWindowDays: value }))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.code).toBe('invalid_window')
      expect(body.settings.recentChangesWindowDays).toBe(45)
    }
    expect(await (await settingsRoute.GET()).json()).toEqual({
      settings: { recentChangesWindowDays: 45, showManagedComponents: false },
    })
  })
})
