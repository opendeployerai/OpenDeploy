import { describe, expect, it } from 'vitest'
import { approvalInput, jobInput } from '@/lib/storage/agent-contract-harness'
import { MemoryStorage } from '@/lib/storage/memory'
import type { Environment, OrgType } from '@/lib/storage/types'
import type { TargetRef, ToolDescriptor } from '../tool'
import {
  AGENT_ACCESS_SETTINGS_PATH,
  type AuthorizeContext,
  authorize,
  loadTargetFacts,
  type TargetFacts,
} from './authorize'
import type { AgentAccessLevel, ToolCategory } from './levels'

// --- authorize (pure) ---------------------------------------------------------

function tool(name: string, category: ToolCategory, readOnlyHint = category === 'read' || category === 'meta'): ToolDescriptor {
  return { name, category, annotations: { readOnlyHint } }
}

function env(level: AgentAccessLevel, orgType: OrgType = 'sandbox', label = 'Dev', role?: 'read'): TargetFacts['environments'][number] {
  return { id: `env-${label}`, label, orgType, level, ...(role ? { role } : {}) }
}

function ctx(targets: Partial<TargetFacts> = {}, enabled = true): AuthorizeContext {
  return { settings: { enabled }, targets: { environments: [], projects: [], ...targets }, client: null }
}

const READ = tool('list_deployments', 'read')
const WRITE_LOCAL = tool('create_deployment', 'write-local')
const PUSH = tool('push_branch', 'write-remote')
const VALIDATE = tool('validate_deployment', 'org-nonprod-write')
const PROD_VALIDATE = tool('validate_deployment', 'org-prod-validate')
const PROD_DEPLOY = tool('deploy', 'org-prod-write')

