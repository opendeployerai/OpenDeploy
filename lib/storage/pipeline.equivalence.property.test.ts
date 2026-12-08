// Feature: local-projects-and-version-control, Property 28
// SQLite and in-memory storage behave alike for pipeline tables.
// **Validates: Requirements 15.1, 15.3, 16.6, 19.1, 23.1**
//
// Model-based, in the style of projects.equivalence.property.test.ts: a
// generated sequence of userStories, pipelines, promotions,
// storyStageStatuses, and pipelineRuns operations (with project create/remove
// so pipeline data is cascaded and projects of both modes exist) is applied to
// MemoryStorage (the reference) and to SqliteStorage. Every return value,
// including a thrown error's class and constraint, must be equal, and so must
// the final state read back through the list and get methods, grouped by mode.
//
// References to stories, stages, promotions, and runs are resolved against
// the reference's state before each step, so both storages receive the same
// concrete arguments. Log messages may hold astral characters only in short
// messages: the LOG_MESSAGE_MAX cut counts UTF-16 code units, and a cut
// through a surrogate pair is outside this property.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  INACTIVE_PROMOTION_STATES,
  LOG_MESSAGE_MAX,
  PROMOTION_STATES,
  type MergeResult,
  type NewStage,
  type PipelineRun,
  type PipelineRunStatus,
  type Promotion,
  type PromotionState,
  type StageStatusValue,
} from '../pipeline/types'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { NewLocalProject, OrgSourceMode, Storage } from './types'

// --- Generators -------------------------------------------------------------

const MODES: OrgSourceMode[] = ['cli', 'sample']
const ref = fc.nat({ max: 5 })
const isoTime = fc
  .integer({ min: 0, max: 5 })
  .map((n) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString())
const mode = fc.constantFrom<OrgSourceMode>(...MODES)

const newProject: fc.Arbitrary<NewLocalProject> = fc.record({
  mode,
  label: fc.constantFrom('Alpha', 'alpha', 'Beta', 'Gamma'),
  root: fc.constantFrom('/work/a', '/work/b', '/work/c'),
  defaultPackageDir: fc.constant('force-app'),
})

// Includes reserved prefixes and repeats so save's constraints are hit.
const branch = fc.constantFrom('main', 'int', 'uat', 'qa', 'feature/x', 'promotion/y')

type StageInput = { env: number; envBranch: string; autoValidate?: boolean }
const stageInputWith = (b: fc.Arbitrary<string>): fc.Arbitrary<StageInput> =>
  fc.record(
    { env: fc.nat({ max: 4 }), envBranch: b, autoValidate: fc.boolean() },
    { requiredKeys: ['env', 'envBranch'] },
  )
// Mostly valid stage lists (distinct envs and branches, no reserved prefix),
// sometimes free-form ones that break save's constraints.
const stageList: fc.Arbitrary<StageInput[]> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.uniqueArray(stageInputWith(fc.constantFrom('main', 'int', 'uat', 'qa')), {
      maxLength: 4,
      selector: (s) => s.envBranch,
    }),
  },
  { weight: 1, arbitrary: fc.array(stageInputWith(branch), { maxLength: 4 }) },
)

const storyTitle = fc.constantFrom('Login page', 'Fix bug', '', 'x'.repeat(80), 'x'.repeat(81))
const componentId = fc.constantFrom(
  'ApexClass:A',
  'ApexClass:B',
  'LightningComponentBundle:card',
  'CustomObject:Account__c',
)
const promotionState = fc.constantFrom<PromotionState>(...PROMOTION_STATES)
const stageStatusValue = fc.constantFrom<StageStatusValue>('not_present', 'in_promotion', 'deployed')
const runStatus = fc.constantFrom<PipelineRunStatus>(
  'running',
  'blocked',
  'failed',
  'succeeded',
  'canceled',
)

/** Index into [null, the seeded deployment, an unknown id]. */
const deploymentRef = fc.nat({ max: 2 })

type PromotionPatchInput = { deployment?: number; stories?: number[]; branch?: string }
const promotionPatch: fc.Arbitrary<PromotionPatchInput> = fc.record(
  {
    deployment: deploymentRef,
    stories: fc.array(ref, { maxLength: 3 }),
    branch: fc.constant('promotion/P9999-int'),
  },
  { requiredKeys: [] },
)

