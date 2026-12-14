/**
 * Integration tests for lib/pipeline/pipelines.ts: real `git` in temporary
 * repositories, MemoryStorage, and the SampleOrgGateway's org list for
 * Environment availability. HOME, GIT_CONFIG_GLOBAL, and GIT_CONFIG_NOSYSTEM
 * isolate the tests from the machine's Git config; each repository has a
 * local identity.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '@/lib/environments/registry'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import type { Environment } from '@/lib/storage'
import { checkStageRules, createPipelineService, type PipelineService } from './pipelines'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock
let service: PipelineService

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function branches(root: string): Promise<string[]> {
  const out = await g(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  return out.split(/\r?\n/).filter(Boolean).sort()
}

/** A registered, version-controlled project; `commit: false` leaves `main` unborn. */
async function newProject(opts: { commit?: boolean } = {}): Promise<LocalProject> {
  const dir = path.join(base, `project-${++counter}`)
  await mkdir(path.join(dir, 'force-app', 'main', 'default'), { recursive: true })
  await writeFile(
    path.join(dir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }),
  )
  const registered = await createProjectRegistry({
    storage: () => storage,
    mode: () => 'cli',
    dataDir: () => path.join(base, 'data'),
  }).register({ root: dir, label: `Project ${counter}` })
  if (!registered.ok) throw new Error(registered.message)
  const project = registered.project
  await g(project.root, ['init', '-b', 'main'])
  await g(project.root, ['config', '--local', 'user.name', 'Test User'])
  await g(project.root, ['config', '--local', 'user.email', 'test@example.com'])
  if (opts.commit !== false) {
    await g(project.root, ['add', '--all'])
    await g(project.root, ['commit', '--message=Initial commit'])
  }
  await storage.projects.setVersionControl(project.id, true)
  return project
}

async function env(name: string, username = `sample-${name}@opendeploy.sample`): Promise<Environment> {
  return storage.environments.create({
    username,
    alias: `sample-${name}`,
    label: name.toUpperCase(),
    orgType: name === 'prod' ? 'production' : 'sandbox',
    instanceUrl: null,
    mode: 'cli',
  })
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-pipelines-')))
  const home = path.join(base, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  setGitRootsResolver(async () => [base])
})

afterAll(async () => {
  setGitRootsResolver(null)
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

beforeEach(() => {
  storage = new MemoryStorage()
  lock = createInProcessProjectLock()
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => new SampleOrgGateway(),
    mode: () => 'cli',
  })
  service = createPipelineService({
    storage: () => storage,
    lock: () => lock,
    listOrgs: async () => (await registry.listOrgs()).orgs,
  })
})

describe('checkStageRules', () => {
  const s = (environmentId: string, envBranch: string) => ({ environmentId, envBranch })

  it('applies the rules in order', () => {
    expect(checkStageRules([s('a', 'main')], 'main')?.reason).toBe('too_few_stages')
    // A duplicate environment is reported before a duplicate branch and a reserved prefix.
    expect(checkStageRules([s('a', 'feature/x'), s('a', 'feature/x')], 'main')?.reason).toBe('duplicate_environment')
    expect(checkStageRules([s('a', 'feature/x'), s('b', 'feature/x')], 'main')?.reason).toBe('duplicate_branch')
    expect(checkStageRules([s('a', 'feature/x'), s('b', 'uat')], 'uat')?.reason).toBe('reserved_prefix')
    expect(checkStageRules([s('a', 'bad name'), s('b', 'main')], 'main')?.reason).toBe('invalid_branch')
    expect(checkStageRules([s('a', 'main'), s('b', 'uat')], 'main')?.reason).toBe('last_stage_not_main')
    expect(checkStageRules([s('a', 'uat'), s('b', 'main')], 'main')).toBeNull()
  })

  it('treats reserved prefixes ignoring ASCII case, like storage', () => {
    expect(checkStageRules([s('a', 'Feature/x'), s('b', 'main')], 'main')?.reason).toBe('reserved_prefix')
    expect(checkStageRules([s('a', 'PROMOTION/x'), s('b', 'main')], 'main')?.reason).toBe('reserved_prefix')
  })
})

