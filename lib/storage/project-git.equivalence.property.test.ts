// Feature: local-projects-and-version-control, Property 17
// SQLite and in-memory storage behave alike for Git settings.
// **Validates: Requirements 7.7, 12.4**
//
// Model-based, in the style of projects.equivalence.property.test.ts: a
// generated sequence of projectGit.save/get/remove, projects.setVersionControl,
// projects.remove, and Retrieve_Snapshot saves (standing in for pipeline data)
// is applied to MemoryStorage (the reference) and to SqliteStorage. Every
// return value, including a thrown error's class and constraint, must be
// equal, and so must the final state read back through the get methods.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { redactRemoteUrl } from '../git/redact'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type { RetrieveSnapshot } from '../projects/types'
import type { NewLocalProject, ProjectGitSettings, Storage } from './types'

// --- Generators -------------------------------------------------------------

const ref = fc.nat({ max: 5 })
const isoTime = fc
  .integer({ min: 0, max: 5 })
  .map((n) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString())

const newProject: fc.Arbitrary<NewLocalProject> = fc.record({
  mode: fc.constantFrom('cli' as const, 'sample' as const),
  label: fc.constantFrom('Alpha', 'alpha', 'Beta', 'Gamma'),
  root: fc.constantFrom('/work/a', '/work/b', '/work/c'),
  defaultPackageDir: fc.constantFrom('force-app', 'src'),
})

// Remote URLs mix credential-bearing, already-redacted, SCP, and plain forms
// so the stored value is sometimes changed by redaction and sometimes not.
const remoteUrl = fc.oneof(
  fc.constant('https://github.com/acme/repo.git'),
  fc.constant('git@github.com:acme/repo.git'),
  fc.constant('https://[redacted]@dev.azure.com/org/_git/repo'),
  fc
    .record({
      user: fc.stringMatching(/^[a-z]{1,6}$/),
      token: fc.stringMatching(/^[A-Za-z0-9_]{1,12}$/),
      host: fc.constantFrom('github.com', 'gitlab.com', 'dev.azure.com'),
    })
    .map(({ user, token, host }) => `https://${user}:${token}@${host}/acme/repo.git`),
)

type GitInput = Omit<ProjectGitSettings, 'projectId'>

// No Remote means both remoteName and remoteUrl are null (R11.6).
const gitInput: fc.Arbitrary<GitInput> = fc
  .record({
    remote: fc.option(
      fc.record({ name: fc.constantFrom('origin', 'upstream'), url: remoteUrl }),
      { nil: null },
    ),
    mainBranch: fc.constantFrom('main', 'master', 'trunk'),
    identitySet: fc.boolean(),
    updatedAt: isoTime,
  })
  .map(({ remote, mainBranch, identitySet, updatedAt }) => ({
    remoteName: remote?.name ?? null,
    remoteUrl: remote?.url ?? null,
    mainBranch,
    identitySet,
    updatedAt,
  }))

type Op =
  | { op: 'projCreate'; input: NewLocalProject }
  | { op: 'projSetVersionControl'; project: number; on: boolean }
  | { op: 'projRemove'; project: number }
  | { op: 'projGet'; project: number }
  | { op: 'gitSave'; project: number; input: GitInput }
  | { op: 'gitGet'; project: number }
  | { op: 'gitRemove'; project: number }
  | { op: 'snapSave'; project: number; finishedAt: string }

const operation: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant('projCreate' as const), input: newProject }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('projSetVersionControl' as const),
      project: ref,
      on: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('projRemove' as const), project: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('projGet' as const), project: ref }) },
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant('gitSave' as const), project: ref, input: gitInput }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('gitGet' as const), project: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('gitRemove' as const), project: ref }) },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('snapSave' as const), project: ref, finishedAt: isoTime }),
  },
)

// --- Running a sequence -------------------------------------------------------

/** Project ids seen so far, taken from the reference's results. Removed projects stay. */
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

