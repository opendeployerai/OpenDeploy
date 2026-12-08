/**
 * Property 24: Retry merges exactly the not-yet-contained feature branches.
 *
 * `mergeFeatureBranches` takes an injectable ancestry predicate but merges with
 * real Git, so this runs against one temporary repository holding a fixed DAG of
 * Feature_Branches (some stacked on others). Each run creates a fresh
 * Promotion_Branch, pre-merges a random subset (the state a retry finds after the
 * user resolved a conflict), then checks the loop against a reference model.
 *
 * **Validates: Requirements 21.5, 21.6**
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { featureBranchName } from '@/lib/git/refs'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { gitAncestry } from './missing'
import { mergeFeatureBranches } from './promotion-runner'
import type { RunRecorder } from './runs'
import type { MergeResult, PipelineRun, Promotion } from './types'
import type { Worktree } from './worktree'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

/** Story i's Feature_Branch is created on top of story PARENT[i]'s branch (or `main` when null). */
const PARENT: Array<number | null> = [null, 0, null, 1, 2]
const ID = (i: number) => `US-000${i + 1}`

/** Indexes whose branch is reachable from story i's Feature_Branch, itself included. */
function closure(i: number): Set<number> {
  const out = new Set<number>()
  for (let at: number | null = i; at !== null; at = PARENT[at]) out.add(at)
  return out
}

let base: string
let repo: string
let counter = 0

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout.trim()
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-retry-ancestry-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  setGitRootsResolver(async () => [base])

  repo = path.join(base, 'repo')
  await mkdir(repo)
  await g(repo, ['init', '-b', 'main'])
  await g(repo, ['config', '--local', 'user.name', 'Test User'])
  await g(repo, ['config', '--local', 'user.email', 'test@example.com'])
  await writeFile(path.join(repo, 'README.md'), 'base\n')
  await g(repo, ['add', '--all'])
  await g(repo, ['commit', '--message=initial'])

  for (let i = 0; i < PARENT.length; i++) {
    const from = PARENT[i] === null ? 'main' : featureBranchName(ID(PARENT[i]!))
    const tmp = path.join(base, `feature-${i}`)
    await g(repo, ['worktree', 'add', '-b', featureBranchName(ID(i)), '--', tmp, from])
    await writeFile(path.join(tmp, `story-${i}.txt`), `story ${i}\n`)
    await g(tmp, ['add', '--all'])
    await g(tmp, ['commit', `--message=${ID(i)}`])
    await g(repo, ['worktree', 'remove', '--', tmp])
  }
}, 120_000)

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

type Outcome = { results: MergeResult[]; kind: string; mergeCommits: string[] }

/** Runs the merge loop on a fresh Promotion_Branch that already contains `premerged`. */
async function runLoop(storyOrder: number[], premerged: number[]): Promise<Outcome> {
  const n = ++counter
  const branch = `promotion/P${n}`
  const dir = path.join(base, `wt-${n}`)
  await g(repo, ['worktree', 'add', '-b', branch, '--', dir, 'main'])
  try {
    for (const i of premerged) {
      await g(dir, ['merge', '--no-ff', '-m', `resolved ${ID(i)}`, `refs/heads/${featureBranchName(ID(i))}`])
    }
    const before = await g(dir, ['rev-parse', 'HEAD'])
    const results: MergeResult[] = []
    const runs = {
      recordMerge: async (_runId: string, result: MergeResult) => {
        results.push(result)
      },
    } as unknown as RunRecorder
    const promotion = { id: `P${n}`, branch, storyIds: storyOrder.map(ID) } as unknown as Promotion
    const worktree: Worktree = { projectId: 'proj', promotionId: promotion.id, dir, branch }
    const outcome = await mergeFeatureBranches({
      promotion,
      run: { id: 'run' } as unknown as PipelineRun,
      worktree,
      runs,
      ancestry: gitAncestry(dir),
    })
    const log = await g(dir, ['log', '--merges', '--format=%s', `${before}..HEAD`])
    return { results, kind: outcome.kind, mergeCommits: log ? log.split(/\r?\n/).reverse() : [] }
  } finally {
    await g(repo, ['worktree', 'remove', '--', dir])
  }
}

/** Reference model: contained iff already reachable; merging adds the branch's whole closure. */
function model(storyOrder: number[], premerged: number[]): { results: MergeResult[]; merged: number[] } {
  const have = new Set<number>()
  for (const i of premerged) for (const x of closure(i)) have.add(x)
  const results: MergeResult[] = []
  const merged: number[] = []
  for (const i of [...storyOrder].sort((a, b) => ID(a).localeCompare(ID(b)))) {
    if (have.has(i)) {
      results.push({ storyId: ID(i), result: 'already_contained' })
    } else {
      results.push({ storyId: ID(i), result: 'merged' })
      merged.push(i)
      for (const x of closure(i)) have.add(x)
    }
  }
  return { results, merged }
}

const indexes = [0, 1, 2, 3, 4]

describe('Property 24: retry merges exactly the not-yet-contained feature branches', { timeout: 600_000 }, () => {
  it('records already_contained for ancestors and merges only the rest, in story id order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(indexes, { minLength: 1 }),
        fc.shuffledSubarray(indexes),
        async (storyOrder, premerged) => {
          const expected = model(storyOrder, premerged)
          const actual = await runLoop(storyOrder, premerged)
          expect(actual.kind).toBe('merged')
          expect(actual.results).toEqual(expected.results)
          // Exactly the not-contained branches produced a merge commit, in id order, none for contained ones.
          expect(actual.mergeCommits).toEqual(expected.merged.map((i) => `${ID(i)} into P${counter}`))
        },
      ),
      { numRuns: 100 },
    )
  })

  it('merges nothing and records every branch as contained when all are already ancestors', async () => {
    const outcome = await runLoop([0, 1, 2], [3, 2])
    expect(outcome.kind).toBe('merged')
    expect(outcome.results.map((r) => r.result)).toEqual(['already_contained', 'already_contained', 'already_contained'])
    expect(outcome.mergeCommits).toEqual([])
  })

  it('merges only the branch that is not an ancestor in a mixed example', async () => {
    const outcome = await runLoop([2, 0, 1], [1])
    expect(outcome.results).toEqual([
      { storyId: ID(0), result: 'already_contained' },
      { storyId: ID(1), result: 'already_contained' },
      { storyId: ID(2), result: 'merged' },
    ])
    expect(outcome.mergeCommits).toHaveLength(1)
  })
})
