/**
 * Route tests for stored Org_Details (org-metadata-cache task 7.2): each
 * route that returns an Org_Detail answers fresh, stale, missing, refresh,
 * and failed-with-copy requests with the right data and
 * `detail: { readAt, stale, refreshing, refreshError? }` (R2.1, R2.2, R2.3,
 * R3.6, R3.8, R7.1). Sample mode on MemoryStorage, with a fake clock on the
 * process-wide OrgDetailService.
 *
 * The service is wrapped so each loader call is counted (a fresh copy runs no
 * load, R2.1) and can be made to fail after a copy is stored. The failure is a
 * gateway error whose message holds a bearer token, so the test also checks
 * that `refreshError.message` reaches the browser redacted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as describeRoute from '@/app/api/data/describe/route'
import * as objectsRoute from '@/app/api/data/objects/route'
import * as changesRoute from '@/app/api/environments/[id]/changes/route'
import * as environmentsRoute from '@/app/api/environments/route'
import * as quotaRoute from '@/app/api/orgs/dev-hub/quota/route'
import * as devHubRoute from '@/app/api/orgs/dev-hub/route'
import * as orgsRoute from '@/app/api/orgs/route'
import * as sandboxesRoute from '@/app/api/orgs/sandboxes/route'
import * as scratchRoute from '@/app/api/orgs/scratch/route'
import { resetConfigForTests } from '@/lib/config'
import { resetDataGatewayForTests } from '@/lib/data-migration'
import { resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import { resetOrgRegistryForTests } from '@/lib/environments/registry'
import { FRESHNESS_MS, type DetailKind } from '@/lib/org-details/kinds'
import { setOrgDetailServiceForTests, type OrgDetailService } from '@/lib/org-details/service'
import { memoryOrgDetailService } from '@/lib/org-details/testing'
import { resetOrgLifecycleGatewayForTests } from '@/lib/orgs'
import { resetOrgLifecycleServiceForTests } from '@/lib/orgs/service'
import { OrgGatewayError, setOrgGatewayForTests } from '@/lib/salesforce'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000'
const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const START = Date.parse('2026-01-01T00:00:00.000Z')
const MINUTE = 60_000
/** Longer than every Freshness_Limit these routes use (24 hours at most). */
const PAST_EVERY_LIMIT = 25 * 60 * MINUTE
const SECRET = 'abcDEF123-secret-token-value'

/* ------------------------------------------------- instrumented service */

type FailRule = (kind: DetailKind, scope: string) => boolean

/** Wraps an OrgDetailService: counts loader calls and fails the ones `failWhen` matches. */
function instrumented(inner: OrgDetailService) {
  const state = { loads: [] as DetailKind[], failWhen: (() => false) as FailRule }
  const service: OrgDetailService = {
    get(kind, scope, key, load, options) {
      const wrapped: typeof load = async () => {
        state.loads.push(kind)
        if (state.failWhen(kind, scope)) {
          throw new OrgGatewayError({ kind: 'command_failed', name: 'SfError', message: `Read failed. Authorization: Bearer ${SECRET}` })
        }
        return load()
      }
      return inner.get(kind, scope, key, wrapped, options)
    },
    peek: (kind, scope, key) => inner.peek(kind, scope, key),
    invalidate: (kind, scope, key) => inner.invalidate(kind, scope, key),
    mergeObjectFlags: (username, summary) => inner.mergeObjectFlags(username, summary),
    resolveUsername: (target, load, options) => inner.resolveUsername(target, load, options),
  }
  return { service, state }
}

/* ------------------------------------------------------------- set up */

let storage: MemoryStorage
let previousOrgSource: string | undefined
let nowMs = START
let details: ReturnType<typeof instrumented>
let prodEnvId: string
let devEnvId: string

const iso = (ms: number) => new Date(ms).toISOString()

function resetAll() {
  resetDataMigrationServiceForTests()
  resetDataGatewayForTests()
  resetOrgLifecycleServiceForTests()
  resetOrgLifecycleGatewayForTests()
  setOrgGatewayForTests(null)
  resetOrgRegistryForTests()
  resetSimulatedOrgsForTests()
}

beforeEach(async () => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
  nowMs = START
  details = instrumented(memoryOrgDetailService({ mode: 'sample', now: () => new Date(nowMs) }))
  setOrgDetailServiceForTests(details.service)
  // After the service: the sample data gateway takes the process-wide service when it is created.
  resetAll()
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', PROD, 'production')).id
  devEnvId = (await env('Dev', DEV, 'sandbox')).id
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
})

