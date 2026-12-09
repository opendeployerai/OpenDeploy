// Catalog and Error_Code snapshot (task 18.3; R17.4, R28.3).
//
// Compares the `tools/list` names (in order) and `ERROR_CODES` with the
// committed `mcp/catalog.snapshot.json`, so any change to the public surface
// shows up in review. To update the snapshot deliberately, run:
//
//   UPDATE_MCP_CATALOG_SNAPSHOT=1 npx vitest run mcp/catalog.snapshot.test.ts
//   (PowerShell: $env:UPDATE_MCP_CATALOG_SNAPSHOT='1'; npx vitest run mcp/catalog.snapshot.test.ts)
//
// and commit the changed JSON file.
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ERROR_CODES } from './errors'
import { createTestHarness, type TestHarness } from './testing/harness'

vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))

const TIMEOUT = 300_000
const SNAPSHOT_PATH = path.join(__dirname, 'catalog.snapshot.json')
const UPDATE_HINT =
  'The MCP public surface changed. If this is intended, run ' +
  '`UPDATE_MCP_CATALOG_SNAPSHOT=1 npx vitest run mcp/catalog.snapshot.test.ts` ' +
  'and commit mcp/catalog.snapshot.json so the change is reviewed.'

interface CatalogSnapshot {
  tools: string[]
  errorCodes: string[]
}

describe('MCP catalog snapshot', () => {
  let h: TestHarness
  let current: CatalogSnapshot

  beforeAll(async () => {
    h = await createTestHarness({ mode: 'sample' })
    const { tools } = await h.listTools()
    current = { tools: tools.map((t) => t.name), errorCodes: [...ERROR_CODES] }
    if (process.env.UPDATE_MCP_CATALOG_SNAPSHOT === '1') {
      writeFileSync(SNAPSHOT_PATH, JSON.stringify(current, null, 2) + '\n')
    }
  }, TIMEOUT)

  afterAll(async () => {
    await h?.dispose()
  }, TIMEOUT)

  const committed = (): CatalogSnapshot => JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as CatalogSnapshot

  it('tools/list names match the committed snapshot', () => {
    expect(current.tools, UPDATE_HINT).toEqual(committed().tools)
  })

  it('ERROR_CODES match the committed snapshot', () => {
    expect(current.errorCodes, UPDATE_HINT).toEqual(committed().errorCodes)
  })
})
