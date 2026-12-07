// Feature: salesforce-cli-integration, Property 8
// Deployments are isolated by org data source.
// **Validates: Requirements 5.4, 5.5**
//
// For all sets of deployments created under a mix of `cli` and `sample` modes,
// `deployments.list({ mode: m })` returns exactly the deployments created
// under m. `environments.list()` is not mode-scoped (it returns every
// Environment), so the property checks that each Environment keeps the mode it
// was created with, which is what callers filter on.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { Environment, OrgSourceMode, Storage } from './types'

const MODES: readonly OrgSourceMode[] = ['cli', 'sample']

type DeploymentSpec = {
  mode: OrgSourceMode
  name: string
  source: number
  /** Offset from `source` (1..envCount-1), so the target always differs. */
  targetOffset: number
}

type Scenario = {
  envCounts: Record<OrgSourceMode, number>
  deployments: DeploymentSpec[]
}

const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    cli: fc.integer({ min: 2, max: 4 }),
    sample: fc.integer({ min: 2, max: 4 }),
  })
  .chain((envCounts) =>
    fc.record({
      envCounts: fc.constant(envCounts),
      deployments: fc.array(
        fc.constantFrom<OrgSourceMode>(...MODES).chain((mode) =>
          fc.record({
            mode: fc.constant(mode),
            name: fc.string({ minLength: 1, maxLength: 80 }),
            source: fc.nat({ max: envCounts[mode] - 1 }),
            targetOffset: fc.integer({ min: 1, max: envCounts[mode] - 1 }),
          }),
        ),
        { maxLength: 12 },
      ),
    }),
  )

async function checkIsolation(storage: Storage, s: Scenario): Promise<void> {
  // Same labels and usernames in both modes: uniqueness is per mode.
  const envs = {} as Record<OrgSourceMode, Environment[]>
  for (const mode of MODES) {
    envs[mode] = []
    for (let i = 0; i < s.envCounts[mode]; i++) {
      envs[mode].push(
        await storage.environments.create({
          mode,
          label: `Org ${i}`,
          username: `org${i}@example.com`,
          alias: null,
          orgType: 'sandbox',
          instanceUrl: null,
        }),
      )
    }
  }

  const created: Record<OrgSourceMode, string[]> = { cli: [], sample: [] }
  for (const spec of s.deployments) {
    const pool = envs[spec.mode]
    const source = pool[spec.source]
    const target = pool[(spec.source + spec.targetOffset) % pool.length]
    const deployment = await storage.deployments.create({
      mode: spec.mode,
      name: spec.name,
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'empty',
    })
    created[spec.mode].push(deployment.id)
  }

  for (const mode of MODES) {
    const listed = await storage.deployments.list({ mode })
    expect(listed.every((d) => d.mode === mode)).toBe(true)
    expect(listed.map((d) => d.id).sort()).toEqual([...created[mode]].sort())

    const listedEnvIds = (await storage.environments.list())
      .filter((e) => e.mode === mode)
      .map((e) => e.id)
      .sort()
    expect(listedEnvIds).toEqual(envs[mode].map((e) => e.id).sort())
  }
}

describe('Property 8: deployments are isolated by org data source', () => {
  it('MemoryStorage lists exactly the deployments created in each mode', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        await checkIsolation(new MemoryStorage(), s)
      }),
      { numRuns: 100 },
    )
  })

  it('SqliteStorage lists exactly the deployments created in each mode', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        const storage = new SqliteStorage({ path: ':memory:' })
        try {
          await checkIsolation(storage, s)
        } finally {
          storage.close()
        }
      }),
      { numRuns: 100 },
    )
  })
})
