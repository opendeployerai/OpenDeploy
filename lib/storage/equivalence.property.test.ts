// Feature: salesforce-cli-integration, Property 4
// SQLite storage behaves like the in-memory reference.
// **Validates: Requirements 3.6, 9.8, 14.2, 6.7**
//
// Model-based: a generated sequence of Storage_Interface operations is applied
// to MemoryStorage (the reference) and to SqliteStorage. Every return value,
// including a thrown error's class and constraint, must be equal, and so must
// the final state read back through the list methods. Both storages get the
// same deterministic clock and id generator, so generated ids and timestamps
// line up only if both call them the same way.
//
// Operations refer to records by index into the ids seen so far; one extra
// index per pool resolves to an id that does not exist. Values are JSON-safe
// because SQLite stores them as JSON.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import type {
  ComponentError,
  DeployOutcome,
  NewEnvironment,
  OrgSourceMode,
  SelectedChange,
  Storage,
  TestFailure,
  TestLevel,
  ValidationOutcome,
} from './types'
import type { StepView } from '../deployment-types'

// --- Generators -------------------------------------------------------------

const ref = fc.nat({ max: 7 })
const mode = fc.constantFrom<OrgSourceMode>('cli', 'sample')
const isoTime = fc
  .integer({ min: 0, max: 5 })
  .map((n) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString())
const text = fc.string({ maxLength: 8 })
const nullableText = fc.option(text, { nil: null })
// Small pools so label and username conflicts (including case) happen often.
const label = fc.constantFrom('Dev', 'dev', 'DEV', 'QA', 'Prod', 'prod', 'UAT')
const username = fc.constantFrom('a@x.com', 'b@x.com', 'c@x.com', 'A@x.com')
const testLevel = fc.constantFrom<TestLevel>('NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg')

const selectedChange: fc.Arbitrary<SelectedChange> = fc.record({
  id: fc.string({ minLength: 1, maxLength: 12 }),
  type: text,
  name: text,
  modifiedBy: text,
  lastModified: isoTime,
  kind: fc.constantFrom('changed', 'deleted'),
})
const step: fc.Arbitrary<StepView> = fc.record({
  label: text,
  state: fc.constantFrom('pending', 'active', 'done', 'failed', 'canceled'),
})
const componentError: fc.Arbitrary<ComponentError> = fc.record({
  component: text,
  type: text,
  fileName: text,
  line: fc.option(fc.nat({ max: 999 }), { nil: null }),
  column: fc.option(fc.nat({ max: 999 }), { nil: null }),
  problem: text,
})
const testFailure: fc.Arbitrary<TestFailure> = fc.record({
  className: text,
  methodName: text,
  message: text,
  stackTrace: nullableText,
})
const deployOutcome: fc.Arbitrary<DeployOutcome> = fc.record({
  status: fc.constantFrom('succeeded', 'failed', 'canceled'),
  finishedAt: isoTime,
  steps: fc.array(step, { maxLength: 3 }),
  errors: fc.array(componentError, { maxLength: 2 }),
  testFailures: fc.array(testFailure, { maxLength: 2 }),
  failureMessage: nullableText,
})
const validationOutcome: fc.Arbitrary<ValidationOutcome> = fc.record({
  status: fc.constantFrom('succeeded', 'failed'),
  finishedAt: isoTime,
  quickDeployEligible: fc.boolean(),
  errors: fc.array(componentError, { maxLength: 2 }),
  testFailures: fc.array(testFailure, { maxLength: 2 }),
})
// Round-trip through JSON so the generated value is exactly what JSON keeps
// (for example, -0 becomes 0).
const parts = fc
  .array(fc.jsonValue({ maxDepth: 2 }), { maxLength: 3 })
  .map((value) => JSON.parse(JSON.stringify(value)) as unknown[])

const newEnvironment: fc.Arbitrary<NewEnvironment> = fc.record({
  username,
  alias: nullableText,
  label,
  orgType: fc.constantFrom('production', 'sandbox', 'scratch'),
  instanceUrl: nullableText,
  mode,
})

