// Feature: mcp-server, Property 50: The Workflow_Guide matches the access levels and the available services
//
// For any Environment set with levels and any availability of the projects,
// git, and pipeline areas, the guide includes the version control flow if and
// only if all three areas are available; it always includes the org-to-org
// flow; and for every Production_Environment (and Production_Stage) it says
// the step pauses for approval at `full-with-approval` and "not reachable"
// below it. Scopes at `off` are left out, and with Agent_Access off the guide
// lists nothing and names the settings address. The `get_workflow_guide`
// tool, through dispatch, returns the same text as `buildWorkflowGuide` for
// the same stored state.
//
// **Validates: Requirements 15.6, 15.7**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgSource } from '@/lib/config'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import { type AgentAccessLevel, lowest } from './access/levels'
import { addresses } from './addresses'
import { dispatch, type DispatchDeps, type DispatchExtra, type ToolCallResult } from './pipeline'
import { buildWorkflowGuide, type GuideAccess, type GuideAvailability, NOT_REACHABLE, PAUSES_FOR_APPROVAL } from './prompts'
import { createSessionLimiter } from './rate-limit'
import type { McpServices } from './services'
import type { ClientIdentity, ElicitationPort, ServiceArea } from './tool'
import { createApprovalTools } from './tools/approvals'

const LEVELS: readonly AgentAccessLevel[] = ['off', 'read-only', 'non-production', 'full-with-approval']
const ORG_TYPES: readonly OrgType[] = ['production', 'sandbox', 'scratch']
const FWA: AgentAccessLevel = 'full-with-approval'

// --- Scenario -------------------------------------------------------------------

type EnvSpec = { orgType: OrgType; level: AgentAccessLevel | 'missing'; otherMode: boolean }
type ProjectSpec = { level: AgentAccessLevel | 'missing'; otherMode: boolean; stages: number[] | null }
type Scenario = {
  mode: OrgSource
  enabled: boolean
  elicitationApproval: boolean
  availability: GuideAvailability
  envs: EnvSpec[]
  projects: ProjectSpec[]
}

const levelArb = fc.constantFrom<AgentAccessLevel | 'missing'>(...LEVELS, 'missing')

const envArb: fc.Arbitrary<EnvSpec> = fc.record({
  orgType: fc.constantFrom(...ORG_TYPES),
  level: levelArb,
  otherMode: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
})

const scenarioArb: fc.Arbitrary<Scenario> = fc.array(envArb, { minLength: 0, maxLength: 6 }).chain((envs) =>
  fc.record({
    mode: fc.constantFrom<OrgSource>('sample', 'cli'),
    enabled: fc.integer({ min: 0, max: 4 }).map((n) => n !== 0),
    elicitationApproval: fc.boolean(),
    availability: fc.record({ projects: fc.boolean(), git: fc.boolean(), pipeline: fc.boolean() }),
    envs: fc.constant(envs),
    projects: fc.array(
      fc.record({
        level: levelArb,
        otherMode: fc.integer({ min: 0, max: 5 }).map((n) => n === 0),
        stages:
          envs.length === 0
            ? fc.constant(null)
            : fc.option(fc.uniqueArray(fc.integer({ min: 0, max: envs.length - 1 }), { minLength: 1, maxLength: envs.length }), {
                nil: null,
                freq: 4,
              }),
      }),
      { minLength: 0, maxLength: 4 },
    ),
  }),
)

const envLabel = (i: number) => `Env${i}`
const projectLabel = (i: number) => `App${i}`
const levelOf = (l: AgentAccessLevel | 'missing'): AgentAccessLevel => (l === 'missing' ? 'off' : l)
const otherMode = (mode: OrgSource): OrgSource => (mode === 'sample' ? 'cli' : 'sample')

