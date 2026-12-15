/**
 * Sample-mode Git (design "Sample-mode Git", R16.1, R16.2, R16.3, R16.5).
 *
 * In `sample` mode, `seedSampleGit` creates under the Data_Directory a real sample
 * Local_Project Git_Repository (`<dataDir>/sample-git/project`) with a local bare
 * Remote (`<dataDir>/sample-git/remote.git`, reached through a `file://` URL that
 * `validateRemoteUrl` allows only in sample mode). The repository gets the
 * Environment_Branches `dev1`, `int`, `uat`, `hotfix`, and `main`, a sample
 * branching Pipeline that maps them to the five sample Environments (dev, qa,
 * uat, hotfix, prod; see `SAMPLE_STAGES`), and sample
 * User_Stories whose Feature_Branch commits hold the files the SampleOrgGateway
 * writes for the sample changes. Everything goes through the same services the
 * routes use (Version_Control, Pipeline, and Story services), so Project_Lock
 * and id allocation behave as in normal use.
 *
 * Seeding is idempotent: each step checks what already exists and only does the
 * missing part, so a second run changes nothing and reports `unchanged`. It
 * never runs outside `sample` mode (the `cli` mode returns `skipped` before
 * touching anything). When Git is not installed it returns `git_required` and
 * seeds nothing, so the other sample flows keep working (R16.5). Failures are
 * returned as `failed`; this function does not throw for expected problems.
 */

