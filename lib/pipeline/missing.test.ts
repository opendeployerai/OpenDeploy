/**
 * Unit tests for lib/pipeline/missing.ts with an in-memory ancestry predicate,
 * plus one integration test of `gitAncestry` against real `git` in a temporary
 * repository. Git's global and system config are isolated (temp HOME,
 * GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM).
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { featureBranchFor, gitAncestry, missingStories, statusMissing, type AncestryPredicate } from './missing'
import { defaultStatus } from './status'
import type { Pipeline, StoryStageStatus, UserStory } from './types'

const pipeline: Pipeline = {
  id: 'pl-1',
  projectId: 'p1',
  mainBranch: 'main',
  autoValidate: false,
  // Deliberately out of position order: the module must sort by position.
  stages: [
    { id: 'prod', pipelineId: 'pl-1', position: 2, environmentId: 'e3', envBranch: 'main', autoValidate: false, stageType: 'production', destinationStageId: null },
    { id: 'dev', pipelineId: 'pl-1', position: 0, environmentId: 'e1', envBranch: 'dev', autoValidate: false, stageType: 'build', destinationStageId: 'uat' },
    { id: 'uat', pipelineId: 'pl-1', position: 1, environmentId: 'e2', envBranch: 'uat', autoValidate: false, stageType: 'test', destinationStageId: 'prod' },
  ],
}

const story = (id: string, startStageId = 'dev'): UserStory => ({
  id,
  projectId: 'p1',
  title: id,
  startStageId,
  changeList: [],
  createdAt: 'now',
})

const status = (storyId: string, stageId: string, value: StoryStageStatus['value']): StoryStageStatus => ({
  ...defaultStatus(storyId, stageId),
  value,
  promotionId: 'P0001',
})

/** Ancestry from a set of `feature@env` pairs; records every call. */
function oracle(pairs: string[]) {
  const calls: string[] = []
  const known = new Set(pairs)
  const isAncestor: AncestryPredicate = async (feature, env) => {
    calls.push(`${feature}@${env}`)
    return known.has(`${feature}@${env}`)
  }
  return { calls, isAncestor }
}

const ids = (stories: UserStory[]) => stories.map((s) => s.id)

describe('statusMissing', () => {
  it('returns stories present higher and absent in the target, in id order', () => {
    const stories = [story('US-0003'), story('US-0001'), story('US-0002')]
    const statuses = [
      status('US-0001', 'prod', 'deployed'), // missing in uat
      status('US-0002', 'uat', 'deployed'), // present in uat
      status('US-0002', 'prod', 'deployed'),
      status('US-0003', 'prod', 'in_promotion'), // not present higher
    ]
    expect(ids(statusMissing(pipeline, 'uat', statuses, stories))).toEqual(['US-0001'])
    expect(ids(statusMissing(pipeline, 'dev', statuses, stories))).toEqual([])
  })

  it('counts a higher start stage as presence and never reports the top stage', () => {
    const stories = [story('US-0001', 'uat')]
    expect(ids(statusMissing(pipeline, 'dev', [], stories))).toEqual(['US-0001'])
    expect(statusMissing(pipeline, 'prod', [], stories)).toEqual([])
  })

  it('throws for a stage outside the pipeline', () => {
    expect(() => statusMissing(pipeline, 'nope', [], [])).toThrow(/not part of pipeline/)
  })
})