type Op =
  | { op: 'envCreate'; input: NewEnvironment }
  | { op: 'envUpdate'; env: number; label: string | undefined }
  | { op: 'envReorder'; envs: number[] }
  | { op: 'envRemove'; env: number }
  | { op: 'envGet'; env: number }
  | {
      op: 'depCreate'
      mode: OrgSourceMode
      name: string
      source: number
      target: number
      selectionHash: string
    }
  | { op: 'depSaveSelection'; dep: number; changes: SelectedChange[]; selectionHash: string }
  | { op: 'depQueue'; dep: number }
  | { op: 'depMarkRunning'; dep: number; startedAt: string }
  | { op: 'depRecordJob'; dep: number; kind: 'deploy' | 'validation'; jobId: string }
  | { op: 'depRecordProgress'; dep: number; steps: StepView[]; polledAt: string }
  | { op: 'depFinish'; dep: number; result: DeployOutcome }
  | { op: 'depStartValidation'; dep: number; testLevel: TestLevel; selectionHash: string }
  | { op: 'depFinishValidation'; dep: number; result: ValidationOutcome }
  | { op: 'depGet'; dep: number }
  | { op: 'depList'; mode: OrgSourceMode }
  | { op: 'depListRunning' }
  | { op: 'convCreate' }
  | { op: 'convTouch'; conv: number; title: string | undefined }
  | { op: 'convRemove'; conv: number }
  | { op: 'convGet'; conv: number }
  | { op: 'convList' }
  | {
      op: 'msgInsert'
      conv: number
      clientMessageId: string
      role: 'user' | 'assistant'
      content: string
      parts: unknown[]
    }
  | { op: 'msgList'; conv: number; limit: number | undefined }
  | { op: 'settingsSet'; value: number }
  | { op: 'settingsGet' }

