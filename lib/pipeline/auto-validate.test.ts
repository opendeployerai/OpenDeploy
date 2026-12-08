/**
 * Tests for lib/pipeline/auto-validate.ts (R18): real `git` in a temporary
 * repository, MemoryStorage, and a recording deployment fake that has no
 * `start`. HOME, GIT_CONFIG_GLOBAL, and GIT_CONFIG_NOSYSTEM isolate Git from
 * the machine's config; the repository has a local identity.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runGit, setGitRootsResolver } from '@/lib/git/runner'
import { createInProcessProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import type { Environment, Pipeline } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import {
  createAutoValidateLoop,
  createAutoValidatePoller,
  type AutoValidateDeployments,
  type AutoValidatePoller,
} from './auto-validate'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const
const savedEnv: Record<string, string | undefined> = {}

let base: string
let counter = 0
let storage: MemoryStorage
let lock: ProjectLock
let calls: string[]
let poller: AutoValidatePoller
let warnings: string[]

async function g(cwd: string, args: string[]): Promise<string> {
  const res = await runGit({ args, cwd, class: 'local' }, { allowedRoots: [base] })
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`)
  return res.stdout
}

async function newProject(): Promise<LocalProject> {
  const dir = path.join(base, `project-${++counter}`)
  await mkdir(path.join(dir, 'force-app', 'main', 'default', 'classes'), { recursive: true })
  await writeFile(
    path.join(dir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }),
  )
  await writeFile(path.join(dir, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'public class A {}')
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
  await g(project.root, ['add', '--all'])
  await g(project.root, ['commit', '--message=Initial commit'])
  await g(project.root, ['branch', 'dev'])
  await storage.projects.setVersionControl(project.id, true)
  return project
}

async function env(name: string): Promise<Environment> {
  return storage.environments.create({
    username: `${name}@example.com`,
    alias: name,
    label: name.toUpperCase(),
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'cli',
  })
}

async function savePipeline(project: LocalProject, branches: string[]): Promise<Pipeline> {
  const stages = []
  for (const branch of branches) stages.push({ environmentId: (await env(`e-${branch}-${++counter}`)).id, envBranch: branch })
  return storage.pipelines.save({ projectId: project.id, mainBranch: branches[branches.length - 1], stages })
}

/** Records every call and stores a validation the way the real service would. It has no `start`. */
function fakeDeployments(): AutoValidateDeployments {
  const svc = {
    async create(input: { name: string; targetEnvId: string; source: { kind: 'project'; projectId: string } }) {
      calls.push('create')
      const target = (await storage.environments.get(input.targetEnvId))!
      const project = (await storage.projects.get(input.source.projectId))!
      const deployment = await storage.deployments.create({
        mode: 'cli',
        name: input.name,
        source: { kind: 'project', projectId: project.id, projectLabel: project.label },
        sourceEnvId: (await env(`display-${++counter}`)).id,
        targetEnvId: target.id,
        sourceUsername: project.label,
        targetUsername: target.username,
        sourceLabel: project.label,
        targetLabel: target.label,
        targetOrgType: target.orgType,
        selectionHash: 'h',
      })
      return { ok: true as const, deployment }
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
  }
  return svc as unknown as AutoValidateDeployments
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opendeploy-autoval-')))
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
  calls = []
  warnings = []
  poller = createAutoValidatePoller({
    storage: () => storage,
    lock: () => lock,
    deployments: fakeDeployments,
    fetchRemote: async () => undefined,
    warn: (m) => void warnings.push(m),
  })
})

describe('check', () => {
  it('offers nothing while auto-validate is off (R18.2)', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    expect(await poller.check(pipeline.id)).toEqual([])
    await poller.refresh()
    expect(poller.pending()).toEqual([])
  })

  it('offers the head of a stage whose own flag is on, and of every stage when the pipeline flag is on', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    const head = (await g(project.root, ['rev-parse', 'refs/heads/dev'])).trim()

    await storage.pipelines.setAutoValidate(pipeline.id, true, pipeline.stages[0].id)
    expect(await poller.check(pipeline.id)).toEqual([{ stageId: pipeline.stages[0].id, envBranch: 'dev', headCommit: head }])

    await storage.pipelines.setAutoValidate(pipeline.id, true)
    expect((await poller.check(pipeline.id)).map((o) => o.envBranch)).toEqual(['dev', 'main'])
  })

  it('skips a stage whose branch does not exist, and an unknown pipeline', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['qa', 'main'])
    await storage.pipelines.setAutoValidate(pipeline.id, true)
    expect((await poller.check(pipeline.id)).map((o) => o.envBranch)).toEqual(['main'])
    expect(await poller.check('missing')).toEqual([])
  })

  it('refresh records the offers and never throws, even when fetch fails', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    await storage.pipelines.setAutoValidate(pipeline.id, true, pipeline.stages[1].id)
    const failing = createAutoValidatePoller({
      storage: () => storage,
      lock: () => lock,
      deployments: fakeDeployments,
      fetchRemote: async () => {
        throw new Error('network down')
      },
      warn: (m) => void warnings.push(m),
    })
    await expect(failing.refresh()).resolves.toBeUndefined()
    expect(failing.pending().map((o) => o.envBranch)).toEqual(['main'])
    expect(warnings).toEqual([`Could not fetch ${project.label}.`])
  })
})

