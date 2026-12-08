/**
 * Feature: local-projects-and-version-control, Property 29: Auto-validate never starts a deployment
 * **Validates: Requirements 18.1, 18.3**
 *
 * Model-based: a random pipeline (stage flags, branch heads, existing validations,
 * current branch) and a random sequence of poller calls run against MemoryStorage
 * and injected git deps. The recording deployment fake also exposes `start` and
 * `promote` traps that the poller must never reach.
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createInProcessProjectLock } from '@/lib/projects/lock'
import { MemoryStorage } from '@/lib/storage/memory'
import {
  createAutoValidatePoller,
  isStageEnabled,
  validationName,
  type AutoValidateDeployments,
} from './auto-validate'

const RUNS = { numRuns: 100 }

type StageSpec = {
  flag: boolean
  head: string | null
  /** 'none' creates a matching deployment with no validation (does not count); 'running' counts. */
  existing: 'absent' | 'none' | 'running'
}

type Scenario = {
  pipelineFlag: boolean
  stages: StageSpec[]
  current: number | null
  components: string[]
  ops: Array<{ op: 'check' | 'refresh' | 'validate'; stage: number }>
}

const sha = fc.stringMatching(/^[0-9a-f]{40}$/)
const stageSpec: fc.Arbitrary<StageSpec> = fc.record({
  flag: fc.boolean(),
  head: fc.option(sha, { nil: null }),
  existing: fc.constantFrom('absent', 'none', 'running'),
})
const scenario: fc.Arbitrary<Scenario> = fc.record({
  pipelineFlag: fc.boolean(),
  stages: fc.array(stageSpec, { minLength: 1, maxLength: 4 }),
  current: fc.option(fc.nat({ max: 3 }), { nil: null }),
  components: fc.constantFrom([], ['ApexClass:A'], ['ApexClass:A', 'ApexClass:B']),
  ops: fc.array(fc.record({ op: fc.constantFrom('check', 'refresh', 'validate'), stage: fc.nat({ max: 4 }) }), {
    minLength: 1,
    maxLength: 8,
  }),
})

