/**
 * Focused checks of the comparison routes (bulk-data-migration task 13.3) in
 * sample mode on MemoryStorage: request validation and the not-found paths.
 * Happy paths and the full error matrix are covered by task 13.4.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import * as copyRoute from '@/app/api/data/comparisons/[id]/copy/route'
import * as exportRoute from '@/app/api/data/comparisons/[id]/export/route'
import * as comparisonRoute from '@/app/api/data/comparisons/[id]/route'
import * as comparisonsRoute from '@/app/api/data/comparisons/route'
import { resetConfigForTests } from '@/lib/config'
import { resetDataMigrationServiceForTests } from '@/lib/data-migration/service'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'

const BASE = 'http://127.0.0.1:3000/api/data/comparisons'
const MISSING = '00000000-0000-4000-8000-000000000000'

function req(pathname: string, method = 'GET', body?: string): Request {
  return new Request(`${BASE}${pathname}`, { method, headers: { 'content-type': 'application/json' }, body })
}

const params = (id: string) => ({ params: Promise.resolve({ id }) })

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

let previousOrgSource: string | undefined

beforeEach(() => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  setStorageForTests(new MemoryStorage())
  resetDataMigrationServiceForTests()
})

afterEach(() => {
  resetDataMigrationServiceForTests()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

describe('GET /api/data/comparisons', () => {
  it('lists no comparisons on empty storage', async () => {
    expect(await json(await comparisonsRoute.GET(req('')))).toEqual({ status: 200, body: { comparisons: [] } })
  })

  it('rejects a limit that is not a positive whole number', async () => {
    const { status, body } = await json(await comparisonsRoute.GET(req('?limit=0')))
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_query')
  })
})

describe('POST /api/data/comparisons', () => {
  it('rejects a body that is neither a plan nor a one-object comparison', async () => {
    const { status, body } = await json(await comparisonsRoute.POST(req('', 'POST', JSON.stringify({ object: 'Account' }))))
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_body')
  })

  it('maps an unknown plan to 404 not_found', async () => {
    const { status, body } = await json(await comparisonsRoute.POST(req('', 'POST', JSON.stringify({ planId: MISSING }))))
    expect(status).toBe(404)
    expect(body.code).toBe('not_found')
  })
})

describe('comparison by id', () => {
  it('returns 404 for an unknown comparison', async () => {
    const { status, body } = await json(await comparisonRoute.GET(req(`/${MISSING}`), params(MISSING)))
    expect(status).toBe(404)
    expect(body.code).toBe('not_found')
  })

  it('rejects a negative offset', async () => {
    const { status, body } = await json(await comparisonRoute.GET(req(`/${MISSING}?offset=-1`), params(MISSING)))
    expect(status).toBe(400)
    expect(body.code).toBe('invalid_query')
  })

  it('export and copy return 404 for an unknown comparison', async () => {
    const exported = await json(await exportRoute.GET(req(`/${MISSING}/export`), params(MISSING)))
    expect(exported).toMatchObject({ status: 404, body: { code: 'not_found' } })
    const copied = await json(await copyRoute.POST(req(`/${MISSING}/copy`, 'POST'), params(MISSING)))
    expect(copied).toMatchObject({ status: 404, body: { code: 'not_found' } })
  })
})
