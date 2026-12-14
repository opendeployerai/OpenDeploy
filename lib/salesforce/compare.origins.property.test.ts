/**
 * Property 19: Each compared side has one origin per Change.
 *
 * For all id lists, tracking states, tracked component sets, `ensureFresh`
 * outcomes, and `live` flags, the hybrid side planner reads an id from history
 * if and only if `live` is off, `ensureFresh` succeeded, and the id is tracked
 * with a stored row. Otherwise it retrieves the id. Every id is read exactly
 * once per side, and the reported origin matches the source used.
 *
 * **Validates: Requirements 11.2, 11.3, 11.5**
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isTracked, type TrackingSelection } from '../org-history/selection'
import type { EnsureFreshResult, TrackingStatus } from '../org-history/tracker'
import {
  compareChanges,
  planHistorySide,
  type CompareSourceProvider,
  type HistoryTracker,
  type Origin,
  type SideResult,
} from './compare'
import type { OrgGateway, RetrieveResult } from './gateway'
import { stagingRoot } from './staging'

const RUNS = { numRuns: 100 }
const SYNCED = '2026-01-02T03:04:05.000Z'

/** Supported types, plus one unsupported type that "All supported metadata" never covers. */
const ID_POOL = [
  'ApexClass:A',
  'ApexClass:B',
  'ApexClass:C',
  'ApexTrigger:T1',
  'ApexTrigger:T2',
  'Bogus:X',
] as const
const TYPE_POOL = ['ApexClass', 'ApexTrigger', 'Bogus'] as const

type FreshOutcome = { kind: 'ok' } | { kind: 'fail'; reason: string } | { kind: 'throw'; reason: string }

/** One Environment's tracking state as seen by the fake tracker. */
type EnvState = {
  enabled: boolean
  selection: TrackingSelection
  fresh: FreshOutcome
  /** Ids with a stored tracked_components row; readComponent returns null for the rest. */
  stored: string[]
  /** Stored ids whose readComponent throws (treated as not readable). */
  unreadable: string[]
}

const reasonArb = fc.constantFrom('The history check did not finish within 30 seconds.', 'Sync failed: session expired.')

const freshArb: fc.Arbitrary<FreshOutcome> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<FreshOutcome>({ kind: 'ok' }) },
  { weight: 1, arbitrary: reasonArb.map((reason): FreshOutcome => ({ kind: 'fail', reason })) },
  { weight: 1, arbitrary: reasonArb.map((reason): FreshOutcome => ({ kind: 'throw', reason })) },
)

const envStateArb: fc.Arbitrary<EnvState> = fc.record({
  enabled: fc.boolean(),
  selection: fc.record({
    all: fc.boolean(),
    types: fc.subarray([...TYPE_POOL]),
    components: fc.subarray([...ID_POOL]),
  }),
  fresh: freshArb,
  stored: fc.subarray([...ID_POOL]),
  unreadable: fc.subarray([...ID_POOL], { maxLength: 2 }),
})

const idsArb = fc.shuffledSubarray([...ID_POOL])

function historyBody(envId: string, id: string): string {
  return `history ${envId} ${id}`
}

function liveBody(org: string, id: string): string {
  return `live ${org} ${id}`
}

function fileName(id: string): string {
  return `main/default/${id.replace(':', '/')}.txt`
}

type TrackerCalls = { getStatus: string[]; ensureFresh: string[]; readComponent: string[] }

