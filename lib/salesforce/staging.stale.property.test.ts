import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { STALE_AFTER_MS, selectStaleFolders } from './staging'
// Feature: salesforce-cli-integration, Property 17
// Startup cleanup removes only stale, idle folders.
// **Validates: Requirements 15.5**

const DAY = 24 * 60 * 60 * 1000

/** Ages cluster around the 24-hour boundary so the strict `>` comparison is exercised often. */
const ageArb = fc.oneof(
  fc.constantFrom(0, DAY - 1, DAY, DAY + 1),
  fc.integer({ min: DAY - 5, max: DAY + 5 }),
  fc.integer({ min: 0, max: 3 * DAY }),
)

const folderArb = fc.record({
  name: fc.uuid(),
  age: ageArb,
  running: fc.boolean(),
})

describe('selectStaleFolders (Property 17)', () => {
  it('returns exactly the folders older than 24 hours that are not running', () => {
    fc.assert(
      fc.property(
        fc.array(folderArb, { maxLength: 30 }),
        fc.integer({ min: 3 * DAY, max: 2_000_000_000_000 }),
        fc.array(fc.uuid(), { maxLength: 5 }),
        (entries, now, extraRunning) => {
          const folders = entries.map((e) => ({ name: e.name, mtimeMs: now - e.age }))
          const runningIds = new Set([
            ...entries.filter((e) => e.running).map((e) => e.name),
            ...extraRunning,
          ])

          const expected = entries
            .filter((e) => e.age > DAY && !runningIds.has(e.name))
            .map((e) => e.name)

          expect(selectStaleFolders(folders, runningIds, now)).toEqual(expected)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('never selects a folder exactly 24 hours old or a running one', () => {
    expect(STALE_AFTER_MS).toBe(DAY)
    fc.assert(
      fc.property(fc.uuid(), fc.integer({ min: DAY, max: 2_000_000_000_000 }), (name, now) => {
        expect(selectStaleFolders([{ name, mtimeMs: now - DAY }], new Set(), now)).toEqual([])
        expect(
          selectStaleFolders([{ name, mtimeMs: now - DAY - 1 }], new Set([name]), now),
        ).toEqual([])
        expect(selectStaleFolders([{ name, mtimeMs: now - DAY - 1 }], new Set(), now)).toEqual([
          name,
        ])
      }),
      { numRuns: 100 },
    )
  })
})