type RunPatchInput = {
  mergeResults?: { story: number; result: MergeResult['result'] }[]
  deployment?: number
  validationResult?: PipelineRun['validationResult']
  envMergeResult?: PipelineRun['envMergeResult']
  status?: PipelineRunStatus
  startedAt?: string
  finishedAt?: string | null
}
const runPatch: fc.Arbitrary<RunPatchInput> = fc.record(
  {
    mergeResults: fc.array(
      fc.record({
        story: ref,
        result: fc.constantFrom<MergeResult['result']>('merged', 'conflict', 'already_contained'),
      }),
      { maxLength: 3 },
    ),
    deployment: deploymentRef,
    validationResult: fc.constantFrom<PipelineRun['validationResult']>('passed', 'failed', null),
    envMergeResult: fc.constantFrom<PipelineRun['envMergeResult']>('merged', 'conflict', null),
    status: runStatus,
    startedAt: isoTime,
    finishedAt: fc.option(isoTime, { nil: null }),
  },
  { requiredKeys: [] },
)

// Short free text, credential-bearing Git output, and messages around the
// length cap (built from one-code-unit characters only).
const logMessage = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc.constantFrom('pushed 🚀 to origin', 'multi\nline\noutput', ''),
  fc
    .record({
      user: fc.stringMatching(/^[a-z]{1,6}$/),
      token: fc.stringMatching(/^[A-Za-z0-9_]{1,12}$/),
    })
    .map(({ user, token }) => `fatal: unable to access https://${user}:${token}@github.com/acme/r.git`),
  fc
    .record({
      prefix: fc.constantFrom('', 'remote: https://ada:ghp_secret@example.com/r.git '),
      length: fc.integer({ min: LOG_MESSAGE_MAX - 40, max: LOG_MESSAGE_MAX + 40 }),
      ch: fc.constantFrom('x', 'é', '—'),
    })
    .map(({ prefix, length, ch }) => prefix + ch.repeat(length)),
)

type Op =
  | { op: 'projCreate'; input: NewLocalProject }
  | { op: 'projRemove'; project: number }
  | { op: 'projList'; mode: OrgSourceMode }
  | { op: 'storyCreate'; project: number; title: string; stage: number }
  | { op: 'storyAddChanges'; project: number; story: number; components: string[] }
  | { op: 'storyGet'; project: number; story: number }
  | { op: 'pipelineSave'; project: number; mainBranch: string; stages: StageInput[] }
  | {
      op: 'pipelineReorder'
      project: number
      keys: number[]
      broken: 'none' | 'drop' | 'dup' | 'foreign'
    }
  | { op: 'pipelineSetAutoValidate'; project: number; on: boolean; stage?: number }
  | { op: 'pipelineGet'; project: number }
  | {
      op: 'promoCreate'
      project: number
      source: number
      dest: number
      stories: number[]
      isBackPromotion: boolean
      destEnvBranch: string
    }
  | {
      op: 'promoSetState'
      project: number
      promotion: number
      state: PromotionState
      patch: PromotionPatchInput
    }
  | { op: 'promoGet'; project: number; promotion: number }
  | { op: 'promoListActive' }
  | {
      op: 'statusSet'
      project: number
      story: number
      stage: number
      value: StageStatusValue
      promotion: number | null
      updatedAt: string | null
      priorValue: StageStatusValue | null
      priorPromotion: number | null
    }
  | { op: 'statusList'; project: number }
  | {
      op: 'runCreate'
      project: number
      promotion: number
      source: number
      dest: number
      stories: number[]
    }
  | { op: 'runUpdate'; run: number; patch: RunPatchInput }
  | {
      op: 'runAppendLog'
      run: number
      step: string
      level: 'info' | 'warn' | 'error'
      message: string
      at: string
    }
  | { op: 'runGet'; run: number }
  | { op: 'runList'; project: number; promotion: number }
  | { op: 'runLogs'; run: number }

function opArb<T extends Op['op']>(
  weight: number,
  op: T,
  fields: { [K in keyof Extract<Op, { op: T }>]?: fc.Arbitrary<unknown> },
  optional: string[] = [],
): fc.WeightedArbitrary<Op> {
  const keys = Object.keys(fields).filter((k) => !optional.includes(k))
  return {
    weight,
    arbitrary: fc.record(
      { ...fields, op: fc.constant(op) } as Record<string, fc.Arbitrary<unknown>>,
      { requiredKeys: [...keys, 'op'] },
    ) as unknown as fc.Arbitrary<Op>,
  }
}