/** A HistoryTracker over fixed per-Environment states that records every call. */
function fakeTracker(envs: Record<string, EnvState>): { tracker: HistoryTracker; calls: TrackerCalls } {
  const calls: TrackerCalls = { getStatus: [], ensureFresh: [], readComponent: [] }
  const tracker: HistoryTracker = {
    async getStatus(envId): Promise<TrackingStatus> {
      calls.getStatus.push(envId)
      const env = envs[envId]
      return {
        envId,
        enabled: env.enabled,
        intervalMinutes: 15,
        selection: env.selection,
        lastCheckAt: null,
        syncPoint: null,
        componentCount: env.stored.length,
        running: null,
        recentSyncs: [],
      }
    },
    async ensureFresh(envId): Promise<EnsureFreshResult> {
      calls.ensureFresh.push(envId)
      const { fresh } = envs[envId]
      if (fresh.kind === 'throw') throw new Error(fresh.reason)
      if (fresh.kind === 'fail') return { ok: false, reason: fresh.reason }
      return { ok: true, syncedAt: SYNCED }
    },
    async readComponent(envId, changeId) {
      calls.readComponent.push(`${envId}|${changeId}`)
      const env = envs[envId]
      if (!env.stored.includes(changeId)) return null
      if (env.unreadable.includes(changeId)) throw new Error('unreadable')
      return new Map([[fileName(changeId), historyBody(envId, changeId)]])
    },
  }
  return { tracker, calls }
}

/** The model of Property 19 for one side. */
function expectedSide(input: {
  ids: readonly string[]
  live: boolean
  hasTracker: boolean
  envId?: string
  env?: EnvState
}): { fromHistory: Set<string>; origin: (id: string) => Origin } {
  const { ids, env } = input
  const consults = !input.live && input.hasTracker && input.envId !== undefined && env !== undefined && env.enabled
  const freshOk = consults && env!.fresh.kind === 'ok'
  const fromHistory = new Set(
    freshOk
      ? ids.filter((id) => isTracked(env!.selection, id) && env!.stored.includes(id) && !env!.unreadable.includes(id))
      : [],
  )
  const fallbackReason = consults && env!.fresh.kind !== 'ok' ? (env!.fresh as { reason: string }).reason : undefined
  return {
    fromHistory,
    origin: (id) => {
      if (fromHistory.has(id)) return { kind: 'history', syncedAt: SYNCED }
      return fallbackReason !== undefined ? { kind: 'live', reason: fallbackReason } : { kind: 'live' }
    },
  }
}

describe('Property 19: planHistorySide', () => {
  it('reads each id from exactly one source and reports the matching origin', async () => {
    await fc.assert(
      fc.asyncProperty(
        idsArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        envStateArb,
        async (ids, live, hasTracker, hasEnv, env) => {
          const envId = hasEnv ? 'env-1' : undefined
          const { tracker, calls } = fakeTracker({ 'env-1': env })
          const retrieveCalls: string[][] = []
          const retrieve = async (requested: string[]): Promise<SideResult> => {
            retrieveCalls.push([...requested])
            return {
              files: new Map(requested.map((id) => [id, new Map([[fileName(id), liveBody('org', id)]])])),
              problems: new Map(),
            }
          }

          const side = await planHistorySide({
            changeIds: ids,
            envId,
            live,
            tracker: hasTracker ? tracker : undefined,
            retrieve,
          })
          const model = expectedSide({ ids, live, hasTracker, envId, env })

          // Every id is retrieved at most once in total, and only ids not read from history.
          const retrieved = retrieveCalls.flat()
          expect(new Set(retrieved).size).toBe(retrieved.length)
          expect(new Set(retrieved)).toEqual(new Set(ids.filter((id) => !model.fromHistory.has(id))))

          // readComponent is called at most once per id, and only after a successful ensureFresh.
          const reads = calls.readComponent
          expect(new Set(reads).size).toBe(reads.length)
          const consulted = !live && hasTracker && hasEnv && env.enabled
          if (!consulted) expect(calls.ensureFresh).toEqual([])
          if (!consulted || env.fresh.kind !== 'ok') expect(reads).toEqual([])
          for (const id of model.fromHistory) expect(reads).toContain(`env-1|${id}`)

          // One origin per id, matching the source of its files.
          expect([...side.origins.keys()].sort()).toEqual([...ids].sort())
          for (const id of ids) {
            expect(side.origins.get(id)).toEqual(model.origin(id))
            const body = model.fromHistory.has(id) ? historyBody('env-1', id) : liveBody('org', id)
            expect(side.files.get(id)).toEqual(new Map([[fileName(id), body]]))
          }
        },
      ),
      RUNS,
    )
  })
})

