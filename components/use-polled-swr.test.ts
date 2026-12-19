// Regression guard for the function-valued `refreshInterval` defect (R7.2, R7.5).
// SWR 2.x reads a function `refreshInterval` only when its polling effect
// starts, before any data, so it returned 0 and a running deployment, org
// operation, login, or sandbox copy never refreshed until the page was
// reloaded. These screens now poll through usePolledSWR, which passes a
// number worked out from the latest data.
// There is no DOM test environment in this repo, so the sources are checked.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')

const POLLED_SCREENS: Record<string, string[]> = {
  './deployment-console.tsx': ['deploymentsRefreshInterval'],
  './deployment-review-screen.tsx': ['deploymentRefreshInterval'],
  './orgs/use-orgs-data.ts': ['loginRefreshInterval', 'operationsRefreshInterval', 'operationRefreshInterval'],
  './orgs/sandboxes-section.tsx': ['sandboxListRefreshInterval'],
}

describe('polled reads of the deployment and Orgs screens', () => {
  for (const [file, intervals] of Object.entries(POLLED_SCREENS)) {
    it(`${file} passes ${intervals.join(', ')} to usePolledSWR, not to useSWR`, () => {
      const source = read(file)
      expect(source).not.toMatch(/refreshInterval\s*:/)
      for (const interval of intervals) {
        expect(source).toMatch(new RegExp(`usePolledSWR<[^>]+>\\([^;]*?\\b${interval}\\b`, 's'))
      }
    })
  }

  it('the sandbox list polls live: its fetcher adds ?refresh=1 through sandboxListReadUrl, under the same key', () => {
    const source = read('./orgs/sandboxes-section.tsx')
    expect(source).toMatch(/sandboxListReadUrl\(url, cache\.get\(url\)/)
    expect(source).toMatch(/usePolledSWR<SandboxListJson>\(listKey, readList, sandboxListRefreshInterval\)/)
  })

  it('usePolledSWR hands useSWR a numeric refreshInterval derived from the latest data', () => {
    const source = read('./use-polled-swr.ts')
    expect(source).toContain('refreshInterval: pollMs')
    expect(source).toContain('intervalOf(query.data)')
  })
})
