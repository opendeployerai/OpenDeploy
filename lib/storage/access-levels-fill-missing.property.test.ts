// Property-based test for accessLevels.fillMissing on both storage backends.
// Feature: mcp-server, Property 7: `fillMissing` sets exactly the ids with no
// stored level, and never changes an existing one.
//
// **Validates: Requirements 6.5**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { LEVEL_ORDER, type AgentAccessLevel } from '../../mcp/access/levels'
import { AGENT_BACKEND_NAMES, openAgentBackend } from './agent-contract-harness'
import type { AccessScope } from './types'

const scopeArb = fc.constantFrom<AccessScope>('environment', 'project')
const levelArb = fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER)
const idArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/)

/** A set of ids, each either unset (null) or already holding a stored level. */
const caseArb = fc.record({
  scope: scopeArb,
  entries: fc.uniqueArray(fc.tuple(idArb, fc.option(levelArb, { nil: null })), {
    minLength: 0,
    maxLength: 12,
    selector: ([id]) => id,
  }),
  // Levels in the other scope under the same ids; fillMissing must not touch them.
  otherScope: fc.array(fc.tuple(idArb, levelArb), { maxLength: 4 }),
})

describe('Property 7: fillMissing sets exactly the unset ids and keeps existing levels', () => {
  for (const name of AGENT_BACKEND_NAMES) {
    it(`holds on ${name}`, async () => {
      await fc.assert(
        fc.asyncProperty(caseArb, async ({ scope, entries, otherScope }) => {
          const backend = openAgentBackend(name)
          try {
            const levels = backend.storage.accessLevels
            const other: AccessScope = scope === 'environment' ? 'project' : 'environment'
            for (const [id, level] of entries) if (level !== null) await levels.set(scope, id, level)
            for (const [id, level] of otherScope) await levels.set(other, id, level)
            const otherBefore = await levels.list(other)

            const returned = await levels.fillMissing(
              scope,
              entries.map(([id]) => id),
            )

            const unset = entries.filter(([, level]) => level === null).map(([id]) => id)
            expect([...returned].sort()).toEqual([...unset].sort())
            for (const [id, level] of entries) {
              expect(await levels.get(scope, id)).toBe(level ?? 'full-with-approval')
            }
            expect(await levels.list(scope)).toHaveLength(entries.length)
            expect(await levels.list(other)).toEqual(otherBefore)
          } finally {
            backend.dispose()
          }
        }),
        { numRuns: 100 },
      )
    }, 120_000)
  }
})