describe('Property 19: compareChanges with historySides', () => {
  let dataDir: string

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-compare-origins-'))
  })

  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true })
  })

  /** A gateway that writes `live <org> <id>` for every requested id and records requests per org. */
  function recordingGateway(): { gateway: OrgGateway; retrieved: Record<string, string[]> } {
    const retrieved: Record<string, string[]> = {}
    const unused = async (): Promise<never> => {
      throw new Error('not used')
    }
    const gateway: OrgGateway = {
      mode: 'cli',
      listOrgs: unused,
      listChanges: unused,
      startValidation: unused,
      startDeploy: unused,
      quickDeploy: unused,
      report: unused,
      cancel: unused,
      async retrieve(org, changeIds, outputDir): Promise<RetrieveResult> {
        ;(retrieved[org] ??= []).push(...changeIds)
        const result: RetrieveResult = { files: [], problems: [] }
        for (const changeId of changeIds) {
          const [type, fullName] = changeId.split(':')
          const name = fileName(changeId)
          const target = path.join(outputDir, ...name.split('/'))
          await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, liveBody(org, changeId), 'utf8')
          result.files.push({ changeId, type, fullName, fileName: name })
        }
        return result
      },
    }
    return { gateway, retrieved }
  }

  it('gives every Change one origin per side that matches the source used', async () => {
    let run = 0
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray([...ID_POOL], { minLength: 1 }),
        fc.boolean(),
        envStateArb,
        envStateArb,
        fc.boolean(),
        async (ids, live, sourceEnv, targetEnv, useProvider) => {
          const { tracker } = fakeTracker({ 'env-src': sourceEnv, 'env-tgt': targetEnv })
          const { gateway, retrieved } = recordingGateway()
          const source: CompareSourceProvider | undefined = useProvider
            ? async (requested) => ({
                files: new Map(requested.map((id) => [id, new Map([[fileName(id), `project ${id}`]])])),
                problems: new Map(),
              })
            : undefined

          run += 1
          const results = await compareChanges(
            { sourceOrg: 'src', targetOrg: 'tgt', changeIds: ids },
            {
              gateway,
              stagingRoot: stagingRoot(dataDir),
              uuid: () => `00000000-0000-4000-8000-${String(run).padStart(12, '0')}`,
              source,
              historySides: { source: { envId: 'env-src' }, target: { envId: 'env-tgt' }, live, tracker },
            },
          )

          const sourceModel = expectedSide({ ids, live, hasTracker: true, envId: 'env-src', env: sourceEnv })
          const targetModel = expectedSide({ ids, live, hasTracker: true, envId: 'env-tgt', env: targetEnv })

          expect(results.map((result) => result.changeId)).toEqual(ids)
          for (const result of results) {
            const id = result.changeId
            expect(result.origins.source).toEqual(useProvider ? { kind: 'project' } : sourceModel.origin(id))
            expect(result.origins.target).toEqual(targetModel.origin(id))
          }

          // Each org is asked for exactly the ids that side did not read from history (or the provider).
          const expectedSourceRetrieve = useProvider ? [] : ids.filter((id) => !sourceModel.fromHistory.has(id))
          const expectedTargetRetrieve = ids.filter((id) => !targetModel.fromHistory.has(id))
          expect([...(retrieved.src ?? [])].sort()).toEqual([...expectedSourceRetrieve].sort())
          expect([...(retrieved.tgt ?? [])].sort()).toEqual([...expectedTargetRetrieve].sort())
        },
      ),
      RUNS,
    )
  })
})