function settingsFor(projectId: string, input: GitInput): ProjectGitSettings {
  return { projectId, ...input }
}

function snapshotFor(projectId: string, finishedAt: string): RetrieveSnapshot {
  return {
    projectId,
    sourceEnvId: null,
    sourceLabel: 'Org',
    componentIds: ['ApexClass:A'],
    files: [{ path: 'force-app/a.cls', sha256: 'abcd1234' }],
    finishedAt,
  }
}

async function apply(storage: Storage, op: Op, projects: string[]): Promise<unknown> {
  const project = (i: number) => resolve(projects, i)
  switch (op.op) {
    case 'projCreate':
      return storage.projects.create(op.input)
    case 'projSetVersionControl':
      return storage.projects.setVersionControl(project(op.project), op.on)
    case 'projRemove':
      return storage.projects.remove(project(op.project))
    case 'projGet':
      return storage.projects.get(project(op.project))
    case 'gitSave':
      return storage.projectGit.save(settingsFor(project(op.project), op.input))
    case 'gitGet':
      return storage.projectGit.get(project(op.project))
    case 'gitRemove':
      return storage.projectGit.remove(project(op.project))
    case 'snapSave':
      return storage.retrieveSnapshots.save(snapshotFor(project(op.project), op.finishedAt))
  }
}

async function projectState(storage: Storage, id: string) {
  return {
    project: await storage.projects.get(id),
    git: await storage.projectGit.get(id),
    snapshot: await storage.retrieveSnapshots.get(id),
  }
}

async function finalState(storage: Storage, projects: string[]) {
  const state: Record<string, unknown> = {}
  for (const id of projects) state[id] = await projectState(storage, id)
  return state
}

describe('Property 17: SQLite and in-memory storage behave alike for Git settings', () => {
  it('gives equal results and equal final state for every operation sequence', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(0, 1),
        fc.array(operation, { minLength: 1, maxLength: 40 }),
        async (stepSeconds, ops) => {
          const memory = new MemoryStorage({ now: makeClock(stepSeconds), newId: makeIds() })
          const sqlite = new SqliteStorage({
            path: ':memory:',
            now: makeClock(stepSeconds),
            newId: makeIds(),
          })
          try {
            const projects: string[] = []
            for (const [index, op] of ops.entries()) {
              const target = 'project' in op ? resolve(projects, op.project) : null
              const before =
                op.op === 'projSetVersionControl' && target
                  ? await projectState(sqlite, target)
                  : null

              const expected = await capture(() => apply(memory, op, projects))
              const actual = await capture(() => apply(sqlite, op, projects))
              expect({ index, op: op.op, outcome: actual }).toEqual({
                index,
                op: op.op,
                outcome: expected,
              })

              // setVersionControl changes only versionControl; Git settings and
              // pipeline data are kept (R7.7, R12.4).
              if (before?.project && 'value' in actual && op.op === 'projSetVersionControl') {
                expect(await projectState(sqlite, before.project.id)).toEqual({
                  ...before,
                  project: { ...before.project, versionControl: op.on },
                })
              }

              // A saved ProjectGitSettings reads back exactly, with its Remote
              // URL redacted.
              if (op.op === 'gitSave' && 'value' in actual && target) {
                const saved = settingsFor(target, op.input)
                expect(await sqlite.projectGit.get(target)).toEqual({
                  ...saved,
                  remoteUrl: saved.remoteUrl === null ? null : redactRemoteUrl(saved.remoteUrl),
                })
              }

              // Removing a project cascades to its Git settings.
              if (op.op === 'projRemove' && 'value' in actual && target) {
                expect(await sqlite.projectGit.get(target)).toBeNull()
              }

              if (op.op === 'projCreate' && 'value' in expected) {
                projects.push((expected.value as { id: string }).id)
              }
            }
            expect(await finalState(sqlite, projects)).toEqual(await finalState(memory, projects))
          } finally {
            sqlite.close()
          }
        },
      ),
      { numRuns: 150 },
    )
  })
})