describe('validate', () => {
  it('runs one check-only validation of the checked-out head, then stops offering it; a new commit is offered again', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    await storage.pipelines.setAutoValidate(pipeline.id, true, pipeline.stages[1].id)
    const mainStage = pipeline.stages[1].id

    const first = await poller.validate(mainStage)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.alreadyValidated).toBe(false)
    expect(first.deployment.validation.status).toBe('running')
    expect(first.deployment.changes.map((c) => c.id)).toEqual(['ApexClass:A'])
    expect(calls).toEqual(['create', 'saveSelection', 'queue', 'validate'])
    expect(await poller.check(pipeline.id)).toEqual([])

    const again = await poller.validate(mainStage)
    expect(again.ok && again.alreadyValidated).toBe(true)
    expect(calls).toHaveLength(4)

    await writeFile(path.join(project.root, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'public class A { }')
    await g(project.root, ['commit', '--all', '--message=Change A'])
    expect((await poller.check(pipeline.id)).map((o) => o.envBranch)).toEqual(['main'])
  })

  it('never starts a deployment, a promotion, or a back-promotion (R18.1, R18.3)', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    await storage.pipelines.setAutoValidate(pipeline.id, true)
    await poller.validate(pipeline.stages[1].id)
    await poller.refresh()
    expect(await storage.promotions.list(project.id)).toEqual([])
    const deployments = await storage.deployments.list({ mode: 'cli' })
    expect(deployments).toHaveLength(1)
    expect(deployments[0].status).toBe('queued')
    expect(deployments[0].startedAt).toBeNull()
    expect(calls).not.toContain('start')
  })

  it('refuses a branch that is not checked out and creates nothing', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    const result = await poller.validate(pipeline.stages[0].id)
    expect(result).toMatchObject({ ok: false, reason: 'branch_not_checked_out' })
    expect(calls).toEqual([])
    expect(await storage.deployments.list({ mode: 'cli' })).toEqual([])
  })

  it('reports an unknown stage, a missing branch, and a busy project', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['qa', 'main'])
    expect(await poller.validate('nope')).toMatchObject({ ok: false, reason: 'stage_unknown' })
    expect(await poller.validate(pipeline.stages[0].id)).toMatchObject({ ok: false, reason: 'branch_missing' })

    const held = await lock.acquire(project.id, 'git.commit')
    expect(held.ok).toBe(true)
    expect(await poller.validate(pipeline.stages[1].id)).toMatchObject({ ok: false, reason: 'project_busy' })
    if (held.ok) await held.release()
    expect(calls).toEqual([])
  })

  it('reports a validation that could not start, naming the deployment', async () => {
    const project = await newProject()
    const pipeline = await savePipeline(project, ['dev', 'main'])
    const broken = createAutoValidatePoller({
      storage: () => storage,
      lock: () => lock,
      deployments: () =>
        ({
          create: async () => ({ ok: false, reason: 'environment_not_saved', message: 'Choose a saved target environment.' }),
        }) as unknown as AutoValidateDeployments,
    })
    expect(await broken.validate(pipeline.stages[1].id)).toMatchObject({
      ok: false,
      reason: 'validation_not_started',
      deploymentId: null,
    })
  })
})

describe('loop', () => {
  it('refreshes on each tick of an injected timer, shares overlapping passes, and never rejects', async () => {
    let refreshes = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fake = { refresh: async () => void (refreshes += 1, await gate), check: async () => [], validate: async () => ({}), pending: () => [] }
    let fire: () => void = () => undefined
    let cleared = 0
    const loop = createAutoValidateLoop({
      poller: () => fake as unknown as AutoValidatePoller,
      intervalMs: 10,
      setInterval: (cb) => ((fire = cb), 'timer'),
      clearInterval: () => void (cleared += 1),
    })
    expect(loop.running).toBe(false)
    loop.start()
    loop.start()
    expect(loop.running).toBe(true)
    fire()
    fire()
    expect(refreshes).toBe(1)
    release()
    await loop.tick()
    loop.stop()
    expect(loop.running).toBe(false)
    expect(cleared).toBe(1)

    const throwing = createAutoValidateLoop({
      poller: () => ({ refresh: async () => Promise.reject(new Error('boom')) }) as unknown as AutoValidatePoller,
    })
    await expect(throwing.tick()).resolves.toBeUndefined()
  })
})
