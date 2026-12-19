// Regression guard for a defect found in the browser walkthrough (task 18.10):
// a run, retry, rollback, copy-missing run, or comparison started from the
// Data_Migration_Screen stayed "Running" until the page was reloaded. SWR 2.x
// evaluates a function `refreshInterval` only when its polling effect starts
// (before any data, so it returned 0) and after polls it scheduled itself, so
// polling never began. The screen's polled reads now go through usePolledSWR,
// which passes a number worked out from the latest data. There is no DOM test
// environment in this repo, so the hook sources are checked instead.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')

const POLLED_HOOKS: Record<string, string[]> = {
  './use-data-migration.ts': ['plansRefreshInterval'],
  './run-panel/use-runs.ts': ['runsRefreshInterval', 'runRefreshInterval'],
  './compare/use-comparisons.ts': ['comparisonsRefreshInterval', 'comparisonRefreshInterval'],
}

describe('polled reads of the Data_Migration_Screen', () => {
  for (const [file, intervals] of Object.entries(POLLED_HOOKS)) {
    it(`${file} passes its intervals to usePolledSWR, not to useSWR`, () => {
      const source = read(file)
      expect(source).not.toMatch(/refreshInterval\s*:/)
      for (const name of intervals) {
        expect(source).toMatch(new RegExp(`usePolledSWR<[^>]+>\\([^;]*?\\b${name}\\b`, 's'))
      }
    })
  }

  it('usePolledSWR hands useSWR a numeric refreshInterval derived from the latest data', () => {
    const source = read('../use-polled-swr.ts')
    expect(source).toContain('refreshInterval: pollMs')
    expect(source).toContain('intervalOf(query.data)')
  })
})