const operation: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant('envCreate' as const), input: newEnvironment }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('envUpdate' as const),
      env: ref,
      label: fc.option(label, { nil: undefined }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('envReorder' as const), envs: fc.array(ref, { maxLength: 5 }) }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('envRemove' as const), env: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('envGet' as const), env: ref }) },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('depCreate' as const),
      mode,
      name: fc.oneof(
        { weight: 1, arbitrary: fc.constant('') },
        { weight: 8, arbitrary: fc.string({ minLength: 1, maxLength: 10 }) },
        { weight: 1, arbitrary: fc.string({ minLength: 81, maxLength: 81 }) },
      ),
      source: ref,
      target: ref,
      selectionHash: text,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('depSaveSelection' as const),
      dep: ref,
      changes: fc.array(selectedChange, { maxLength: 3 }),
      selectionHash: text,
    }),
  },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('depQueue' as const), dep: ref }) },
  {
    weight: 3,
    arbitrary: fc.record({ op: fc.constant('depMarkRunning' as const), dep: ref, startedAt: isoTime }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('depRecordJob' as const),
      dep: ref,
      kind: fc.constantFrom<'deploy' | 'validation'>('deploy', 'validation'),
      jobId: text,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('depRecordProgress' as const),
      dep: ref,
      steps: fc.array(step, { maxLength: 3 }),
      polledAt: isoTime,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ op: fc.constant('depFinish' as const), dep: ref, result: deployOutcome }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('depStartValidation' as const),
      dep: ref,
      testLevel,
      selectionHash: text,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('depFinishValidation' as const),
      dep: ref,
      result: validationOutcome,
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('depGet' as const), dep: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('depList' as const), mode }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('depListRunning' as const) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('convCreate' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('convTouch' as const),
      conv: ref,
      title: fc.option(text, { nil: undefined }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('convRemove' as const), conv: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('convGet' as const), conv: ref }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('convList' as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('msgInsert' as const),
      conv: ref,
      // A small pool so duplicate client message ids happen often.
      clientMessageId: fc.constantFrom('m1', 'm2', 'm3', 'm4'),
      role: fc.constantFrom<'user' | 'assistant'>('user', 'assistant'),
      content: text,
      parts,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('msgList' as const),
      conv: ref,
      limit: fc.option(fc.nat({ max: 5 }), { nil: undefined }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('settingsSet' as const),
      value: fc.integer({ min: 1, max: 365 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('settingsGet' as const) }) },
)

// --- Running a sequence -------------------------------------------------------

/** Ids seen so far, taken from the reference's results. */
type Pools = { envs: string[]; deps: string[]; convs: string[] }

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

async function apply(storage: Storage, op: Op, pools: Pools): Promise<unknown> {
  const env = (i: number) => resolve(pools.envs, i)
  const dep = (i: number) => resolve(pools.deps, i)
  const conv = (i: number) => resolve(pools.convs, i)
  switch (op.op) {
    case 'envCreate':
      return storage.environments.create(op.input)
    case 'envUpdate':
      return storage.environments.update(env(op.env), op.label === undefined ? {} : { label: op.label })
    case 'envReorder':
      return storage.environments.reorder(op.envs.map(env))
    case 'envRemove':
      return storage.environments.remove(env(op.env))
    case 'envGet':
      return storage.environments.get(env(op.env))
    case 'depCreate': {
      const sourceEnvId = env(op.source)
      const targetEnvId = env(op.target)
      return storage.deployments.create({
        mode: op.mode,
        name: op.name,
        sourceEnvId,
        targetEnvId,
        sourceUsername: `${sourceEnvId}@snapshot`,
        targetUsername: `${targetEnvId}@snapshot`,
        sourceLabel: `Source ${sourceEnvId}`,
        targetLabel: `Target ${targetEnvId}`,
        targetOrgType: 'sandbox',
        selectionHash: op.selectionHash,
      })
    }
    case 'depSaveSelection':
      return storage.deployments.saveSelection(dep(op.dep), op.changes, op.selectionHash)
    case 'depQueue':
      return storage.deployments.queue(dep(op.dep))
    case 'depMarkRunning':
      return storage.deployments.markRunning(dep(op.dep), op.startedAt)
    case 'depRecordJob':
      return storage.deployments.recordJob(dep(op.dep), op.kind, op.jobId)
    case 'depRecordProgress':
      return storage.deployments.recordProgress(dep(op.dep), { steps: op.steps, polledAt: op.polledAt })
    case 'depFinish':
      return storage.deployments.finish(dep(op.dep), op.result)
    case 'depStartValidation':
      return storage.deployments.startValidation(dep(op.dep), {
        testLevel: op.testLevel,
        selectionHash: op.selectionHash,
      })
    case 'depFinishValidation':
      return storage.deployments.finishValidation(dep(op.dep), op.result)
    case 'depGet':
      return storage.deployments.get(dep(op.dep))
    case 'depList':
      return storage.deployments.list({ mode: op.mode })
    case 'depListRunning':
      return storage.deployments.listRunning()
    case 'convCreate':
      return storage.conversations.create()
    case 'convTouch':
      return storage.conversations.touch(conv(op.conv), op.title)
    case 'convRemove':
      return storage.conversations.remove(conv(op.conv))
    case 'convGet':
      return storage.conversations.get(conv(op.conv))
    case 'convList':
      return storage.conversations.list()
    case 'msgInsert':
      return storage.messages.insert({
        conversationId: conv(op.conv),
        clientMessageId: op.clientMessageId,
        role: op.role,
        content: op.content,
        parts: op.parts,
      })
    case 'msgList':
      return storage.messages.list(conv(op.conv), op.limit)
    case 'settingsSet':
      return storage.settings.set('recentChangesWindowDays', op.value)
    case 'settingsGet':
      return storage.settings.get('recentChangesWindowDays')
  }
}

/** Records ids created by a successful operation so later operations can refer to them. */
function remember(op: Op, outcome: Outcome, pools: Pools): void {
  if (!('value' in outcome)) return
  const created = outcome.value as { id: string }
  if (op.op === 'envCreate') pools.envs.push(created.id)
  if (op.op === 'depCreate') pools.deps.push(created.id)
  if (op.op === 'convCreate') pools.convs.push(created.id)
}

async function finalState(storage: Storage, pools: Pools) {
  const messages: Record<string, unknown> = {}
  for (const id of pools.convs) messages[id] = await storage.messages.list(id)
  return {
    environments: await storage.environments.list(),
    cliDeployments: await storage.deployments.list({ mode: 'cli' }),
    sampleDeployments: await storage.deployments.list({ mode: 'sample' }),
    running: await storage.deployments.listRunning(),
    conversations: await storage.conversations.list(),
    messages,
    window: await storage.settings.get('recentChangesWindowDays'),
  }
}

describe('Property 4: SQLite storage behaves like the in-memory reference', () => {
  it('gives equal results and equal final state for every operation sequence', async () => {
    await fc.assert(
      fc.asyncProperty(
        // A clock step of 0 makes every timestamp equal, which exercises the
        // insertion-order tie-breaks.
        fc.constantFrom(0, 1),
        fc.array(operation, { minLength: 1, maxLength: 60 }),
        async (stepSeconds, ops) => {
          const memory = new MemoryStorage({ now: makeClock(stepSeconds), newId: makeIds() })
          const sqlite = new SqliteStorage({
            path: ':memory:',
            now: makeClock(stepSeconds),
            newId: makeIds(),
          })
          try {
            const pools: Pools = { envs: [], deps: [], convs: [] }
            for (const [index, op] of ops.entries()) {
              const expected = await capture(() => apply(memory, op, pools))
              const actual = await capture(() => apply(sqlite, op, pools))
              expect({ index, op: op.op, outcome: actual }).toEqual({
                index,
                op: op.op,
                outcome: expected,
              })

              // Saving a selection clears the validation, and the stored
              // changes read back exactly as written (Requirements 9.8, 14.2).
              if (op.op === 'depSaveSelection' && 'value' in actual) {
                const result = actual.value as Awaited<ReturnType<Storage['deployments']['saveSelection']>>
                if (result.ok) {
                  expect(result.deployment.validation.status).toBe('none')
                  expect(result.deployment.changes).toEqual(op.changes)
                  const stored = await sqlite.deployments.get(result.deployment.id)
                  expect(stored?.changes).toEqual(op.changes)
                }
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