describe('missingStories', () => {
  it('keeps a status-missing story only when its feature branch is in a higher present stage', async () => {
    const stories = [story('US-0001'), story('US-0002')]
    const statuses = [status('US-0001', 'prod', 'deployed'), status('US-0002', 'prod', 'deployed')]
    const { isAncestor, calls } = oracle(['feature/US-0001@main'])
    expect(ids(await missingStories(pipeline, 'uat', statuses, stories, isAncestor))).toEqual(['US-0001'])
    // Only higher stages where the story is present are asked; the target is not.
    expect(calls).toEqual(['feature/US-0001@main', 'feature/US-0002@main'])
  })

  it('accepts confirmation from any higher present stage and stops at the first', async () => {
    const stories = [story('US-0001')]
    const statuses = [status('US-0001', 'uat', 'deployed'), status('US-0001', 'prod', 'deployed')]
    const { isAncestor, calls } = oracle(['feature/US-0001@uat'])
    const stage = { ...pipeline, stages: [...pipeline.stages, { ...pipeline.stages[1], id: 'qa', position: 0.5 }] }
    expect(ids(await missingStories(stage, 'qa', statuses, stories, isAncestor))).toEqual(['US-0001'])
    expect(calls).toEqual(['feature/US-0001@uat'])
  })

  it('does not ask Git about stories that are not status-missing', async () => {
    const { isAncestor, calls } = oracle([])
    expect(await missingStories(pipeline, 'uat', [], [story('US-0001')], isAncestor)).toEqual([])
    expect(calls).toEqual([])
  })

  it('rejects when the predicate rejects', async () => {
    const failing: AncestryPredicate = async () => {
      throw new Error('boom')
    }
    const statuses = [status('US-0001', 'prod', 'deployed')]
    await expect(missingStories(pipeline, 'uat', statuses, [story('US-0001')], failing)).rejects.toThrow('boom')
  })
})

describe('featureBranchFor', () => {
  it('names the story branch', () => {
    expect(featureBranchFor('US-0042')).toBe('feature/US-0042')
  })
})

describe('gitAncestry (real git)', () => {
  const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
  const savedEnv: Record<string, string | undefined> = {}
  let base: string
  let repo: string

  async function g(args: string[]): Promise<void> {
    const res = await runGit({ args, cwd: repo, class: 'local' }, { allowedRoots: [base] })
    if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  }

  async function commitFile(name: string): Promise<void> {
    await writeFile(path.join(repo, name), `${name}\n`)
    await g(['add', '--all'])
    await g(['commit', `--message=${name}`])
  }

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-missing-')))
    const home = path.join(base, 'home')
    await mkdir(home)
    const globalConfig = path.join(home, '.gitconfig')
    await writeFile(globalConfig, '[core]\n\tautocrlf = false\n')
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    setGitRootsResolver(() => Promise.resolve([base]))

    repo = path.join(base, 'repo')
    await mkdir(repo)
    await g(['init', '-b', 'main'])
    await g(['config', '--local', 'user.name', 'Test User'])
    await g(['config', '--local', 'user.email', 'test@example.com'])
    await commitFile('base.txt')
    await g(['branch', 'uat', 'main'])
    // US-0001: committed and merged into main.
    await g(['switch', '-c', 'feature/US-0001', 'main'])
    await commitFile('one.txt')
    await g(['switch', 'main'])
    await g(['merge', '--no-ff', '-m', 'US-0001 into main', 'feature/US-0001'])
    // US-0002: committed but never merged (status drifted from Git).
    await g(['switch', '-c', 'feature/US-0002', 'main'])
    await commitFile('two.txt')
    await g(['switch', 'main'])
  }, 60_000)

  afterAll(async () => {
    setGitRootsResolver(null)
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    await rm(base, { recursive: true, force: true })
  })

  it('maps exit 0 to true, exit 1 to false, and other failures to a rejection', async () => {
    const isAncestor = gitAncestry(repo)
    expect(await isAncestor('feature/US-0001', 'main')).toBe(true)
    expect(await isAncestor('feature/US-0001', 'uat')).toBe(false)
    expect(await isAncestor('feature/US-0002', 'main')).toBe(false)
    await expect(isAncestor('feature/US-9999', 'main')).rejects.toThrow(/feature\/US-9999/)
  })

  it('drives missingStories: only the story Git confirms in main is missing in uat', async () => {
    const stories = [story('US-0001'), story('US-0002')]
    const statuses = [status('US-0001', 'prod', 'deployed'), status('US-0002', 'prod', 'deployed')]
    expect(ids(await missingStories(pipeline, 'uat', statuses, stories, gitAncestry(repo)))).toEqual(['US-0001'])
  })
})
