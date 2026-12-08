// Feature: local-projects-and-version-control, Property 11
// SQLite and in-memory storage behave alike for projects and sources.
// **Validates: Requirements 6.1, 12.4, 12.5**
//
// Model-based, in the style of equivalence.property.test.ts: a generated
// sequence of project, Retrieve_Snapshot, and deployment-source operations is
// applied to MemoryStorage (the reference) and to SqliteStorage. Every return
// value, including a thrown error's class and constraint, must be equal, and
// so must the final state read back through the list and get methods.
//
// Deployment sources are limited to `org` and `project`. Promotion sources are
// not fully persisted by SQLite yet (no promotion id column), so they are left
// out of the generated operations.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type {
  DeploymentSource,
  FileHash,
  NewLocalProject,
  RetrieveSnapshot,
} from '../projects/types'
import type { NewEnvironment, OrgSourceMode, Storage } from './types'

// --- Generators -------------------------------------------------------------

const ref = fc.nat({ max: 7 })
const mode = fc.constantFrom<OrgSourceMode>('cli', 'sample')
const text = fc.string({ maxLength: 8 })
const isoTime = fc
  .integer({ min: 0, max: 5 })
  .map((n) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString())
// Small pools so label (including case) and root conflicts happen often.
const projectLabel = fc.constantFrom('Alpha', 'alpha', 'ALPHA', 'Beta', 'Gamma', 'gamma')
const projectRoot = fc.constantFrom('/work/a', '/work/b', '/work/c', '/work/d')

const newEnvironment: fc.Arbitrary<NewEnvironment> = fc.record({
  username: fc.constantFrom('a@x.com', 'b@x.com', 'c@x.com'),
  alias: fc.constant(null),
  label: fc.constantFrom('Dev', 'QA', 'Prod'),
  orgType: fc.constantFrom('production', 'sandbox', 'scratch'),
  instanceUrl: fc.constant(null),
  mode,
})

const newProject: fc.Arbitrary<NewLocalProject> = fc.record({
  mode,
  label: projectLabel,
  root: projectRoot,
  defaultPackageDir: fc.constantFrom('force-app', 'src', 'pkg/main'),
})

const files: fc.Arbitrary<FileHash[]> = fc
  .uniqueArray(
    fc.record({
      path: fc.constantFrom('force-app/a.cls', 'force-app/b.cls', 'src/c.xml', 'src/d/e.js'),
      sha256: fc.stringMatching(/^[0-9a-f]{8}$/),
    }),
    { selector: (f) => f.path, maxLength: 4 },
  )
  .map((list) => [...list].sort((a, b) => a.path.localeCompare(b.path)))

/** A snapshot with its project and source environment given by pool index. */
type SnapshotOp = {
  op: 'snapSave'
  project: number
  sourceEnv: number | null
  sourceLabel: string
  componentIds: string[]
  files: FileHash[]
  finishedAt: string
}

type SourceChoice = { kind: 'org' } | { kind: 'project'; project: number; projectLabel: string }

type Op =
  | { op: 'envCreate'; input: NewEnvironment }
  | { op: 'projCreate'; input: NewLocalProject }
  | { op: 'projSetVersionControl'; project: number; on: boolean }
  | { op: 'projRemove'; project: number }
  | { op: 'projGet'; project: number }
  | { op: 'projList'; mode: OrgSourceMode }
  | SnapshotOp
  | { op: 'snapGet'; project: number }
  | {
      op: 'depCreate'
      mode: OrgSourceMode
      source: SourceChoice | undefined
      sourceEnv: number
      targetEnv: number
    }
  | { op: 'depGet'; dep: number }
  | { op: 'depList'; mode: OrgSourceMode }

const sourceChoice: fc.Arbitrary<SourceChoice | undefined> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: fc.constant({ kind: 'org' as const }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('project' as const),
      project: ref,
      projectLabel,
    }),
  },
)

const operation: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant('envCreate' as const), input: newEnvironment }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('projCreate' as const), input: newProject }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('projSetVersionControl' as const),
      project: ref,
      on: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('projRemove' as const), project: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('projGet' as const), project: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('projList' as const), mode }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('snapSave' as const),
      project: ref,
      sourceEnv: fc.option(ref, { nil: null }),
      sourceLabel: text,
      componentIds: fc.array(fc.constantFrom('ApexClass:A', 'ApexClass:B', 'CustomObject:C__c'), {
        maxLength: 3,
      }),
      files,
      finishedAt: isoTime,
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('snapGet' as const), project: ref }) },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('depCreate' as const),
      mode,
      source: sourceChoice,
      sourceEnv: ref,
      targetEnv: ref,
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('depGet' as const), dep: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('depList' as const), mode }) },
)

// --- Running a sequence -------------------------------------------------------

/** Ids seen so far, taken from the reference's results. Removed projects stay. */
type Pools = { envs: string[]; projects: string[]; deps: string[] }