describe('authorize', () => {
  it('rule 1: while Agent_Access is off, every non-meta tool is refused with agent_access_off and the settings address', () => {
    expect(authorize(READ, ctx({}, false))).toEqual({
      allow: false,
      denial: { code: 'not_enabled', errorCode: 'agent_access_off', settingsAddress: AGENT_ACCESS_SETTINGS_PATH },
    })
    expect(authorize(tool('get_workflow_guide', 'meta'), ctx({}, false))).toMatchObject({ allow: true })
    expect(authorize(tool('get_agent_access', 'meta'), ctx({}, false))).toMatchObject({ allow: true })
    // Only the two meta tools are exempt, whatever category another tool claims.
    expect(authorize(tool('list_environments', 'meta'), ctx({}, false))).toMatchObject({
      allow: false,
      denial: { code: 'not_enabled' },
    })
  })

  it('rule 2: a named target at off is not_found, before a lower-priority denial', () => {
    const decision = authorize(PROD_DEPLOY, ctx({ environments: [env('read-only', 'sandbox', 'Dev'), env('off', 'production', 'Prod')] }))
    expect(decision).toEqual({
      allow: false,
      denial: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: 'Prod' },
    })
    expect(authorize(READ, ctx({ projects: [{ id: 'p1', label: 'App', level: 'off' }] }))).toEqual({
      allow: false,
      denial: { code: 'not_found', errorCode: 'not_found', scope: 'project', label: 'App' },
    })
  })

  it('rule 3: the effective level is the lowest of every named target; no target gives full-with-approval', () => {
    expect(authorize(READ, ctx())).toEqual({ allow: true, effective: 'full-with-approval', route: 'direct' })
    const decision = authorize(
      READ,
      ctx({ environments: [env('full-with-approval')], projects: [{ id: 'p1', label: 'App', level: 'read-only' }] }),
    )
    expect(decision).toEqual({ allow: true, effective: 'read-only', route: 'direct' })
  })

  it('rule 4: read-only allows only readOnlyHint tools and names the denying target with its level', () => {
    const targets = { environments: [env('full-with-approval', 'sandbox', 'UAT')], projects: [{ id: 'p1', label: 'App', level: 'read-only' as const }] }
    expect(authorize(WRITE_LOCAL, ctx(targets))).toEqual({
      allow: false,
      denial: {
        code: 'access_denied',
        errorCode: 'permission_denied',
        scope: 'project',
        label: 'App',
        level: 'read-only',
        needs: 'non-production',
      },
    })
    // A `read` tool without readOnlyHint is not a read.
    expect(authorize(tool('odd', 'read', false), ctx(targets))).toMatchObject({ allow: false, denial: { code: 'access_denied' } })
  })

  it('rule 4: non-production allows local, remote, and non-production org writes but not production work', () => {
    const sandbox = ctx({ environments: [env('non-production')] })
    for (const t of [WRITE_LOCAL, PUSH, VALIDATE]) {
      expect(authorize(t, sandbox)).toEqual({ allow: true, effective: 'non-production', route: 'direct' })
    }
    const prod = ctx({ environments: [env('non-production', 'production', 'Prod')] })
    for (const t of [PROD_VALIDATE, PROD_DEPLOY]) {
      expect(authorize(t, prod)).toMatchObject({
        allow: false,
        denial: { code: 'access_denied', label: 'Prod', level: 'non-production', needs: 'full-with-approval' },
      })
    }
  })

  it('rule 4: cancel_job and cancel_deployment on production need non-production and never route to approval (R6.13)', () => {
    for (const name of ['cancel_job', 'cancel_deployment']) {
      const cancel = tool(name, 'org-nonprod-write')
      for (const level of ['non-production', 'full-with-approval'] as const) {
        expect(authorize(cancel, ctx({ environments: [env(level, 'production')] }))).toEqual({
          allow: true,
          effective: level,
          route: 'direct',
        })
        expect(authorize(cancel, ctx({ environments: [env(level)], destinationIsProductionStage: true }))).toMatchObject({
          allow: true,
          route: 'direct',
        })
      }
      expect(authorize(cancel, ctx({ environments: [env('read-only', 'production')] }))).toMatchObject({
        allow: false,
        denial: { code: 'access_denied', needs: 'non-production' },
      })
    }
  })

  it('rule 4: another org-nonprod-write tool that reaches production is handled as an Approval_Gated_Action', () => {
    expect(authorize(VALIDATE, ctx({ environments: [env('non-production', 'production')] }))).toMatchObject({
      allow: false,
      denial: { code: 'access_denied', needs: 'full-with-approval' },
    })
    expect(authorize(VALIDATE, ctx({ environments: [env('full-with-approval')], destinationIsProductionStage: true }))).toEqual({
      allow: true,
      effective: 'full-with-approval',
      route: 'approval',
    })
    // A production source that is only read does not make the call a production write.
    const fromProd = ctx({ environments: [env('non-production'), env('non-production', 'production', 'Prod', 'read')] })
    expect(authorize(VALIDATE, fromProd)).toEqual({ allow: true, effective: 'non-production', route: 'direct' })
  })

  it('rule 5: the branch guard refuses guarded tools on an Environment_Branch at every level', () => {
    const commit = tool('commit_files', 'write-local')
    const branch = (kind: 'environment-branch' | 'feature-branch', inPromotion = false) => ({ name: 'uat', kind, inPromotion })
    for (const level of ['non-production', 'full-with-approval'] as const) {
      expect(authorize(commit, ctx({ projects: [{ id: 'p1', label: 'App', level }], branch: branch('environment-branch') }))).toEqual({
        allow: false,
        denial: { code: 'protected_branch', errorCode: 'protected_branch', branch: 'uat' },
      })
    }
    expect(authorize(commit, ctx({ branch: branch('feature-branch') }))).toMatchObject({ allow: true })
    expect(authorize(commit, ctx({ branch: branch('environment-branch', true) }))).toMatchObject({ allow: true })
    // A tool outside BRANCH_GUARDED_TOOLS is not guarded.
    expect(authorize(tool('get_repository_status', 'read'), ctx({ branch: branch('environment-branch') }))).toMatchObject({
      allow: true,
    })
  })

  it('rule 6: production validation goes direct; an allowed org-prod-write routes to approval', () => {
    const prod = ctx({ environments: [env('full-with-approval', 'production')] })
    expect(authorize(PROD_VALIDATE, prod)).toEqual({ allow: true, effective: 'full-with-approval', route: 'direct' })
    expect(authorize(PROD_DEPLOY, prod)).toEqual({ allow: true, effective: 'full-with-approval', route: 'approval' })
  })
})

// --- loadTargetFacts ----------------------------------------------------------