import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getConfig } from '@/lib/config'
import { createOrgRegistry, type OrgRegistry } from '@/lib/environments/registry'
import { getGitLocation } from '@/lib/git/locate'
import { validateRemoteUrl } from '@/lib/git/refs'
import { listRemotes, switchBranch } from '@/lib/git/repo'
import { runGit, type GitCommandClass, type GitRunResult } from '@/lib/git/runner'
import { createVersionControlService, DEFAULT_REMOTE_NAME } from '@/lib/git/vc-mode'
import { getProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { createProjectRegistry } from '@/lib/projects/registry'
import type { LocalProject } from '@/lib/projects/types'
import type { AuthorizedOrg } from '@/lib/salesforce/gateway'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { getStorage, type Environment, type OrgSourceMode, type Storage } from '@/lib/storage'
import { createPipelineService } from './pipelines'
import { createStoryService } from './stories'

/* ------------------------------------------------------------------ constants */

export const SAMPLE_PROJECT_LABEL = 'Sample version control project'
export const SAMPLE_GIT_FOLDER = 'sample-git'
export const SAMPLE_IDENTITY = { name: 'OpenDeployer Sample', email: 'sample@opendeploy.local' } as const
export const GIT_REQUIRED_MESSAGE = 'Git is required for the version control sample.'

/**
 * The sample branching Pipeline (R15.1), in position order: Environment_Branch,
 * sample org alias, Environment label, Stage_Type, and the sample org of the
 * Destination_Stage (null for the Production_Stage). Dev and QA are Build
 * stages and UAT a Test stage on the main line Dev → QA → UAT → Production;
 * Hotfix is a Test stage that promotes straight into Production.
 */
export const SAMPLE_STAGES = [
  { branch: 'dev1', org: 'sample-dev', label: 'Dev', stageType: 'build', destination: 'sample-qa' },
  { branch: 'int', org: 'sample-qa', label: 'QA', stageType: 'build', destination: 'sample-uat' },
  { branch: 'uat', org: 'sample-uat', label: 'UAT', stageType: 'test', destination: 'sample-prod' },
  { branch: 'hotfix', org: 'sample-hotfix', label: 'Hotfix', stageType: 'test', destination: 'sample-prod' },
  { branch: 'main', org: 'sample-prod', label: 'Production', stageType: 'production', destination: null },
] as const

/** The Environment_Branches of the linear sample Pipeline seeded before branching pipelines. */
const LEGACY_SAMPLE_BRANCHES = ['dev1', 'int', 'uat', 'main'] as const

/** Sample User_Stories and the sample changes (`Type:FullName`) each commits, taken from the named sample org. */
export const SAMPLE_STORIES = [
  {
    title: 'Opportunity stage handling',
    org: 'sample-dev',
    changeIds: [
      'Flow:Opportunity_Stage_Update',
      'ApexClass:OpportunityStageHandler',
      'CustomField:Opportunity.Stage_Reason__c',
    ],
  },
  { title: 'Stage tracker component', org: 'sample-dev', changeIds: ['LightningComponentBundle:stageTracker'] },
  {
    title: 'Account validation',
    org: 'sample-qa',
    changeIds: ['ApexClass:AccountValidator', 'ValidationRule:Account.Industry_Required'],
  },
] as const

const SFDX_PROJECT_JSON = `${JSON.stringify(
  {
    packageDirectories: [{ path: 'force-app', default: true }],
    name: 'opendeploy-sample',
    namespace: '',
    sfdcLoginUrl: 'https://login.salesforce.com',
    sourceApiVersion: '62.0',
  },
  null,
  2,
)}\n`

const README = `# OpenDeployer sample project

A sample Salesforce DX project for trying version control, pipelines, and promotions
without a real org. Its remote is a local bare repository next to this folder.
`

const GITIGNORE = '.sfdx/\n.sf/\nnode_modules/\n'

/* ---------------------------------------------------------------------- types */

export type SampleSeedResult =
  /** Not `sample` mode; nothing was touched. */
  | { status: 'skipped'; reason: 'not_sample_mode' }
  /** Git is not installed (R16.5); nothing was seeded. */
  | { status: 'git_required'; message: string }
  /** Something was created or repaired. */
  | { status: 'seeded'; projectId: string }
  /** Everything already existed; nothing changed. */
  | { status: 'unchanged'; projectId: string }
  | { status: 'failed'; message: string }

export type SampleSeedDeps = {
  storage?: () => Storage
  /** Defaults to `config.orgSource`. Seeding only runs when this is `sample`. */
  mode?: () => OrgSourceMode
  /** Defaults to `config.dataDir`. */
  dataDir?: () => string
  lock?: () => ProjectLock
  /** Whether Git can be started. Defaults to `getGitLocation() !== null`. */
  gitInstalled?: () => boolean
}

/* -------------------------------------------------------------------- helpers */

class SeedError extends Error {}

/** A failed result's message; project_busy carries none. */
function messageOf(res: object): string {
  if ('message' in res && typeof res.message === 'string') return res.message
  return 'reason' in res ? String(res.reason) : 'The step failed.'
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function writeIfMissing(file: string, text: string): Promise<void> {
  if (!(await exists(file))) await writeFile(file, text, 'utf8')
}

/* ------------------------------------------------------- sample Environments */

/**
 * Saves the four sample orgs as Environments labelled Dev, QA, UAT, and
 * Production (falling back to "Sample <label>" when a label is taken), reusing
 * any already saved. The Web_App and the stdio MCP_Server may seed one database
 * at once, so a save that loses to the other process (label or username taken)
 * is resolved by reading the Environment that process saved.
 *
 * Agent_Access_Levels follow R6.5: while Agent_Access is on, every sample
 * Environment without a stored level gets `full-with-approval` (the registry does
 * this for a new save; the fill here also covers an Environment saved by the
 * other process or before Agent_Access was turned on). While Agent_Access is off
 * no level is stored; turning it on fills them.
 */
async function saveSampleEnvironments(
  storage: () => Storage,
  orgRegistry: OrgRegistry,
  orgs: readonly AuthorizedOrg[],
): Promise<{ environments: Map<string, Environment>; changed: boolean }> {
  const environments = new Map<string, Environment>()
  let changed = false
  const savedFor = async (username: string) =>
    (await orgRegistry.listEnvironments()).find((candidate) => candidate.username === username)

  for (const stage of SAMPLE_STAGES) {
    const org = orgs.find((candidate) => candidate.alias === stage.org)
    if (!org) throw new SeedError(`The sample org ${stage.org} is not available.`)
    let env: Environment | undefined = await savedFor(org.username)
    let lastError = `The sample org ${stage.org} could not be saved as an Environment.`
    for (const label of env ? [] : [stage.label, `Sample ${stage.label}`]) {
      const saved = await orgRegistry.save({ username: org.username, label })
      if (saved.ok) {
        env = saved.value
        changed = true
        break
      }
      lastError = saved.error.message
      // The other process may have saved this org between our read and our save.
      env = await savedFor(org.username)
      if (env || saved.error.code !== 'invalid_label') break
    }
    if (!env) throw new SeedError(lastError)
    environments.set(stage.org, env)
  }

  if ((await storage().agentSettings.get()).enabled) {
    const filled = await storage().accessLevels.fillMissing(
      'environment',
      [...environments.values()].map((env) => env.id),
    )
    if (filled.length > 0) changed = true
  }
  return { environments, changed }
}

/**
 * Seeds only the sample Environments (step 1 of `seedSampleGit`). Idempotent and
 * safe to run from two processes at once. Does nothing outside `sample` mode.
 */
export async function seedSampleEnvironments(
  deps: Pick<SampleSeedDeps, 'storage' | 'mode'> = {},
): Promise<{ status: 'skipped' } | { status: 'seeded' | 'unchanged'; environments: Environment[] }> {
  const mode = deps.mode ?? (() => getConfig().orgSource)
  if (mode() !== 'sample') return { status: 'skipped' }
  const storage = deps.storage ?? getStorage
  const gateway = new SampleOrgGateway()
  const orgRegistry = createOrgRegistry({ storage, gateway: async () => gateway, mode: () => 'sample' })
  const result = await saveSampleEnvironments(storage, orgRegistry, await gateway.listOrgs())
  return { status: result.changed ? 'seeded' : 'unchanged', environments: [...result.environments.values()] }
}

/* -------------------------------------------------------------------- seeding */

export async function seedSampleGit(deps: SampleSeedDeps = {}): Promise<SampleSeedResult> {
  const mode = deps.mode ?? (() => getConfig().orgSource)
  if (mode() !== 'sample') return { status: 'skipped', reason: 'not_sample_mode' }
  const gitInstalled = deps.gitInstalled ?? (() => getGitLocation() !== null)
  if (!gitInstalled()) return { status: 'git_required', message: GIT_REQUIRED_MESSAGE }

  try {
    return await seed(deps)
  } catch (error) {
    return { status: 'failed', message: describe(error) }
  }
}

async function seed(deps: SampleSeedDeps): Promise<SampleSeedResult> {
  const storage = deps.storage ?? getStorage
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const lock = deps.lock ?? getProjectLock
  const mode = (): OrgSourceMode => 'sample'
  const gateway = new SampleOrgGateway()
  let changed = false

  const registry = createProjectRegistry({ storage, mode, dataDir })
  const vc = createVersionControlService({ storage, mode, dataDir, registry: () => registry, lock })
  const orgRegistry = createOrgRegistry({ storage, gateway: async () => gateway, mode })
  const pipelines = createPipelineService({ storage, lock, listOrgs: () => gateway.listOrgs() })
  const stories = createStoryService({ storage, lock })

  async function withLock<T>(projectId: string, operation: string, fn: () => Promise<T>): Promise<T> {
    const held = await lock().withLock(projectId, operation, fn)
    if (!held.ok) throw new SeedError(`The sample project is busy (${held.heldBy.operation}).`)
    return held.value
  }

  function git(cwd: string, args: string[], cls: GitCommandClass, allowedRoots?: string[]): Promise<GitRunResult> {
    return runGit({ args, cwd, class: cls }, allowedRoots ? { allowedRoots } : undefined)
  }

  async function mustGit(cwd: string, args: string[], cls: GitCommandClass = 'local', allowedRoots?: string[]): Promise<string> {
    const res = await git(cwd, args, cls, allowedRoots)
    if (!res.ok) throw new SeedError(`git ${args[0]} failed: ${res.error.message}`)
    return res.stdout
  }

  /* 1. The sample Environments (dev, qa, uat, prod), reusing ones already saved. */
  const orgs = await gateway.listOrgs()
  const seededEnvs = await saveSampleEnvironments(storage, orgRegistry, orgs)
  const environments = seededEnvs.environments
  if (seededEnvs.changed) changed = true

  /* 2. The sample Local_Project under the Data_Directory. */
  const base = path.join(dataDir(), SAMPLE_GIT_FOLDER)
  const projectDir = path.join(base, 'project')
  const remoteDir = path.join(base, 'remote.git')

  let project: LocalProject | undefined = (await storage().projects.list({ mode: 'sample' })).find(
    (candidate) => candidate.label === SAMPLE_PROJECT_LABEL,
  )
  if (!project) {
    await mkdir(path.join(projectDir, 'force-app', 'main', 'default'), { recursive: true })
    await writeIfMissing(path.join(projectDir, 'sfdx-project.json'), SFDX_PROJECT_JSON)
    await writeIfMissing(path.join(projectDir, 'README.md'), README)
    await writeIfMissing(path.join(projectDir, '.gitignore'), GITIGNORE)
    const registered = await registry.register({ root: projectDir, label: SAMPLE_PROJECT_LABEL })
    if (!registered.ok) throw new SeedError(registered.message)
    project = registered.project
    changed = true
  }
  const projectId = project.id

  /* 3. Version_Control on, with a local Git_Identity. */
  if (!project.versionControl) {
    const hasRepo = await exists(path.join(project.root, '.git'))
    const enabled = await vc.enable(
      hasRepo ? { kind: 'adopt', projectId } : { kind: 'init', projectId, identity: { ...SAMPLE_IDENTITY } },
    )
    if (!enabled.ok) throw new SeedError(messageOf(enabled))
    changed = true
  }
  const identity = await vc.readIdentity(projectId)
  if (!identity.ok) throw new SeedError(identity.message)
  if (identity.name === null || identity.email === null) {
    const set = await vc.setIdentity(projectId, SAMPLE_IDENTITY.name, SAMPLE_IDENTITY.email)
    if (!set.ok) throw new SeedError(messageOf(set))
    changed = true
  }
  const root = (await storage().projects.get(projectId))?.root ?? project.root

  /* 4. The local bare Remote (a file:// URL, allowed only in sample mode). */
  const remotes = await listRemotes(root)
  if (!remotes.ok) throw new SeedError(remotes.error.message)
  if (!remotes.value.some((remote) => remote.name === DEFAULT_REMOTE_NAME)) {
    await mkdir(remoteDir, { recursive: true })
    const realBase = await realpath(base)
    const realRemote = await realpath(remoteDir)
    if (!(await exists(path.join(realRemote, 'HEAD')))) {
      await mustGit(realRemote, ['init', '--bare', '-b', 'main'], 'local', [realBase])
    }
    const url = pathToFileURL(realRemote).href
    const check = validateRemoteUrl(url, { allowFile: true })
    if (!check.ok) throw new SeedError(check.reason)
    await withLock(projectId, 'sample.remote', async () => {
      await mustGit(root, ['remote', 'add', DEFAULT_REMOTE_NAME, url])
      const settings = await storage().projectGit.get(projectId)
      if (settings) {
        await storage().projectGit.save({
          ...settings,
          remoteName: DEFAULT_REMOTE_NAME,
          remoteUrl: url,
          updatedAt: new Date().toISOString(),
        })
      }
    })
    changed = true
  }

  /* 5. The sample branching Pipeline and its Environment_Branches (R15.1). */
  const sampleStages = SAMPLE_STAGES.map((stage) => ({
    environmentId: environments.get(stage.org)!.id,
    envBranch: stage.branch,
    stageType: stage.stageType,
    destinationEnvironmentId: stage.destination === null ? null : environments.get(stage.destination)!.id,
  }))
  let pipeline = await pipelines.get(projectId)
  if (!pipeline) {
    const saved = await pipelines.save({ projectId, mainBranch: 'main', stages: sampleStages })
    if (!saved.ok) throw new SeedError(messageOf(saved))
    pipeline = saved.pipeline
    changed = true
  } else if (
    pipeline.stages.length === LEGACY_SAMPLE_BRANCHES.length &&
    pipeline.stages.every((stage, i) => stage.envBranch === LEGACY_SAMPLE_BRANCHES[i])
  ) {
    // A sample project seeded before branching pipelines still has the linear
    // Dev → QA → UAT → Production pipeline; add the Hotfix stage. If the save is
    // refused (for example a Promotion is in progress), keep the old pipeline.
    const saved = await pipelines.save({ projectId, mainBranch: pipeline.mainBranch, stages: sampleStages })
    if (saved.ok) {
      pipeline = saved.pipeline
      changed = true
    }
  }
  const created = await pipelines.createMissingBranches(
    projectId,
    pipeline.stages.map((stage) => stage.envBranch),
  )
  if (!created.ok) throw new SeedError(messageOf(created))
  if (created.errors.length > 0) throw new SeedError(created.errors.join(' '))
  if (created.created.length > 0) changed = true

  /* 6. Publish each Environment_Branch to the Remote (main first). */
  const mainBranch = pipeline.mainBranch
  const envBranches = [mainBranch, ...pipeline.stages.map((stage) => stage.envBranch).filter((b) => b !== mainBranch)]
  await withLock(projectId, 'sample.push', async () => {
    for (const branch of envBranches) {
      const known = await git(root, ['for-each-ref', '--format=%(refname)', `refs/remotes/${DEFAULT_REMOTE_NAME}/${branch}`], 'local')
      if (known.ok && known.stdout.trim() !== '') continue
      await mustGit(root, ['push', '--set-upstream', DEFAULT_REMOTE_NAME, branch], 'network')
      changed = true
    }
  })

  /* 7. Sample User_Stories committed from the sample changes. */
  const defaultPackageDir = project.defaultPackageDir
  for (const sample of SAMPLE_STORIES) {
    let story = (await stories.list(projectId)).find((candidate) => candidate.title === sample.title)
    if (!story) {
      const made = await stories.create({ projectId, title: sample.title })
      if (!made.ok) throw new SeedError(messageOf(made))
      story = made.story
      changed = true
    }
    if (story.changeList.length > 0) continue

    const org = orgs.find((candidate) => candidate.alias === sample.org)
    if (!org) throw new SeedError(`The sample org ${sample.org} is not available.`)
    const changeIds = [...sample.changeIds]
    const retrieved = await gateway.retrieveToProject({
      org: org.username,
      projectRoot: root,
      defaultPackageDir,
      selection: { kind: 'changes', changeIds },
    })
    if (retrieved.problems.length > 0) {
      throw new SeedError(retrieved.problems.map((p) => `${p.changeId}: ${p.problem}`).join(' '))
    }
    const committed = await stories.commitLocal({
      projectId,
      storyId: story.id,
      componentIds: changeIds,
      message: `Add sample changes: ${sample.title}`,
    })
    if (!committed.ok) throw new SeedError(messageOf(committed))
    // Leave the checkout on the Main_Branch, as a fresh project would be.
    await withLock(projectId, 'sample.switch', async () => {
      const back = await switchBranch(root, mainBranch)
      if (!back.ok) throw new SeedError(back.error.message)
    })
    changed = true
  }

  return { status: changed ? 'seeded' : 'unchanged', projectId }
}