function resolve(pool: string[], index: number): string {
  const slot = index % (pool.length + 1)
  return slot < pool.length ? pool[slot] : `missing-${index}`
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

function snapshotFor(op: SnapshotOp, pools: Pools): RetrieveSnapshot {
  return {
    projectId: resolve(pools.projects, op.project),
    sourceEnvId: op.sourceEnv === null ? null : resolve(pools.envs, op.sourceEnv),
    sourceLabel: op.sourceLabel,
    componentIds: op.componentIds,
    files: op.files,
    finishedAt: op.finishedAt,
  }
}

function sourceFor(choice: SourceChoice | undefined, pools: Pools): DeploymentSource | undefined {
  if (choice === undefined || choice.kind === 'org') return choice
  return {
    kind: 'project',
    projectId: resolve(pools.projects, choice.project),
    projectLabel: choice.projectLabel,
  }
}

async function apply(storage: Storage, op: Op, pools: Pools): Promise<unknown> {
  const env = (i: number) => resolve(pools.envs, i)
  const project = (i: number) => resolve(pools.projects, i)
  switch (op.op) {
    case 'envCreate':
      return storage.environments.create(op.input)
    case 'projCreate':
      return storage.projects.create(op.input)
    case 'projSetVersionControl':
      return storage.projects.setVersionControl(project(op.project), op.on)
    case 'projRemove':
      return storage.projects.remove(project(op.project))
    case 'projGet':
      return storage.projects.get(project(op.project))
    case 'projList':
      return storage.projects.list({ mode: op.mode })
    case 'snapSave':
      return storage.retrieveSnapshots.save(snapshotFor(op, pools))
    case 'snapGet':
      return storage.retrieveSnapshots.get(project(op.project))
    case 'depCreate': {
      const sourceEnvId = env(op.sourceEnv)
      const targetEnvId = env(op.targetEnv)
      const source = sourceFor(op.source, pools)
      return storage.deployments.create({
        mode: op.mode,
        name: 'Deployment',
        sourceEnvId,
        targetEnvId,
        sourceUsername: `${sourceEnvId}@snapshot`,
        targetUsername: `${targetEnvId}@snapshot`,
        sourceLabel: `Source ${sourceEnvId}`,
        targetLabel: `Target ${targetEnvId}`,
        targetOrgType: 'sandbox',
        selectionHash: 'hash',
        ...(source === undefined ? {} : { source }),
      })
    }
    case 'depGet':
      return storage.deployments.get(resolve(pools.deps, op.dep))
    case 'depList':
      return storage.deployments.list({ mode: op.mode })
  }
}

/** Records ids created by a successful operation so later operations can refer to them. */
function remember(op: Op, outcome: Outcome, pools: Pools): void {
  if (!('value' in outcome)) return
  const created = outcome.value as { id: string }
  if (op.op === 'envCreate') pools.envs.push(created.id)
  if (op.op === 'projCreate') pools.projects.push(created.id)
  if (op.op === 'depCreate') pools.deps.push(created.id)
}

async function finalState(storage: Storage, pools: Pools) {
  const projects: Record<string, unknown> = {}
  const snapshots: Record<string, unknown> = {}
  for (const id of pools.projects) {
    projects[id] = await storage.projects.get(id)
    snapshots[id] = await storage.retrieveSnapshots.get(id)
  }
  const deployments: Record<string, unknown> = {}
  for (const id of pools.deps) deployments[id] = await storage.deployments.get(id)
  return {
    cliProjects: await storage.projects.list({ mode: 'cli' }),
    sampleProjects: await storage.projects.list({ mode: 'sample' }),
    projects,
    snapshots,
    cliDeployments: await storage.deployments.list({ mode: 'cli' }),
    sampleDeployments: await storage.deployments.list({ mode: 'sample' }),
    deployments,
  }
}

describe('Property 11: SQLite and in-memory storage behave alike for projects and sources', () => {
  it('gives equal results and equal final state for every operation sequence', async () => {
    await fc.assert(
      fc.asyncProperty(
        // A clock step of 0 makes every timestamp equal, which exercises the
        // insertion-order tie-breaks.
        fc.constantFrom(0, 1),
        fc.array(operation, { minLength: 1, maxLength: 50 }),
        async (stepSeconds, ops) => {
          const memory = new MemoryStorage({ now: makeClock(stepSeconds), newId: makeIds() })
          const sqlite = new SqliteStorage({
            path: ':memory:',
            now: makeClock(stepSeconds),
            newId: makeIds(),
          })
          try {
            const pools: Pools = { envs: [], projects: [], deps: [] }
            for (const [index, op] of ops.entries()) {
              const before =
                op.op === 'projSetVersionControl'
                  ? await sqlite.projects.get(resolve(pools.projects, op.project))
                  : null

              const expected = await capture(() => apply(memory, op, pools))
              const actual = await capture(() => apply(sqlite, op, pools))
              expect({ index, op: op.op, outcome: actual }).toEqual({
                index,
                op: op.op,
                outcome: expected,
              })

              // setVersionControl changes only the versionControl field (R12.4).
              if (op.op === 'projSetVersionControl' && before && 'value' in actual) {
                expect(await sqlite.projects.get(before.id)).toEqual({ ...before, versionControl: op.on })
              }

              // A saved snapshot reads back exactly (R12.4).
              if (op.op === 'snapSave' && 'value' in actual) {
                const saved = snapshotFor(op, pools)
                expect(await sqlite.retrieveSnapshots.get(saved.projectId)).toEqual(saved)
              }

              // A saved Deployment_Source reads back exactly, and list returns
              // the deployment with its stored source (R6.1, R12.5).
              if (op.op === 'depCreate' && 'value' in actual) {
                const created = actual.value as { id: string; source: DeploymentSource }
                const source = sourceFor(op.source, pools) ?? { kind: 'org' }
                expect(created.source).toEqual(source)
                expect((await sqlite.deployments.get(created.id))?.source).toEqual(source)
                const listed = (await sqlite.deployments.list({ mode: op.mode })).find(
                  (d) => d.id === created.id,
                )
                expect(listed?.source).toEqual(source)
              }
              remember(op, expected, pools)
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