async function run(sc: Scenario): Promise<void> {
  const storage = new MemoryStorage()
  const calls: string[] = []
  let counter = 0

  const project = await storage.projects.create({ mode: 'cli', label: 'P', root: '/work/p', defaultPackageDir: 'force-app' })
  const branches = sc.stages.map((_, i) => `env${i}`)
  const stages = []
  for (const branch of branches) {
    const e = await storage.environments.create({
      username: `${branch}@example.com`,
      alias: branch,
      label: branch.toUpperCase(),
      orgType: 'sandbox',
      instanceUrl: null,
      mode: 'cli',
    })
    stages.push({ environmentId: e.id, envBranch: branch })
  }
  const pipeline = await storage.pipelines.save({ projectId: project.id, mainBranch: branches[branches.length - 1], stages })
  if (sc.pipelineFlag) await storage.pipelines.setAutoValidate(pipeline.id, true)
  for (const [i, spec] of sc.stages.entries()) {
    if (spec.flag) await storage.pipelines.setAutoValidate(pipeline.id, true, pipeline.stages[i].id)
  }

  const heads = new Map(branches.map((b, i) => [b, sc.stages[i].head]))

  const display = await storage.environments.create({ username: 'display@example.com', alias: 'display', label: 'DISPLAY', orgType: 'sandbox', instanceUrl: null, mode: 'cli' })

  async function createDeployment(name: string, targetEnvId: string) {
    const target = (await storage.environments.get(targetEnvId))!
    return storage.deployments.create({
      mode: 'cli',
      name,
      source: { kind: 'project', projectId: project.id, projectLabel: project.label },
      sourceEnvId: display.id,
      targetEnvId: target.id,
      sourceUsername: project.label,
      targetUsername: target.username,
      sourceLabel: project.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'h',
    })
  }

  // Seed existing validations the model knows about.
  for (const [i, spec] of sc.stages.entries()) {
    if (spec.existing === 'absent' || spec.head === null) continue
    const d = await createDeployment(validationName(spec.head, branches[i]), pipeline.stages[i].environmentId)
    if (spec.existing === 'running') await storage.deployments.startValidation(d.id, { testLevel: 'NoTestRun', selectionHash: 'h' })
  }
  const seeded = (await storage.deployments.list({ mode: 'cli' })).length

  const fake = {
    async create(input: { name: string; targetEnvId: string }) {
      calls.push('create')
      counter++
      return { ok: true as const, deployment: await createDeployment(input.name, input.targetEnvId) }
    },
    async saveSelection(id: string, ids: readonly string[]) {
      calls.push('saveSelection')
      const changes = ids.map((cid) => ({ id: cid, type: cid.split(':')[0], name: cid.split(':')[1], modifiedBy: '', lastModified: '', kind: 'changed' as const }))
      return storage.deployments.saveSelection(id, changes, 'h')
    },
    async queue(id: string) {
      calls.push('queue')
      return storage.deployments.queue(id)
    },
    async validate(id: string) {
      calls.push('validate')
      return storage.deployments.startValidation(id, { testLevel: 'NoTestRun', selectionHash: 'h' })
    },
    // Traps: never reachable through the AutoValidateDeployments type.
    async start() {
      calls.push('start')
      throw new Error('auto-validate started a deployment')
    },
    async promote() {
      calls.push('promote')
      throw new Error('auto-validate started a promotion')
    },
  }

  const poller = createAutoValidatePoller({
    storage: () => storage,
    lock: () => createInProcessProjectLock(),
    deployments: () => fake as unknown as AutoValidateDeployments,
    readHead: async (_root, branch) => heads.get(branch) ?? null,
    currentBranch: async () => (sc.current === null ? null : (branches[sc.current] ?? null)),
    fetchRemote: async () => undefined,
    listComponents: async () => sc.components,
  })

  const validated = sc.stages.map((s) => s.head !== null && s.existing === 'running')
  const enabled = sc.stages.map((s) => isStageEnabled({ ...pipeline, autoValidate: sc.pipelineFlag }, { ...pipeline.stages[0], autoValidate: s.flag }))
  const expectedOffers = () =>
    sc.stages.flatMap((s, i) =>
      s.head !== null && enabled[i] && !validated[i]
        ? [{ stageId: pipeline.stages[i].id, envBranch: branches[i], headCommit: s.head }]
        : [],
    )

  let validateCalls = 0
  let created = 0
  for (const { op, stage } of sc.ops) {
    const before = calls.length
    if (op === 'check') {
      expect(await poller.check(pipeline.id)).toEqual(expectedOffers())
      expect(calls.length).toBe(before)
    } else if (op === 'refresh') {
      await poller.refresh()
      expect(poller.pending()).toEqual(expectedOffers())
      expect(calls.length).toBe(before)
    } else {
      validateCalls++
      const i = stage % sc.stages.length
      const head = sc.stages[i].head
      const result = await poller.validate(pipeline.stages[i].id)
      const newCalls = calls.slice(before)
      for (const c of newCalls) expect(['create', 'saveSelection', 'queue', 'validate']).toContain(c)
      if (head === null) {
        expect(result).toMatchObject({ ok: false, reason: 'branch_missing' })
        expect(newCalls).toEqual([])
      } else if (validated[i]) {
        expect(result).toMatchObject({ ok: true, alreadyValidated: true })
        expect(newCalls).toEqual([])
      } else if (sc.current !== i) {
        expect(result).toMatchObject({ ok: false, reason: 'branch_not_checked_out' })
        expect(newCalls).toEqual([])
      } else if (sc.components.length === 0) {
        expect(result).toMatchObject({ ok: false, reason: 'no_components' })
        expect(newCalls).toEqual([])
      } else {
        expect(result).toMatchObject({ ok: true, alreadyValidated: false })
        expect(newCalls).toEqual(['create', 'saveSelection', 'queue', 'validate'])
        if (result.ok) {
          expect(result.deployment.validation.status).toBe('running')
          expect(result.deployment.name).toBe(validationName(head, branches[i]))
        }
        validated[i] = true
        created++
      }
    }
  }
  expect(calls).not.toContain('start')
  expect(calls).not.toContain('promote')
  expect(counter).toBe(calls.filter((c) => c === 'create').length)
  expect(counter).toBeLessThanOrEqual(validateCalls)
  expect(counter).toBe(created)

  const all = await storage.deployments.list({ mode: 'cli' })
  expect(all.length).toBe(seeded + created)
  for (const d of all) {
    // Every deployment is a project-source validation; none was deployed.
    expect(d.name.startsWith('av ')).toBe(true)
    expect(d.source.kind).toBe('project')
    expect(['draft', 'queued']).toContain(d.status)
  }
}

describe('Property 29: auto-validate never starts a deployment', () => {
  it('only check-only validation calls happen, on explicit validate, for any head state', async () => {
    await fc.assert(fc.asyncProperty(scenario, run), RUNS)
  }, 60_000)
})
