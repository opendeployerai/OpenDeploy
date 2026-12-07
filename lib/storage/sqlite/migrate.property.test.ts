// Feature: salesforce-cli-integration, Property 2
import fc from 'fast-check'
import type { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { appliedVersions, migrate, openDatabase } from './migrate'
import type { Migration } from './migrations'

// Each synthetic migration creates its own table and appends its version to a
// log table, so the log records the real order in which the SQL ran.
function syntheticMigration(version: number): Migration {
  return {
    version,
    name: `m${version}`,
    sql: `
      CREATE TABLE IF NOT EXISTS migration_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL);
      CREATE TABLE t_${version} (id INTEGER PRIMARY KEY);
      INSERT INTO migration_log (version) VALUES (${version});
    `,
  }
}

function executionLog(db: DatabaseSync): number[] {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migration_log'")
    .get()
  if (!exists) return []
  const rows = db.prepare('SELECT version FROM migration_log ORDER BY seq').all() as {
    version: number
  }[]
  return rows.map((r) => Number(r.version))
}

// Distinct ascending versions (possibly sparse), plus ascending cut points that
// split the list into the prefixes shipped by successive migrate() calls, plus
// a shuffle seed so each call receives its list in arbitrary order.
const scenario = fc
  .uniqueArray(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 10 })
  .map((vs) => [...vs].sort((a, b) => a - b))
  .chain((versions) =>
    fc.record({
      versions: fc.constant(versions),
      cuts: fc
        .array(fc.integer({ min: 0, max: versions.length }), { maxLength: 4 })
        .map((cs) => [...cs].sort((a, b) => a - b)),
      seeds: fc.array(fc.integer(), { minLength: 6, maxLength: 6 }),
    }),
  )

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items]
  let s = seed >>> 0 || 1
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0
    const j = s % (i + 1)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

describe('Property 2: Migrations apply each pending version exactly once, in order', () => {
  // **Validates: Requirements 2.2, 2.3**
  it('applies exactly the pending versions in ascending order across split calls', () => {
    fc.assert(
      fc.property(scenario, ({ versions, cuts, seeds }) => {
        const all = versions.map(syntheticMigration)
        const db = openDatabase(':memory:')
        try {
          let k = 0
          const calls = [...cuts, versions.length]
          calls.forEach((cut, i) => {
            const shipped = shuffled(all.slice(0, cut), seeds[i % seeds.length])
            const before = executionLog(db).length
            const result = migrate(db, shipped)

            const expected = versions.slice(Math.min(k, cut), cut)
            expect(result.applied).toEqual(expected)
            expect(executionLog(db).slice(before)).toEqual(expected)
            k = Math.max(k, cut)
            expect(appliedVersions(db)).toEqual(versions.slice(0, k))
            expect(result.version).toBe(k === 0 ? 0 : versions[k - 1])
          })

          // Re-running with the full list applies nothing.
          const again = migrate(db, shuffled(all, seeds[5]))
          expect(again.applied).toEqual([])
          expect(again.version).toBe(versions[versions.length - 1])

          // Every version ran exactly once, in ascending order.
          expect(executionLog(db)).toEqual(versions)
          expect(appliedVersions(db)).toEqual(versions)
        } finally {
          db.close()
        }
      }),
      { numRuns: 200 },
    )
  })
})