const operation: fc.Arbitrary<Op> = fc.oneof(
  opArb(3, 'projCreate', { input: newProject }),
  opArb(1, 'projRemove', { project: ref }),
  opArb(1, 'projList', { mode }),
  opArb(4, 'storyCreate', { project: ref, title: storyTitle, stage: ref }),
  opArb(2, 'storyAddChanges', {
    project: ref,
    story: ref,
    components: fc.array(componentId, { maxLength: 4 }),
  }),
  opArb(1, 'storyGet', { project: ref, story: ref }),
  opArb(4, 'pipelineSave', {
    project: ref,
    mainBranch: branch,
    stages: stageList,
  }),
  opArb(2, 'pipelineReorder', {
    project: ref,
    keys: fc.array(fc.nat({ max: 9 }), { maxLength: 5 }),
    broken: fc.constantFrom('none', 'none', 'drop', 'dup', 'foreign'),
  }),
  opArb(2, 'pipelineSetAutoValidate', { project: ref, on: fc.boolean(), stage: ref }, ['stage']),
  opArb(1, 'pipelineGet', { project: ref }),
  opArb(4, 'promoCreate', {
    project: ref,
    source: ref,
    dest: ref,
    stories: fc.array(ref, { maxLength: 3 }),
    isBackPromotion: fc.boolean(),
    destEnvBranch: branch,
  }),
  opArb(4, 'promoSetState', {
    project: ref,
    promotion: ref,
    state: promotionState,
    patch: promotionPatch,
  }),
  opArb(1, 'promoGet', { project: ref, promotion: ref }),
  opArb(1, 'promoListActive', {}),
  opArb(3, 'statusSet', {
    project: ref,
    story: ref,
    stage: ref,
    value: stageStatusValue,
    promotion: fc.option(ref, { nil: null }),
    updatedAt: fc.option(isoTime, { nil: null }),
    priorValue: fc.option(stageStatusValue, { nil: null }),
    priorPromotion: fc.option(ref, { nil: null }),
  }),
  opArb(1, 'statusList', { project: ref }),
  opArb(4, 'runCreate', {
    project: ref,
    promotion: ref,
    source: ref,
    dest: ref,
    stories: fc.array(ref, { maxLength: 3 }),
  }),
  opArb(4, 'runUpdate', { run: ref, patch: runPatch }),
  opArb(4, 'runAppendLog', {
    run: ref,
    step: fc.constantFrom('merge feature/US-0001', 'validate', 'deploy', 'merge int'),
    level: fc.constantFrom('info', 'warn', 'error'),
    message: logMessage,
    at: isoTime,
  }),
  opArb(1, 'runGet', { run: ref }),
  opArb(2, 'runList', { project: ref, promotion: ref }),
  opArb(1, 'runLogs', { run: ref }),
)

// --- Running a sequence -------------------------------------------------------

/** Picks a pool entry, or `missing` for the one slot past the end. */
function pick<T>(pool: T[], index: number, missing: T): T {
  const slot = index % (pool.length + 1)
  return slot < pool.length ? pool[slot] : missing
}

function makeClock(stepSeconds: number): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + stepSeconds * 1000 * tick++)
}

function makeIds(): () => string {
  let n = 0
  return () => `id-${++n}`
}

type Outcome = { value: unknown } | { error: Record<string, unknown> }

async function capture(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { value: await fn() }
  } catch (error) {
    if (error instanceof StorageConstraintError) {
      return { error: { class: 'StorageConstraintError', constraint: error.constraint } }
    }
    if (error instanceof StorageNotFoundError) {
      return { error: { class: 'StorageNotFoundError', entity: error.entity, id: error.id } }
    }
    const e = error as Error
    return { error: { class: e?.constructor?.name ?? typeof error, message: e?.message } }
  }
}

type Pools = {
  /** Project ids from the reference's results. Removed projects stay. */
  projects: string[]
  /** Pipeline_Run ids from the reference's results. */
  runs: string[]
  /** Two cli and two sample Environments, then an unknown id. */
  envIds: string[]
  /** null, the seeded deployment, then an unknown id. */
  deploymentIds: (string | null)[]
}