describe('pipeline setup', () => {
  it('saves a valid pipeline, reports missing branches, and creates none (R13.1, R13.5)', async () => {
    const project = await newProject()
    const [qa, uat, prod] = [await env('qa'), await env('uat'), await env('prod')]

    const saved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: uat.id, envBranch: 'uat' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.missingBranches).toEqual(['qa', 'uat'])
    expect(saved.pipeline.stages.map((st) => st.envBranch)).toEqual(['qa', 'uat', 'main'])
    expect(saved.pipeline.autoValidate).toBe(false)
    expect(saved.pipeline.stages.every((st) => st.autoValidate === false)).toBe(true)
    expect(await branches(project.root)).toEqual(['main'])
    expect((await storage.projectGit.get(project.id))?.mainBranch).toBe('main')
  })

  it('rejects invalid lists and stores nothing', async () => {
    const project = await newProject()
    const [qa, prod] = [await env('qa'), await env('prod')]
    const attempt = (stages: { environmentId: string; envBranch: string }[], mainBranch = 'main') =>
      service.save({ projectId: project.id, mainBranch, stages })

    expect(await attempt([{ environmentId: prod.id, envBranch: 'main' }])).toMatchObject({ reason: 'too_few_stages' })
    expect(
      await attempt([
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: qa.id, envBranch: 'main' },
      ]),
    ).toMatchObject({ reason: 'duplicate_environment' })
    expect(
      await attempt([
        { environmentId: qa.id, envBranch: 'main' },
        { environmentId: prod.id, envBranch: 'main' },
      ]),
    ).toMatchObject({ reason: 'duplicate_branch' })
    expect(
      await attempt([
        { environmentId: qa.id, envBranch: 'promotion/qa' },
        { environmentId: prod.id, envBranch: 'main' },
      ]),
    ).toMatchObject({ reason: 'reserved_prefix' })
    expect(
      await attempt([
        { environmentId: qa.id, envBranch: 'main' },
        { environmentId: prod.id, envBranch: 'prod' },
      ]),
    ).toMatchObject({ reason: 'last_stage_not_main' })
    expect(
      await attempt([
        { environmentId: 'no-such-env', envBranch: 'qa' },
        { environmentId: prod.id, envBranch: 'main' },
      ]),
    ).toMatchObject({ reason: 'environment_unknown' })
    expect(await storage.pipelines.get(project.id)).toBeNull()
  })

  it('rejects a save when the main branch has no commit (R13.7)', async () => {
    const project = await newProject({ commit: false })
    const [qa, prod] = [await env('qa'), await env('prod')]
    const result = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })
    expect(result).toMatchObject({ ok: false, reason: 'main_missing_commit' })
    expect(await storage.pipelines.get(project.id)).toBeNull()
  })

  it('requires version control and a free project lock', async () => {
    const project = await newProject()
    const [qa, prod] = [await env('qa'), await env('prod')]
    const input = {
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    }
    const held = await lock.acquire(project.id, 'git.commit')
    expect(await service.save(input)).toMatchObject({ ok: false, reason: 'project_busy' })
    if (held.ok) await held.release()

    await storage.projects.setVersionControl(project.id, false)
    expect(await service.save(input)).toMatchObject({ ok: false, reason: 'vc_off' })
  })

  it('creates confirmed branches from the main tip only (R13.6)', async () => {
    const project = await newProject()
    const [qa, uat, prod] = [await env('qa'), await env('uat'), await env('prod')]
    await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: uat.id, envBranch: 'uat' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })

    // Only the confirmed branch is created; a name outside the pipeline is refused.
    const first = await service.createMissingBranches(project.id, ['qa', 'other'])
    expect(first).toMatchObject({ ok: true, created: ['qa'] })
    if (first.ok) expect(first.errors).toHaveLength(1)
    expect(await branches(project.root)).toEqual(['main', 'qa'])

    const mainTip = (await g(project.root, ['rev-parse', 'refs/heads/main'])).trim()
    expect((await g(project.root, ['rev-parse', 'refs/heads/qa'])).trim()).toBe(mainTip)

    const second = await service.createMissingBranches(project.id, ['qa', 'uat'])
    expect(second).toMatchObject({ ok: true, created: ['uat'], errors: [] })
    expect(await branches(project.root)).toEqual(['main', 'qa', 'uat'])
  })

  it('reorders stages and treats the new last stage as production (R13.9)', async () => {
    const project = await newProject()
    const [qa, uat, prod] = [await env('qa'), await env('uat'), await env('prod')]
    const saved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: uat.id, envBranch: 'uat' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    const [sQa, sUat, sProd] = saved.pipeline.stages

    const sameMain = await service.reorder(project.id, [sUat.id, sQa.id, sProd.id])
    expect(sameMain.ok && sameMain.pipeline.stages.map((st) => st.envBranch)).toEqual(['uat', 'qa', 'main'])
    expect(sameMain.ok && sameMain.pipeline.mainBranch).toBe('main')

    const moved = await service.reorder(project.id, [sProd.id, sQa.id, sUat.id])
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    expect(moved.pipeline.stages.map((st) => st.id)).toEqual([sProd.id, sQa.id, sUat.id])
    expect(moved.pipeline.mainBranch).toBe('uat')
    expect((await storage.pipelines.get(project.id))?.mainBranch).toBe('uat')
    expect((await storage.projectGit.get(project.id))?.mainBranch).toBe('uat')

    expect(await service.reorder(project.id, [sQa.id, sUat.id])).toMatchObject({ ok: false, reason: 'reorder_invalid' })
  })

  it('saves a branching pipeline and rejects invalid graphs with every issue (R2.1, R2.3, R2.4, R2.5)', async () => {
    const project = await newProject()
    const [int, hotfix, prod] = [await env('int'), await env('hotfix'), await env('prod')]

    const saved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: int.id, envBranch: 'int', destinationEnvironmentId: prod.id, stageType: 'test' },
        { environmentId: hotfix.id, envBranch: 'hotfix', destinationEnvironmentId: prod.id, stageType: 'test' },
        { environmentId: prod.id, envBranch: 'main', destinationEnvironmentId: null },
      ],
    })
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    const sProd = saved.pipeline.stages[2]
    expect(saved.pipeline.stages.map((s) => [s.stageType, s.destinationStageId])).toEqual([
      ['test', sProd.id],
      ['test', sProd.id],
      ['production', null],
    ])

    // Two stages without a destination: the count is reported (R2.3).
    const twoEnds = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: int.id, envBranch: 'int', destinationEnvironmentId: null, stageType: 'production' },
        { environmentId: prod.id, envBranch: 'main', destinationEnvironmentId: null },
      ],
    })
    expect(twoEnds).toMatchObject({ ok: false, reason: 'pipeline_invalid', issues: [{ kind: 'production_count', count: 2 }] })
    expect((twoEnds as { message?: string }).message).toContain('2 stages have no destination')

    // A loop is named, and a Production type off the production stage is reported too (R2.4, R2.5).
    const loop = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: int.id, envBranch: 'int', destinationEnvironmentId: hotfix.id, stageType: 'production' },
        { environmentId: hotfix.id, envBranch: 'hotfix', destinationEnvironmentId: int.id },
        { environmentId: prod.id, envBranch: 'main', destinationEnvironmentId: null },
      ],
    })
    expect(loop).toMatchObject({
      ok: false,
      reason: 'pipeline_invalid',
      issues: [
        { kind: 'loop', stageIds: [int.id, hotfix.id] },
        { kind: 'production_type', stageId: int.id },
      ],
    })
    expect((loop as { message?: string }).message).toContain('int → hotfix → int')

    // The production stage's branch must be the main branch even when it is not last.
    expect(
      await service.save({
        projectId: project.id,
        mainBranch: 'main',
        stages: [
          { environmentId: prod.id, envBranch: 'main', destinationEnvironmentId: null },
          { environmentId: int.id, envBranch: 'int', destinationEnvironmentId: prod.id },
        ],
      }),
    ).toMatchObject({ ok: true })
    expect(
      await service.save({
        projectId: project.id,
        mainBranch: 'main',
        stages: [
          { environmentId: prod.id, envBranch: 'prod', destinationEnvironmentId: null },
          { environmentId: int.id, envBranch: 'main', destinationEnvironmentId: prod.id },
        ],
      }),
    ).toMatchObject({ ok: false, reason: 'last_stage_not_main', stageIndex: 0 })
  })

  it('refuses destination changes while a promotion from that stage is active, naming it (R2.10)', async () => {
    const project = await newProject()
    const [int, uat, hotfix, prod] = [await env('int'), await env('uat'), await env('hotfix'), await env('prod')]
    const linear = [
      { environmentId: int.id, envBranch: 'int' },
      { environmentId: uat.id, envBranch: 'uat' },
      { environmentId: prod.id, envBranch: 'main' },
    ]
    const saved = await service.save({ projectId: project.id, mainBranch: 'main', stages: linear })
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    const [sInt, sUat, sProd] = saved.pipeline.stages
    const promotion = await storage.promotions.create({
      projectId: project.id,
      sourceStageId: sInt.id,
      destStageId: sUat.id,
      storyIds: [],
      isBackPromotion: false,
      destEnvBranch: 'uat',
    })

    const moved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [{ ...linear[0], destinationEnvironmentId: prod.id }, linear[1], linear[2]],
    })
    expect(moved).toMatchObject({ ok: false, reason: 'promotion_in_progress', promotionId: promotion.id, stageId: sInt.id })
    expect((moved as { message?: string }).message).toContain(promotion.id)
    // Removing the source stage changes its destination too.
    expect(
      await service.save({ projectId: project.id, mainBranch: 'main', stages: [linear[1], linear[2]] }),
    ).toMatchObject({ ok: false, reason: 'promotion_in_progress', promotionId: promotion.id })
    // A reorder that would give the source stage another destination is refused as well.
    expect(await service.reorder(project.id, [sUat.id, sInt.id, sProd.id])).toMatchObject({
      ok: false,
      reason: 'promotion_in_progress',
      promotionId: promotion.id,
    })
    expect((await storage.pipelines.get(project.id))?.stages.map((s) => s.destinationStageId)).toEqual([
      sUat.id,
      sProd.id,
      null,
    ])

    // Changes elsewhere, such as adding a hotfix lane, are allowed.
    const added = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        linear[0],
        { ...linear[1], destinationEnvironmentId: prod.id },
        { environmentId: hotfix.id, envBranch: 'hotfix', destinationEnvironmentId: prod.id },
        linear[2],
      ],
    })
    expect(added).toMatchObject({ ok: true })

    // Once the promotion is no longer active, the change goes through.
    await storage.promotions.setState(project.id, promotion.id, 'canceled')
    expect(
      await service.save({
        projectId: project.id,
        mainBranch: 'main',
        stages: [{ ...linear[0], destinationEnvironmentId: prod.id }, linear[1], linear[2]],
      }),
    ).toMatchObject({ ok: true })
  })

  it('marks stages not runnable for a missing branch or a removed or unavailable environment (R13.8, R13.11)', async () => {
    const project = await newProject()
    const qa = await env('qa')
    const uat = await env('uat', 'gone@example.com') // not among the authorized orgs
    const dev = await env('dev')
    const prod = await env('prod')
    const saved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: dev.id, envBranch: 'dev' },
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: uat.id, envBranch: 'uat' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    const [sDev, sQa, sUat, sProd] = saved.pipeline.stages

    expect(await service.runnability(project.id, sQa)).toMatchObject({ runnable: false, reason: 'branch_missing' })
    await service.createMissingBranches(project.id, ['dev', 'qa', 'uat'])
    expect(await service.runnability(project.id, sQa)).toEqual({ runnable: true })
    expect(await service.runnability(project.id, sProd)).toEqual({ runnable: true })
    expect(await service.runnability(project.id, sUat)).toMatchObject({ runnable: false, reason: 'env_unavailable' })

    await storage.environments.remove(dev.id)
    expect(await service.runnability(project.id, sDev)).toMatchObject({ runnable: false, reason: 'env_removed' })

    const views = await service.describe(project.id)
    expect(views?.map((v) => [v.envBranch, v.environmentLabel, v.runnability.runnable])).toEqual([
      ['dev', 'DEV', false],
      ['qa', 'QA', true],
      ['uat', 'UAT', false],
      ['main', 'PROD', true],
    ])
  })

  it('keeps auto-validate off by default and toggles it (R18.2)', async () => {
    const project = await newProject()
    const [qa, prod] = [await env('qa'), await env('prod')]
    const saved = await service.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: qa.id, envBranch: 'qa' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    expect(saved.pipeline.autoValidate).toBe(false)

    expect(await service.setAutoValidate(saved.pipeline.id, true)).toEqual({ ok: true })
    expect(await service.setAutoValidate(saved.pipeline.id, true, saved.pipeline.stages[0].id)).toEqual({ ok: true })
    const after = await service.get(project.id)
    expect(after?.autoValidate).toBe(true)
    expect(after?.stages.map((st) => st.autoValidate)).toEqual([true, false])

    expect(await service.setAutoValidate('missing', true)).toMatchObject({ ok: false, reason: 'not_found' })
  })
})