/** The GuideAccess the scenario stands for, computed from the model rather than from guide-input. */
function expectedAccess(s: Scenario, withStages: boolean): GuideAccess {
  if (!s.enabled) return { environments: [], projects: [], productionStages: [] }
  const inMode = (i: number) => !s.envs[i].otherMode
  const environments = s.envs
    .map((e, i) => ({ i, e }))
    .filter(({ i }) => inMode(i))
    .map(({ i, e }) => ({ label: envLabel(i), orgType: e.orgType, level: levelOf(e.level) }))
  const projects = s.projects
    .map((p, i) => ({ i, p }))
    .filter(({ p }) => !p.otherMode)
    .map(({ i, p }) => ({ label: projectLabel(i), level: levelOf(p.level) }))
  const productionStages: GuideAccess['productionStages'][number][] = []
  if (withStages) {
    s.projects.forEach((p, i) => {
      if (p.otherMode || levelOf(p.level) === 'off' || !p.stages) return
      // The last stage in pipeline order is the Production_Stage.
      const last = p.stages[p.stages.length - 1]
      if (!inMode(last)) return
      productionStages.push({ project: projectLabel(i), stage: envLabel(last), level: lowest([levelOf(p.level), levelOf(s.envs[last].level)]) })
    })
  }
  return { environments, projects, productionStages }
}

const vcOn = (a: GuideAvailability) => a.projects && a.git && a.pipeline

// --- Assertions on the pure text ---------------------------------------------------

function checkGuide(s: Scenario, access: GuideAccess, guide: string, settingsAddress: string): void {
  const lines = guide.split('\n')
  const vc = vcOn(s.availability)

  // The org-to-org flow is always there.
  expect(guide).toContain('## Org-to-org flow')
  expect(guide).toContain('`create_deployment`')
  expect(guide).toContain('`deploy`')

  // The version control flow iff projects, git, and pipeline are all available.
  expect(guide.includes('`retrieve_to_project`')).toBe(vc)
  expect(guide.includes('`commit_to_user_story`')).toBe(vc)
  expect(guide.includes('`promote_user_stories`')).toBe(vc)

  // No scope is ever shown at `off`.
  expect(guide).not.toMatch(/: off\./)

  const envLine = (label: string) => lines.filter((l) => l.startsWith(`- ${label} (`))
  const projectLine = (label: string) => lines.filter((l) => l.startsWith(`- ${label}: `))
  const stageLine = (project: string) => lines.filter((l) => l.startsWith(`- ${project}, stage `))
  const count = (needle: string) => guide.split(needle).length - 1

  if (!s.enabled) {
    expect(guide).toContain('Agent_Access is off')
    expect(guide).toContain(settingsAddress)
    expect(lines.some((l) => /^- (Env|App)\d/.test(l))).toBe(false)
    expect(guide).not.toContain(PAUSES_FOR_APPROVAL)
    expect(guide).not.toContain(NOT_REACHABLE)
    return
  }
  expect(guide).not.toContain('Agent_Access is off')

  let pauses = 0
  let unreachable = 0
  for (const env of access.environments) {
    const found = envLine(env.label)
    if (env.level === 'off') {
      expect(found, env.label).toEqual([])
      continue
    }
    expect(found, env.label).toHaveLength(1)
    const [line] = found
    expect(line.startsWith(`- ${env.label} (${env.orgType}): ${env.level}.`)).toBe(true)
    if (env.orgType === 'production') {
      const fwa = env.level === FWA
      expect(line.includes(PAUSES_FOR_APPROVAL), line).toBe(fwa)
      expect(line.includes(NOT_REACHABLE), line).toBe(!fwa)
      if (fwa) pauses++
      else unreachable++
    } else {
      expect(line).not.toContain(PAUSES_FOR_APPROVAL)
      expect(line).not.toContain(NOT_REACHABLE)
    }
  }

  for (const project of access.projects) {
    const found = projectLine(project.label)
    if (!vc || project.level === 'off') expect(found, project.label).toEqual([])
    else expect(found, project.label).toEqual([`- ${project.label}: ${project.level}.`])
  }

  const stagesByProject = new Map<string, GuideAccess['productionStages'][number][]>()
  for (const stage of access.productionStages) stagesByProject.set(stage.project, [...(stagesByProject.get(stage.project) ?? []), stage])
  for (const project of new Set([...access.projects.map((p) => p.label), ...stagesByProject.keys()])) {
    const found = stageLine(project)
    const visible = vc ? (stagesByProject.get(project) ?? []).filter((st) => st.level !== 'off') : []
    expect(found, project).toHaveLength(visible.length)
    visible.forEach((stage, k) => {
      const line = found[k]
      expect(line.startsWith(`- ${stage.project}, stage ${stage.stage}: promoting here `)).toBe(true)
      const fwa = stage.level === FWA
      expect(line.includes(PAUSES_FOR_APPROVAL), line).toBe(fwa)
      expect(line.includes(NOT_REACHABLE), line).toBe(!fwa)
      if (fwa) pauses++
      else unreachable++
    })
  }
  if (!vc) expect(guide).not.toContain('Production_Stages:')

  // Nothing else in the guide pauses or is unreachable.
  expect(count(PAUSES_FOR_APPROVAL)).toBe(pauses)
  expect(count(NOT_REACHABLE)).toBe(unreachable)
}

