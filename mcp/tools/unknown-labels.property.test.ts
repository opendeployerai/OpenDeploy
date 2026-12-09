// Property 41: An unknown-label error lists exactly the accessible labels.
//
// **Validates: Requirements 10.11, 6.7**
//
// For any set of Environments and Local_Projects with Agent_Access_Levels and
// any label that names none of the accessible ones, the `not_found` result
// lists every accessible label and no label at level `off`, and a label at
// level `off` gives the same result as a label that does not exist.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgSourceMode, OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import type { ElicitationPort } from '../tool'
import { findTool } from './index'

const START = Date.parse('2026-03-01T12:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type Scope = 'environment' | 'project'
type EnvSpec = { label: string; mode: OrgSourceMode; orgType: OrgType; level: AgentAccessLevel | null; removed: boolean }
type ProjectSpec = { label: string; mode: OrgSourceMode; level: AgentAccessLevel | null }
type World = { mode: OrgSourceMode; envs: EnvSpec[]; projects: ProjectSpec[] }

type ToolError = { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }

// Labels carry digits so they never collide with a word of an error message or a JSON key.
const labelArb = fc.stringMatching(/^[A-Z][a-z]{2,6}[0-9]{1,2}$/)
const modeArb = fc.constantFrom<OrgSourceMode>('sample', 'cli')
// `null` is an Environment or project with no stored level, which counts as `off`.
const levelArb = fc.constantFrom<AgentAccessLevel | null>('off', 'read-only', 'non-production', 'full-with-approval', null)

const envArb: fc.Arbitrary<EnvSpec> = fc.record({
  label: labelArb,
  mode: modeArb,
  orgType: fc.constantFrom<OrgType>('production', 'sandbox', 'scratch'),
  level: levelArb,
  removed: fc.boolean(),
})
const projectArb: fc.Arbitrary<ProjectSpec> = fc.record({ label: labelArb, mode: modeArb, level: levelArb })

/** Labels are unique per mode, ignoring case, as the storage requires. */
function dedupe<T extends { label: string; mode: OrgSourceMode }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = `${item.mode}:${item.label.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const worldArb: fc.Arbitrary<World> = fc.record({
  mode: modeArb,
  envs: fc.array(envArb, { maxLength: 7 }).map(dedupe),
  projects: fc.array(projectArb, { maxLength: 6 }).map(dedupe),
})

const isHidden = (level: AgentAccessLevel | null) => level === null || level === 'off'

async function build(world: World): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  for (const spec of world.envs) {
    const env = await storage.environments.create({
      username: `${spec.label.toLowerCase()}@${spec.mode}.test`,
      alias: null,
      label: spec.label,
      orgType: spec.orgType,
      instanceUrl: null,
      mode: spec.mode,
    })
    if (spec.level) await storage.accessLevels.set('environment', env.id, spec.level)
    if (spec.removed) await storage.environments.remove(env.id)
  }
  for (const spec of world.projects) {
    const project = await storage.projects.create({
      mode: spec.mode,
      label: spec.label,
      root: `/tmp/unknown-labels/${spec.mode}/${spec.label.toLowerCase()}`,
      defaultPackageDir: 'force-app',
    })
    if (spec.level) await storage.accessLevels.set('project', project.id, spec.level)
  }
  return storage
}

/** The visible labels of a scope in the current mode, in the order the storage lists them. */
function expectedLabels(world: World, scope: Scope): string[] {
  if (scope === 'environment') {
    return world.envs.filter((e) => e.mode === world.mode && !e.removed && !isHidden(e.level)).map((e) => e.label)
  }
  return world.projects.filter((p) => p.mode === world.mode && !isHidden(p.level)).map((p) => p.label)
}

/** Labels of the current mode at `off` (or with no level); these must stay hidden. */
function hiddenLabels(world: World, scope: Scope): string[] {
  if (scope === 'environment') {
    return world.envs.filter((e) => e.mode === world.mode && !e.removed && isHidden(e.level)).map((e) => e.label)
  }
  return world.projects.filter((p) => p.mode === world.mode && isHidden(p.level)).map((p) => p.label)
}

/** Every label or id the lookup could match in the current mode, so an "unknown" probe misses them all. */
function knownLabels(world: World, scope: Scope): Set<string> {
  const records = scope === 'environment' ? world.envs.filter((e) => !e.removed) : world.projects
  return new Set(records.filter((r) => r.mode === world.mode).map((r) => r.label))
}

type Call = { tool: string; args: (probe: string) => Record<string, unknown> }

/** Tools that name an Environment or project label, with the probe in the named position. */
function callsFor(world: World, scope: Scope): Call[] {
  const visibleEnv = expectedLabels(world, 'environment')[0]
  if (scope === 'environment') {
    const calls: Call[] = [
      { tool: 'list_changes', args: (probe) => ({ environment: probe }) },
      { tool: 'list_deployments', args: (probe) => ({ target: probe }) },
    ]
    if (visibleEnv) {
      calls.push({ tool: 'create_deployment', args: (probe) => ({ name: 'Probe', target: probe, source: { environment: visibleEnv } }) })
    }
    return calls
  }
  const calls: Call[] = [
    { tool: 'list_local_changes', args: (probe) => ({ project: probe }) },
    { tool: 'list_user_stories', args: (probe) => ({ project: probe }) },
    { tool: 'get_pipeline', args: (probe) => ({ project: probe }) },
    { tool: 'get_repository_status', args: (probe) => ({ project: probe }) },
  ]
  if (visibleEnv) {
    calls.push({ tool: 'create_deployment', args: (probe) => ({ name: 'Probe', target: visibleEnv, source: { project: probe } }) })
  }
  return calls
}

function makeDeps(storage: MemoryStorage, mode: OrgSourceMode): { deps: DispatchDeps; extra: DispatchExtra } {
  const extra: DispatchExtra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => START }),
      elicit: noElicit,
    },
  }
  const deps: DispatchDeps = {
    storage: () => storage,
    mode: () => mode,
    now: () => START,
    // The calls are refused at the authorize stage, so no handler or service runs.
    services: () => {
      throw new Error('a refused call must not reach its handler')
    },
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
  return { deps, extra }
}

function errorOf(result: ToolCallResult): ToolError {
  expect(result.isError).toBe(true)
  return result.structuredContent as ToolError
}

/** Replaces the probe label wherever the result echoes it, so two results can be compared. */
function normalize(value: unknown, probe: string): unknown {
  if (typeof value === 'string') return value === probe ? '<label>' : value.split(`"${probe}"`).join('"<label>"')
  if (Array.isArray(value)) return value.map((item) => normalize(item, probe))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item, probe)]))
  }
  return value
}

/** Unknown probes: a fresh label, an upper-cased variant of a known label, or a label of the other mode. */
function unknownProbeArb(world: World, scope: Scope): fc.Arbitrary<string> {
  const known = knownLabels(world, scope)
  const records = scope === 'environment' ? world.envs : world.projects
  const candidates: fc.Arbitrary<string>[] = [labelArb]
  const caseVariants = [...known].map((label) => label.toUpperCase())
  if (caseVariants.length > 0) candidates.push(fc.constantFrom(...caseVariants))
  const otherMode = records.filter((r) => r.mode !== world.mode || ('removed' in r && r.removed)).map((r) => r.label)
  if (otherMode.length > 0) candidates.push(fc.constantFrom(...otherMode))
  return fc.oneof(...candidates).filter((label) => !known.has(label))
}

const scenarioArb = worldArb.chain((world) =>
  fc.record({
    world: fc.constant(world),
    unknownEnv: unknownProbeArb(world, 'environment'),
    unknownProject: unknownProbeArb(world, 'project'),
    offEnvPick: fc.nat(),
    offProjectPick: fc.nat(),
  }),
)

describe('Property 41: an unknown-label error lists exactly the accessible labels', () => {
  it('lists the visible labels of the current mode, hides `off`, and answers `off` exactly as unknown', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ world, unknownEnv, unknownProject, offEnvPick, offProjectPick }) => {
        const storage = await build(world)
        const { deps, extra } = makeDeps(storage, world.mode)

        for (const scope of ['environment', 'project'] as const) {
          const valid = expectedLabels(world, scope)
          const hidden = hiddenLabels(world, scope)
          const unknown = scope === 'environment' ? unknownEnv : unknownProject
          const pick = scope === 'environment' ? offEnvPick : offProjectPick
          const offProbe = hidden.length > 0 ? hidden[pick % hidden.length] : undefined

          for (const call of callsFor(world, scope)) {
            const tool = findTool(call.tool)
            expect(tool, call.tool).toBeDefined()

            const probes = offProbe ? [unknown, offProbe] : [unknown]
            const results = new Map<string, ToolCallResult>()
            for (const probe of probes) {
              const result = await dispatch(tool!, call.args(probe), extra, deps)
              const error = errorOf(result)
              expect(error.errorCode, `${call.tool}(${probe})`).toBe('not_found')
              expect(error.details?.kind).toBe(scope)
              expect(error.details?.label).toBe(probe)
              expect(error.details?.validLabels, `${call.tool}(${probe})`).toEqual(valid)

              // No `off` label appears anywhere, apart from the probe echoed back.
              const words = new Set(JSON.stringify(normalize(result, probe)).split(/[^A-Za-z0-9]+/))
              for (const label of hidden) expect(words.has(label), `${call.tool} leaked ${label}`).toBe(false)
              results.set(probe, result)
            }

            if (offProbe) {
              expect(normalize(results.get(offProbe), offProbe)).toEqual(normalize(results.get(unknown), unknown))
            }
          }
        }
      }),
      { numRuns: 100 },
    )
  })
})