/** Environments of both modes and one deployment, created the same way in each storage. */
async function seed(storage: Storage) {
  const envs = []
  for (const [i, m] of (['cli', 'cli', 'sample', 'sample'] as const).entries()) {
    envs.push(
      await storage.environments.create({
        mode: m,
        label: `Org ${i}`,
        username: `org${i}@example.com`,
        alias: null,
        orgType: 'sandbox',
        instanceUrl: null,
      }),
    )
  }
  const [source, target] = envs
  const deployment = await storage.deployments.create({
    mode: 'cli',
    name: 'Release',
    sourceEnvId: source.id,
    targetEnvId: target.id,
    sourceUsername: source.username,
    targetUsername: target.username,
    sourceLabel: source.label,
    targetLabel: target.label,
    targetOrgType: target.orgType,
    selectionHash: 'empty',
  })
  return {
    envIds: [...envs.map((e) => e.id), 'env-missing'],
    deploymentIds: [null, deployment.id, 'deployment-missing'],
  }
}

/** A concrete call; a runUpdate call also carries the patch it applies. */
type Call = ((storage: Storage) => Promise<unknown>) & { runPatch?: Partial<PipelineRun> }

/** Resolves an op's references against the reference storage into one concrete call. */
async function concretize(op: Op, reference: Storage, pools: Pools): Promise<Call> {
  const projectOf = (i: number) => pick(pools.projects, i, 'project-missing')
  const runOf = (i: number) => pick(pools.runs, i, 'run-missing')
  const deploymentOf = (i: number) => pools.deploymentIds[i]
  const stageIdsOf = async (projectId: string) =>
    ((await reference.pipelines.get(projectId))?.stages ?? []).map((s) => s.id)
  const storyIdsOf = async (projectId: string) =>
    (await reference.userStories.list(projectId)).map((s) => s.id)
  const promotionsOf = (projectId: string) => reference.promotions.list(projectId)

  switch (op.op) {
    case 'projCreate':
      return (s) => s.projects.create(op.input)
    case 'projRemove': {
      const id = projectOf(op.project)
      return (s) => s.projects.remove(id)
    }
    case 'projList':
      return (s) => s.projects.list({ mode: op.mode })
    case 'storyCreate': {
      const projectId = projectOf(op.project)
      const startStageId = pick(await stageIdsOf(projectId), op.stage, 'stage-missing')
      return (s) => s.userStories.create({ projectId, title: op.title, startStageId })
    }
    case 'storyAddChanges': {
      const projectId = projectOf(op.project)
      const id = pick(await storyIdsOf(projectId), op.story, 'US-9999')
      return (s) => s.userStories.addChanges(projectId, id, op.components)
    }
    case 'storyGet': {
      const projectId = projectOf(op.project)
      const id = pick(await storyIdsOf(projectId), op.story, 'US-9999')
      return (s) => s.userStories.get(projectId, id)
    }
    case 'pipelineSave': {
      const projectId = projectOf(op.project)
      const stages: NewStage[] = op.stages.map(({ env, envBranch, autoValidate }) => ({
        environmentId: pools.envIds[env],
        envBranch,
        ...(autoValidate === undefined ? {} : { autoValidate }),
      }))
      return (s) => s.pipelines.save({ projectId, mainBranch: op.mainBranch, stages })
    }
    case 'pipelineReorder': {
      const pipeline = await reference.pipelines.get(projectOf(op.project))
      const ids = (pipeline?.stages ?? [])
        .map((stage, i) => ({ id: stage.id, key: op.keys[i] ?? i }))
        .sort((a, b) => a.key - b.key)
        .map((entry) => entry.id)
      const ordered =
        op.broken === 'drop'
          ? ids.slice(1)
          : op.broken === 'dup'
            ? [...ids, ids[0] ?? 'stage-missing']
            : op.broken === 'foreign'
              ? [...ids.slice(1), 'stage-missing']
              : ids
      const pipelineId = pipeline?.id ?? 'pipeline-missing'
      return (s) => s.pipelines.reorder(pipelineId, ordered)
    }
    case 'pipelineSetAutoValidate': {
      const pipeline = await reference.pipelines.get(projectOf(op.project))
      const pipelineId = pipeline?.id ?? 'pipeline-missing'
      const stageId =
        op.stage === undefined
          ? undefined
          : pick((pipeline?.stages ?? []).map((st) => st.id), op.stage, 'stage-missing')
      return (s) => s.pipelines.setAutoValidate(pipelineId, op.on, stageId)
    }
    case 'pipelineGet': {
      const projectId = projectOf(op.project)
      return (s) => s.pipelines.get(projectId)
    }
    case 'promoCreate': {
      const projectId = projectOf(op.project)
      const stageIds = await stageIdsOf(projectId)
      const storyIds = await storyIdsOf(projectId)
      const input = {
        projectId,
        sourceStageId: pick(stageIds, op.source, 'stage-missing'),
        destStageId: pick(stageIds, op.dest, 'stage-missing'),
        storyIds: op.stories.map((i) => pick(storyIds, i, 'US-9999')),
        isBackPromotion: op.isBackPromotion,
        destEnvBranch: op.destEnvBranch,
      }
      return (s) => s.promotions.create(input)
    }
    case 'promoSetState': {
      const projectId = projectOf(op.project)
      const id = pick((await promotionsOf(projectId)).map((p) => p.id), op.promotion, 'P9999')
      const storyIds = await storyIdsOf(projectId)
      const patch: Partial<Promotion> = {}
      if (op.patch.deployment !== undefined) patch.deploymentId = deploymentOf(op.patch.deployment)
      if (op.patch.stories !== undefined) {
        patch.storyIds = op.patch.stories.map((i) => pick(storyIds, i, 'US-9999'))
      }
      if (op.patch.branch !== undefined) patch.branch = op.patch.branch
      return (s) => s.promotions.setState(projectId, id, op.state, patch)
    }
    case 'promoGet': {
      const projectId = projectOf(op.project)
      const id = pick((await promotionsOf(projectId)).map((p) => p.id), op.promotion, 'P9999')
      return (s) => s.promotions.get(projectId, id)
    }
    case 'promoListActive':
      return (s) => s.promotions.listActive()
    case 'statusSet': {
      const projectId = projectOf(op.project)
      const status = {
        storyId: pick(await storyIdsOf(projectId), op.story, 'US-9999'),
        stageId: pick(await stageIdsOf(projectId), op.stage, 'stage-missing'),
        value: op.value,
        promotionId:
          op.promotion === null
            ? null
            : pick((await promotionsOf(projectId)).map((p) => p.id), op.promotion, 'P9999'),
        updatedAt: op.updatedAt,
        priorValue: op.priorValue,
        priorPromotionId:
          op.priorPromotion === null
            ? null
            : pick((await promotionsOf(projectId)).map((p) => p.id), op.priorPromotion, 'P9999'),
      }
      return (s) => s.storyStageStatuses.set(projectId, status)
    }
    case 'statusList': {
      const projectId = projectOf(op.project)
      return (s) => s.storyStageStatuses.forProject(projectId)
    }
    case 'runCreate': {
      const projectId = projectOf(op.project)
      const stageIds = await stageIdsOf(projectId)
      const storyIds = await storyIdsOf(projectId)
      const promotion = pick<Promotion | null>(await promotionsOf(projectId), op.promotion, null)
      const input = {
        promotionId: promotion?.id ?? 'P9999',
        projectId,
        sourceStageId: pick(stageIds, op.source, 'stage-missing'),
        destStageId: pick(stageIds, op.dest, 'stage-missing'),
        storyIds: op.stories.map((i) => pick(storyIds, i, 'US-9999')),
        branch: promotion?.branch ?? 'promotion/P9999-int',
      }
      return (s) => s.pipelineRuns.create(input)
    }
    case 'runUpdate': {
      const id = runOf(op.run)
      const run = await reference.pipelineRuns.get(id)
      const storyIds = run ? await storyIdsOf(run.projectId) : []
      const { mergeResults, deployment, ...rest } = op.patch
      const patch: Partial<PipelineRun> = { ...rest }
      if (mergeResults !== undefined) {
        patch.mergeResults = mergeResults.map(({ story, result }) => ({
          storyId: pick(storyIds, story, 'US-9999'),
          result,
        }))
      }
      if (deployment !== undefined) patch.deploymentId = deploymentOf(deployment)
      return Object.assign((s: Storage) => s.pipelineRuns.update(id, patch), { runPatch: patch })
    }
    case 'runAppendLog': {
      const id = runOf(op.run)
      const line = { step: op.step, level: op.level, message: op.message, at: op.at }
      return (s) => s.pipelineRuns.appendLog(id, line)
    }
    case 'runGet': {
      const id = runOf(op.run)
      return (s) => s.pipelineRuns.get(id)
    }
    case 'runList': {
      const projectId = projectOf(op.project)
      const promotionId = pick(
        (await promotionsOf(projectId)).map((p) => p.id),
        op.promotion,
        'P9999',
      )
      return (s) => s.pipelineRuns.listForPromotion(projectId, promotionId)
    }
    case 'runLogs': {
      const id = runOf(op.run)
      return (s) => s.pipelineRuns.logs(id)
    }
  }
}