// --- Stored state and dispatch -------------------------------------------------------

const CLIENT: ClientIdentity = { name: 'claude-code', version: '1.2.3' }
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

async function store(s: Scenario): Promise<MemoryStorage> {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: s.enabled, elicitationApproval: s.elicitationApproval })
  const envIds: string[] = []
  for (const [i, e] of s.envs.entries()) {
    const env = await storage.environments.create({
      username: `env${i}@x`,
      alias: null,
      label: envLabel(i),
      orgType: e.orgType,
      instanceUrl: null,
      mode: e.otherMode ? otherMode(s.mode) : s.mode,
    })
    if (e.level !== 'missing') await storage.accessLevels.set('environment', env.id, e.level)
    envIds.push(env.id)
  }
  for (const [i, p] of s.projects.entries()) {
    const project = await storage.projects.create({
      mode: p.otherMode ? otherMode(s.mode) : s.mode,
      label: projectLabel(i),
      root: `/work/app${i}`,
      defaultPackageDir: 'force-app',
    })
    if (p.level !== 'missing') await storage.accessLevels.set('project', project.id, p.level)
    if (p.stages) {
      await storage.pipelines.save({
        projectId: project.id,
        mainBranch: 'main',
        stages: p.stages.map((envIndex, k) => ({ environmentId: envIds[envIndex], envBranch: k === p.stages!.length - 1 ? 'main' : `s${k}` })),
      })
    }
  }
  return storage
}

async function viaDispatch(s: Scenario, storage: MemoryStorage): Promise<{ guide: string; agentAccess: boolean; versionControlFlow: boolean }> {
  const available = (area: ServiceArea) => s.availability[area]
  const tool = createApprovalTools({ mode: () => s.mode, available }).find((t) => t.name === 'get_workflow_guide')!
  const deps: DispatchDeps = {
    storage: () => storage,
    mode: () => s.mode,
    services: () => ({ storage }) as unknown as McpServices,
    serviceAvailable: available,
    settingsAddress: () => addresses().agentAccessSettings(),
    outputCheck: 'throw',
    stderr: () => undefined,
  }
  const extra: DispatchExtra = {
    session: { id: 'session-1', transport: 'stdio', client: CLIENT, capabilities: undefined, limiter: createSessionLimiter({ now: Date.now }), elicit: noElicit },
  }
  const result: ToolCallResult = await dispatch(tool, {}, extra, deps)
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeUndefined()
  return result.structuredContent as { guide: string; agentAccess: boolean; versionControlFlow: boolean }
}

describe('Property 50: the Workflow_Guide matches the access levels and the available services', () => {
  it('buildWorkflowGuide states the flows, pauses, and reachability the levels and areas allow', () => {
    const settingsAddress = addresses().agentAccessSettings()
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const access = expectedAccess(s, vcOn(s.availability))
        const guide = buildWorkflowGuide(s.mode, { enabled: s.enabled, elicitationApproval: s.elicitationApproval, settingsAddress }, access, s.availability)
        checkGuide(s, access, guide, settingsAddress)
      }),
      { numRuns: 200 },
    )
  })

  it('get_workflow_guide through dispatch returns buildWorkflowGuide for the same stored state', async () => {
    const settingsAddress = addresses().agentAccessSettings()
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        const storage = await store(s)
        const out = await viaDispatch(s, storage)
        const vc = vcOn(s.availability)
        const access = expectedAccess(s, vc)
        const expected = buildWorkflowGuide(s.mode, { enabled: s.enabled, elicitationApproval: s.elicitationApproval, settingsAddress }, access, s.availability)
        expect(out.guide).toBe(expected)
        expect(out.agentAccess).toBe(s.enabled)
        expect(out.versionControlFlow).toBe(vc)
        checkGuide(s, access, out.guide, settingsAddress)
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})