afterEach(() => {
  resetAll()
  setOrgDetailServiceForTests()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

/* ------------------------------------------------------------- routes */

/** A body without Read_Time fields, for comparing the data a route returns. */
function withoutReadTimes(value: unknown): unknown {
  const dropped = new Set(['detail', 'scratchOrgsDetail', 'readAt', 'fetchedAt'])
  return JSON.parse(JSON.stringify(value, (k, v) => (dropped.has(k) ? undefined : v)))
}

type RouteCase = {
  name: string
  /** The kinds whose reads this route's `detail` reports. */
  kinds: DetailKind[]
  call(query: string): Promise<Response>
  /** The Org_Detail data in the body. */
  data(body: Record<string, unknown>): unknown
}

const ROUTES: RouteCase[] = [
  {
    name: 'GET /api/environments',
    kinds: ['org_list'],
    call: (q) => environmentsRoute.GET(new Request(`${BASE}/api/environments${q}`)),
    data: (body) => withoutReadTimes(body.environments),
  },
  {
    name: 'GET /api/environments/[id]/changes',
    kinds: ['change_listing'],
    call: (q) =>
      changesRoute.GET(new Request(`${BASE}/api/environments/${devEnvId}/changes${q}`), {
        params: Promise.resolve({ id: devEnvId }),
      }),
    data: (body) => withoutReadTimes({ tracking: body.tracking, changes: body.changes }),
  },
  {
    name: 'GET /api/orgs',
    kinds: ['org_list'],
    call: (q) => orgsRoute.GET(new Request(`${BASE}/api/orgs${q}`)),
    data: (body) => withoutReadTimes(body.orgs),
  },
  {
    name: 'GET /api/orgs/dev-hub',
    kinds: ['dev_hub_quota'],
    call: (q) => devHubRoute.GET(new Request(`${BASE}/api/orgs/dev-hub${q}`)),
    data: (body) => withoutReadTimes({ quota: body.quota, scratchOrgs: body.scratchOrgs }),
  },
  {
    name: 'GET /api/orgs/dev-hub/quota',
    kinds: ['dev_hub_quota'],
    call: (q) => quotaRoute.GET(new Request(`${BASE}/api/orgs/dev-hub/quota${q}`)),
    data: (body) => withoutReadTimes(body),
  },
  {
    name: 'GET /api/orgs/scratch',
    kinds: ['scratch_org_list'],
    call: (q) => scratchRoute.GET(new Request(`${BASE}/api/orgs/scratch${q}`)),
    data: (body) => withoutReadTimes(body.scratchOrgs),
  },
  {
    name: 'GET /api/orgs/sandboxes',
    kinds: ['sandbox_list'],
    call: (q) => sandboxesRoute.GET(new Request(`${BASE}/api/orgs/sandboxes?productionOrg=sample-prod${q.replace('?', '&')}`)),
    data: (body) => withoutReadTimes(body.sandboxes),
  },
  {
    name: 'GET /api/data/objects',
    kinds: ['object_list'],
    call: (q) =>
      objectsRoute.GET(new Request(`${BASE}/api/data/objects?source=${prodEnvId}&target=${devEnvId}${q.replace('?', '&')}`)),
    data: (body) => withoutReadTimes(body.objects),
  },
  {
    name: 'GET /api/data/describe',
    kinds: ['object_describe'],
    call: (q) =>
      describeRoute.GET(
        new Request(`${BASE}/api/data/describe?source=${prodEnvId}&target=${devEnvId}&object=Account${q.replace('?', '&')}`),
      ),
    data: (body) => withoutReadTimes(body),
  },
]

async function get(route: RouteCase, query = '') {
  const response = await route.call(query)
  const body = (await response.json()) as Record<string, unknown> & {
    detail?: { readAt: string; stale: boolean; refreshing: boolean; refreshError?: { kind: string; message: string } }
  }
  return { status: response.status, body }
}

const loadsOf = (kinds: DetailKind[]) => details.state.loads.filter((kind) => kinds.includes(kind)).length

/* -------------------------------------------------------------- tests */

describe('Org_Detail routes in sample mode', () => {
  it('pins the Freshness_Limits these tests step past', () => {
    for (const route of ROUTES) for (const kind of route.kinds) expect(FRESHNESS_MS[kind]).toBeLessThan(PAST_EVERY_LIMIT)
  })

  describe.each(ROUTES)('$name', (route) => {
    it('reads a missing detail and returns it with its Read_Time (R2.3)', async () => {
      const { status, body } = await get(route)
      expect(status).toBe(200)
      expect(loadsOf(route.kinds)).toBeGreaterThan(0)
      expect(body.detail).toEqual({ readAt: iso(START), stale: false, refreshing: false })
    })

    it('returns a fresh Stored_Copy without loading (R2.1)', async () => {
      const first = await get(route)
      const loads = details.state.loads.length
      nowMs = START + MINUTE

      const second = await get(route)
      expect(second.status).toBe(200)
      expect(details.state.loads.length).toBe(loads)
      expect(second.body.detail).toEqual({ readAt: iso(START), stale: false, refreshing: false })
      expect(route.data(second.body)).toEqual(route.data(first.body))
    })

    it('returns a stale copy at once and refreshes it in the background (R2.2, R2.7)', async () => {
      const first = await get(route)
      const loads = loadsOf(route.kinds)
      nowMs = START + PAST_EVERY_LIMIT

      const stale = await get(route)
      expect(stale.status).toBe(200)
      expect(stale.body.detail).toMatchObject({ readAt: iso(START), stale: true, refreshing: true })
      expect(route.data(stale.body)).toEqual(route.data(first.body))

      await vi.waitFor(async () => {
        const next = await get(route)
        expect(next.body.detail).toEqual({ readAt: iso(START + PAST_EVERY_LIMIT), stale: false, refreshing: false })
      })
      expect(loadsOf(route.kinds)).toBeGreaterThan(loads)
    })

    it('reads again on ?refresh=1 regardless of age (R3.6)', async () => {
      await get(route)
      const loads = loadsOf(route.kinds)
      nowMs = START + MINUTE

      const refreshed = await get(route, '?refresh=1')
      expect(refreshed.status).toBe(200)
      expect(loadsOf(route.kinds)).toBeGreaterThan(loads)
      expect(refreshed.body.detail).toEqual({ readAt: iso(START + MINUTE), stale: false, refreshing: false })
    })

    it('answers a failed refresh with the Stored_Copy and a redacted refreshError (R3.8, R7.1)', async () => {
      const first = await get(route)
      nowMs = START + MINUTE
      details.state.failWhen = (kind) => route.kinds.includes(kind)

      const failed = await get(route, '?refresh=1')
      expect(failed.status).toBe(200)
      expect(route.data(failed.body)).toEqual(route.data(first.body))
      expect(failed.body.detail).toMatchObject({ readAt: iso(START), refreshError: { kind: 'command_failed' } })
      const message = failed.body.detail?.refreshError?.message ?? ''
      expect(message).toContain('Read failed.')
      expect(message).toContain('[redacted]')
      expect(JSON.stringify(failed.body)).not.toContain(SECRET)
    })
  })

  it('GET /api/data/objects reports the older Read_Time of the two orgs (R3.1)', async () => {
    const objects = ROUTES.find((route) => route.name === 'GET /api/data/objects')!
    await get(objects)
    nowMs = START + MINUTE
    // Only the target org's Object_List fails: the source copy is new, the target copy is old.
    details.state.failWhen = (kind, scope) => kind === 'object_list' && scope === DEV

    const { status, body } = await get(objects, '?refresh=1')
    expect(status).toBe(200)
    expect(body.detail).toMatchObject({ readAt: iso(START), refreshError: { kind: 'command_failed' } })

    details.state.failWhen = () => false
    const refreshed = await get(objects, '?refresh=1')
    expect(refreshed.body.detail).toEqual({ readAt: iso(START + MINUTE), stale: false, refreshing: false })
  })

  it('GET /api/orgs/dev-hub combines its sections: the oldest Read_Time and the failed one', async () => {
    const devHub = ROUTES.find((route) => route.name === 'GET /api/orgs/dev-hub')!
    await get(devHub)
    nowMs = START + MINUTE
    details.state.failWhen = (kind) => kind === 'scratch_org_list'

    const { status, body } = await get(devHub, '?refresh=1')
    expect(status).toBe(200)
    // The Org_List and quota were read again; the scratch org list kept its copy.
    expect(body.detail).toMatchObject({ readAt: iso(START), refreshError: { kind: 'command_failed' } })
    expect(body.scratchOrgs).toMatchObject({ ok: true })
    expect((body.quota as { value: { readAt: string } }).value.readAt).toBe(iso(START + MINUTE))
  })
})