/** Everything a project owns in the pipeline tables. */
async function projectState(storage: Storage, projectId: string) {
  const promotions = await storage.promotions.list(projectId)
  const runs: Record<string, unknown> = {}
  for (const p of [...promotions.map((x) => x.id), 'P9999']) {
    runs[p] = await storage.pipelineRuns.listForPromotion(projectId, p)
  }
  return {
    stories: await storage.userStories.list(projectId),
    pipeline: await storage.pipelines.get(projectId),
    promotions,
    statuses: await storage.storyStageStatuses.forProject(projectId),
    runs,
  }
}

async function finalState(storage: Storage, pools: Pools) {
  // List queries filter by mode (R16.6): each mode's projects with their data.
  const byMode: Record<string, unknown> = {}
  for (const m of MODES) {
    const projects = await storage.projects.list({ mode: m })
    expect(projects.every((p) => p.mode === m)).toBe(true)
    const data: Record<string, unknown> = {}
    for (const p of projects) data[p.id] = await projectState(storage, p.id)
    byMode[m] = { projects, data }
  }
  // Removed projects must have no pipeline data left in either storage.
  const all: Record<string, unknown> = {}
  for (const id of pools.projects) all[id] = await projectState(storage, id)
  const runs: Record<string, unknown> = {}
  for (const id of pools.runs) {
    runs[id] = { run: await storage.pipelineRuns.get(id), logs: await storage.pipelineRuns.logs(id) }
  }
  return { byMode, all, runs, active: await storage.promotions.listActive() }
}