async function world() {
  const storage = new MemoryStorage()
  const mkEnv = (label: string, orgType: OrgType): Promise<Environment> =>
    storage.environments.create({ username: `${label}@x`, alias: null, label, orgType, instanceUrl: null, mode: 'sample' })
  const dev = await mkEnv('Dev', 'sandbox')
  const uat = await mkEnv('UAT', 'sandbox')
  const prod = await mkEnv('Prod', 'production')
  await storage.environments.create({ username: 'cli@x', alias: null, label: 'CliOnly', orgType: 'sandbox', instanceUrl: null, mode: 'cli' })
  const project = await storage.projects.create({ mode: 'sample', label: 'App', root: '/w/App', defaultPackageDir: 'force-app' })
  for (const e of [dev, uat, prod]) await storage.accessLevels.set('environment', e.id, 'full-with-approval')
  await storage.accessLevels.set('project', project.id, 'non-production')
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: uat.id, envBranch: 'uat' },
      { environmentId: prod.id, envBranch: 'main' },
    ],
  })
  const load = (refs: TargetRef[]) =>
    loadTargetFacts({ targets: () => refs }, {}, { storage: () => storage, mode: () => 'sample' })
  return { storage, dev, uat, prod, project, pipeline, load }
}

describe('loadTargetFacts', () => {
  it('resolves Environment and project labels with the levels stored now, re-read on every call (R6.3)', async () => {
    const { storage, dev, project, load } = await world()
    const refs: TargetRef[] = [{ scope: 'environment', label: 'Dev' }, { scope: 'project', label: 'App' }]
    expect(await load(refs)).toEqual({
      ok: true,
      facts: {
        environments: [{ id: dev.id, label: 'Dev', orgType: 'sandbox', level: 'full-with-approval' }],
        projects: [{ id: project.id, label: 'App', level: 'non-production' }],
      },
    })
    await storage.accessLevels.set('environment', dev.id, 'read-only')
    expect(await load(refs)).toMatchObject({ ok: true, facts: { environments: [{ level: 'read-only' }] } })
  })

  it('answers an unknown label with not_found and lists only visible labels of the current mode', async () => {
    const { storage, uat, load } = await world()
    await storage.accessLevels.set('environment', uat.id, 'off')
    expect(await load([{ scope: 'environment', label: 'Nope' }])).toEqual({
      ok: false,
      failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: 'Nope', validLabels: ['Dev', 'Prod'] },
    })
    expect(await load([{ scope: 'environment', label: 'CliOnly' }])).toMatchObject({ ok: false })
  })

  it('treats a target with no stored level as off', async () => {
    const { storage, load } = await world()
    const fresh = await storage.environments.create({ username: 'n@x', alias: null, label: 'New', orgType: 'scratch', instanceUrl: null, mode: 'sample' })
    expect(await load([{ scope: 'environment', label: 'New' }])).toMatchObject({
      ok: true,
      facts: { environments: [{ id: fresh.id, level: 'off' }] },
    })
  })

  it('resolves an org deployment to its target and its read-only source', async () => {
    const { storage, dev, prod, load } = await world()
    const deployment = await storage.deployments.create({
      mode: 'sample', name: 'd', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'Dev@x', targetUsername: 'Prod@x',
      sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
    })
    const result = await load([{ scope: 'deployment', id: deployment.id }])
    expect(result).toMatchObject({
      ok: true,
      facts: { environments: [{ id: prod.id, orgType: 'production' }, { id: dev.id, role: 'read' }], projects: [] },
    })
    expect(await load([{ scope: 'deployment', id: 'missing' }])).toMatchObject({ ok: false, failure: { scope: 'deployment' } })
  })

  it('resolves a project-source deployment to its project, not the display-only source Environment', async () => {
    const { storage, dev, uat, project, load } = await world()
    const deployment = await storage.deployments.create({
      mode: 'sample', name: 'd', sourceEnvId: dev.id, targetEnvId: uat.id, sourceUsername: 'Dev@x', targetUsername: 'UAT@x',
      sourceLabel: 'Dev', targetLabel: 'UAT', targetOrgType: 'sandbox', selectionHash: 'h',
      source: { kind: 'project', projectId: project.id, projectLabel: 'App' },
    })
    expect(await load([{ scope: 'deployment', id: deployment.id }])).toMatchObject({
      ok: true,
      facts: { environments: [{ id: uat.id }], projects: [{ id: project.id }] },
    })
  })

  it('resolves jobs and approvals through their deployment and promotion', async () => {
    const { storage, dev, prod, project, load } = await world()
    const deployment = await storage.deployments.create({
      mode: 'sample', name: 'd', sourceEnvId: dev.id, targetEnvId: prod.id, sourceUsername: 'Dev@x', targetUsername: 'Prod@x',
      sourceLabel: 'Dev', targetLabel: 'Prod', targetOrgType: 'production', selectionHash: 'h',
    })
    await storage.agentJobs.create(jobInput({ id: 'job_1', kind: 'deployment', deploymentId: deployment.id }))
    expect(await load([{ scope: 'job', id: 'job_1' }])).toMatchObject({
      ok: true,
      facts: { environments: [{ id: prod.id }, { id: dev.id, role: 'read' }] },
    })
    await storage.agentJobs.create(jobInput({ id: 'job_2', kind: 'retrieve', projectId: project.id }))
    expect(await load([{ scope: 'job', id: 'job_2' }])).toMatchObject({ ok: true, facts: { projects: [{ id: project.id }] } })
    expect(await load([{ scope: 'job', id: 'job_x' }])).toMatchObject({ ok: false, failure: { scope: 'job' } })

    const approval = await storage.approvals.create(
      approvalInput(undefined, {
        binding: { ...approvalInput().binding, deploymentId: deployment.id, targetEnvironmentId: prod.id },
      }),
    )
    expect(await load([{ scope: 'approval', id: approval.id }])).toMatchObject({
      ok: true,
      facts: { environments: [{ id: prod.id }, { id: dev.id, role: 'read' }] },
    })
  })

  it('marks a promotion or stage into the last pipeline stage as a Production_Stage', async () => {
    const { storage, uat, prod, project, pipeline, load } = await world()
    const [uatStage, prodStage] = pipeline.stages
    const promotion = await storage.promotions.create({
      projectId: project.id, sourceStageId: uatStage.id, destStageId: prodStage.id, storyIds: [], isBackPromotion: false, destEnvBranch: 'main',
    })
    expect(await load([{ scope: 'promotion', project: 'App', id: promotion.id }])).toMatchObject({
      ok: true,
      facts: { environments: [{ id: prod.id }], projects: [{ id: project.id }], destinationIsProductionStage: true },
    })
    const toUat = await load([{ scope: 'stage', project: 'App', stage: 'uat' }])
    expect(toUat).toMatchObject({ ok: true, facts: { environments: [{ id: uat.id }] } })
    expect(toUat.ok && toUat.facts.destinationIsProductionStage).toBeFalsy()
    expect(await load([{ scope: 'stage', project: 'App', stage: 'Prod' }])).toMatchObject({
      ok: true,
      facts: { destinationIsProductionStage: true },
    })
  })

  it('resolves a story to its project and fails for an unknown story', async () => {
    const { storage, project, pipeline, load } = await world()
    const story = await storage.userStories.create({ projectId: project.id, title: 'S', startStageId: pipeline.stages[0].id })
    expect(await load([{ scope: 'story', project: 'App', id: story.id }])).toMatchObject({
      ok: true,
      facts: { projects: [{ id: project.id }] },
    })
    expect(await load([{ scope: 'story', project: 'App', id: 'US-9999' }])).toMatchObject({ ok: false, failure: { scope: 'story' } })
  })

  it('fills branch from the classifier, outside a promotion', async () => {
    const { load } = await world()
    expect(await load([{ scope: 'branch', project: 'App', name: 'uat' }])).toMatchObject({
      ok: true,
      facts: { branch: { name: 'uat', kind: 'environment-branch', inPromotion: false } },
    })
    expect(await load([{ scope: 'branch', project: 'App', name: 'feature/US-0001' }])).toMatchObject({
      ok: true,
      facts: { branch: { kind: 'feature-branch' } },
    })
  })

  it('feeds authorize end to end: a commit to an Environment_Branch is protected_branch', async () => {
    const { load } = await world()
    const loaded = await load([{ scope: 'project', label: 'App' }, { scope: 'branch', project: 'App', name: 'main' }])
    if (!loaded.ok) throw new Error('expected facts')
    expect(authorize(tool('commit_files', 'write-local'), ctx(loaded.facts))).toMatchObject({
      allow: false,
      denial: { code: 'protected_branch', branch: 'main' },
    })
  })
})