function isActive(state: PromotionState): boolean {
  return !INACTIVE_PROMOTION_STATES.includes(state)
}

describe('Property 28: SQLite and in-memory storage behave alike for pipeline tables', () => {
  it('gives equal results and equal final state for every operation sequence', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(0, 1),
        // Start with a few project creates so most references resolve to a real project.
        fc.array(
          newProject.map((input): Op => ({ op: 'projCreate', input })),
          { minLength: 1, maxLength: 3 },
        ),
        fc.array(operation, { minLength: 10, maxLength: 60, size: 'max' }),
        async (stepSeconds, setup, rest) => {
          const ops = [...setup, ...rest]
          const memory = new MemoryStorage({ now: makeClock(stepSeconds), newId: makeIds() })
          const sqlite = new SqliteStorage({
            path: ':memory:',
            now: makeClock(stepSeconds),
            newId: makeIds(),
          })
          try {
            const seeded = await seed(memory)
            expect(await seed(sqlite)).toEqual(seeded)
            const pools: Pools = { projects: [], runs: [], ...seeded }

            for (const [index, op] of ops.entries()) {
              const call = await concretize(op, memory, pools)

              // State the extra checks below compare against, read before the step.
              const promoProject =
                op.op === 'promoCreate' ? pick(pools.projects, op.project, 'project-missing') : null
              const hadActive = promoProject
                ? (await memory.promotions.list(promoProject)).some((p) => isActive(p.state))
                : false
              const runBefore =
                op.op === 'runUpdate'
                  ? await sqlite.pipelineRuns.get(pick(pools.runs, op.run, 'run-missing'))
                  : null

              const expected = await capture(() => call(memory))
              const actual = await capture(() => call(sqlite))
              expect({ index, op: op.op, outcome: actual }).toEqual({
                index,
                op: op.op,
                outcome: expected,
              })

              // A second active promotion is rejected by both (R14.11).
              if (op.op === 'promoCreate' && hadActive) {
                expect(actual).toEqual({
                  error: { class: 'StorageConstraintError', constraint: 'promotion_active' },
                })
              }

              // A saved Pipeline_Run reads back exactly, with its merge results,
              // deployment id, validation result, env merge result, and status (R15.1, R15.3).
              if (op.op === 'runUpdate' && runBefore && 'value' in actual) {
                expect(await sqlite.pipelineRuns.get(runBefore.id)).toEqual({
                  ...runBefore,
                  ...call.runPatch,
                })
              }

              if (op.op === 'projCreate' && 'value' in expected) {
                pools.projects.push((expected.value as { id: string }).id)
              }
              if (op.op === 'runCreate' && 'value' in expected) {
                pools.runs.push((expected.value as PipelineRun).id)
              }
            }
            expect(await finalState(sqlite, pools)).toEqual(await finalState(memory, pools))
          } finally {
            sqlite.close()
          }
        },
      ),
      { numRuns: 150 },
    )
  })
})
