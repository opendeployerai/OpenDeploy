// Property 51: A prompt states the approval pause exactly when its target is a
// production step.
//
// For any target Environment (any org type) or destination stage, the text of
// `deploy_changes_to_environment`, `promote_story_to_stage`, and
// `fix_failed_deployment` contains APPROVAL_PAUSE_SENTENCE exactly once when
// the target is a Production_Environment (org type `production`) or the
// destination is the Production_Stage (the pipeline's last stage), and never
// otherwise. Checked for the pure builders and for the live text functions
// over MemoryStorage, where the live Environment decides (not the stored
// deployment snapshot).
//
// **Validates: Requirements 21.6**
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import {
  APPROVAL_PAUSE_SENTENCE,
  buildDeployPrompt,
  buildFixPrompt,
  buildPromotePrompt,
  deployChangesText,
  fixFailedDeploymentText,
  type PromptDeps,
  promoteStoryText,
} from './prompts'

const RUNS = 100

const occurrences = (text: string) => text.split(APPROVAL_PAUSE_SENTENCE).length - 1
const expectPause = (text: string, production: boolean) => expect(occurrences(text)).toBe(production ? 1 : 0)

const orgTypeArb = fc.constantFrom<OrgType>('production', 'sandbox', 'scratch')
const visibleLevelArb = fc.constantFrom<Exclude<AgentAccessLevel, 'off'>>('read-only', 'non-production', 'full-with-approval')
// Plain words, so redaction leaves them alone and they never contain the sentence.
const labelArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,15}$/)
const textArb = fc.stringMatching(/^[A-Za-z0-9 .,]{0,40}$/)
const stageArb = fc.record({ name: labelArb, production: fc.boolean() })

describe('Property 51: approval pause in prompt text (R21.6)', () => {
  it('pure builders state the pause exactly once iff the target or destination is production', () => {
    fc.assert(
      fc.property(
        // deploy_changes_to_environment
        fc.record({
          target: fc.record({ label: labelArb, orgType: orgTypeArb, level: visibleLevelArb }),
          source: fc.option(fc.record({ kind: fc.constantFrom<'environment' | 'project'>('environment', 'project'), label: labelArb }), { nil: null }),
        }),
        // promote_story_to_stage
        fc.record({
          project: labelArb,
          storyId: labelArb,
          storyTitle: textArb,
          current: fc.option(stageArb, { nil: null }),
          path: fc.array(stageArb, { maxLength: 4 }),
          destination: stageArb,
        }),
        // fix_failed_deployment
        fc.record({
          deploymentId: labelArb,
          name: labelArb,
          status: fc.constantFrom('failed', 'succeeded', 'canceled'),
          target: fc.record({ label: labelArb, orgType: orgTypeArb }),
          source: fc.record({ kind: fc.constantFrom<'environment' | 'project' | 'promotion'>('environment', 'project', 'promotion'), label: labelArb }),
          failureMessage: fc.option(textArb, { nil: null }),
          errors: fc.array(
            fc.record({
              component: labelArb,
              type: fc.constantFrom('ApexClass', 'CustomObject'),
              fileName: labelArb,
              line: fc.option(fc.nat(500), { nil: null }),
              column: fc.option(fc.nat(80), { nil: null }),
              problem: textArb,
            }),
            { maxLength: 3 },
          ),
          testFailures: fc.array(
            fc.record({ className: labelArb, methodName: labelArb, message: textArb, stackTrace: fc.option(textArb, { nil: null }) }),
            { maxLength: 3 },
          ),
          validation: fc.constant(null),
        }),
        (deploy, promote, fix) => {
          expectPause(buildDeployPrompt(deploy), deploy.target.orgType === 'production')
          expectPause(buildPromotePrompt(promote), promote.destination.production)
          expectPause(buildFixPrompt(fix), fix.target.orgType === 'production')
        },
      ),
      { numRuns: RUNS },
    )
  })

  it('live text functions state the pause exactly once iff the live target or destination is production', async () => {
    const worldArb = fc
      .record({
        envs: fc.array(fc.record({ orgType: orgTypeArb, level: visibleLevelArb }), { minLength: 2, maxLength: 5 }),
        hidden: fc.array(orgTypeArb, { maxLength: 2 }),
        projectLevel: visibleLevelArb,
      })
      .chain((world) => {
        const n = world.envs.length
        const indices = fc.shuffledSubarray([...Array(n).keys()], { minLength: 2 })
        return fc.record({
          world: fc.constant(world),
          stageEnvs: indices,
          startPick: fc.nat(),
          destPick: fc.nat(),
          deployTarget: fc.nat(n - 1),
          deploySource: fc.option(fc.nat(n - 1), { nil: undefined }),
          fixTarget: fc.nat(n - 1),
          // An offset from the target, so source and target always differ.
          fixSourceOffset: fc.integer({ min: 1, max: n - 1 }),
          storedOrgType: orgTypeArb,
          stageBy: fc.constantFrom<'label' | 'branch' | 'id'>('label', 'branch', 'id'),
        })
      })

    await fc.assert(
      fc.asyncProperty(worldArb, async (c) => {
        const storage = new MemoryStorage()
        await storage.agentSettings.set({ enabled: true })
        const deps: PromptDeps = { storage: () => storage, mode: () => 'sample', available: () => true, settingsAddress: () => 'http://x/settings' }

        const envs: { id: string; label: string; orgType: OrgType }[] = []
        for (const [i, e] of c.world.envs.entries()) {
          const label = `Env${i}`
          const env = await storage.environments.create({ username: `env${i}@x`, alias: null, label, orgType: e.orgType, instanceUrl: null, mode: 'sample' })
          await storage.accessLevels.set('environment', env.id, e.level)
          envs.push({ id: env.id, label, orgType: e.orgType })
        }
        for (const [i, orgType] of c.world.hidden.entries()) {
          const env = await storage.environments.create({ username: `off${i}@x`, alias: null, label: `Off${i}`, orgType, instanceUrl: null, mode: 'sample' })
          await storage.accessLevels.set('environment', env.id, 'off')
        }

        // deploy_changes_to_environment: production iff the target's org type is production.
        const target = envs[c.deployTarget]
        const deployText = await deployChangesText(deps, {
          target: target.label,
          source: c.deploySource === undefined ? undefined : envs[c.deploySource].label,
        })
        expectPause(deployText, target.orgType === 'production')

        // promote_story_to_stage: production iff the destination is the last stage.
        const project = await storage.projects.create({ mode: 'sample', label: 'App', root: '/work/App', defaultPackageDir: 'force-app' })
        await storage.accessLevels.set('project', project.id, c.world.projectLevel)
        const last = c.stageEnvs.length - 1
        const pipeline = await storage.pipelines.save({
          projectId: project.id,
          mainBranch: 'main',
          stages: c.stageEnvs.map((envIndex, i) => ({ environmentId: envs[envIndex].id, envBranch: i === last ? 'main' : `stage${i}` })),
        })
        const stages = [...pipeline.stages].sort((a, b) => a.position - b.position)
        const start = stages[c.startPick % stages.length]
        const destIndex = c.destPick % stages.length
        const dest = stages[destIndex]
        const story = await storage.userStories.create({ projectId: project.id, title: 'Login page', startStageId: start.id })
        const stageArg =
          c.stageBy === 'id' ? dest.id : c.stageBy === 'branch' ? dest.envBranch : envs.find((e) => e.id === dest.environmentId)!.label
        const promoteText = await promoteStoryText(deps, { storyId: story.id, stage: stageArg, project: 'App' })
        expectPause(promoteText, destIndex === stages.length - 1)

        // fix_failed_deployment: the live Environment decides, not the stored snapshot.
        const fixTarget = envs[c.fixTarget]
        const fixSource = envs[(c.fixTarget + c.fixSourceOffset) % envs.length]
        const d = await storage.deployments.create({
          mode: 'sample', name: 'Fix me', sourceEnvId: fixSource.id, targetEnvId: fixTarget.id, sourceUsername: 's@x', targetUsername: 't@x',
          sourceLabel: fixSource.label, targetLabel: fixTarget.label, targetOrgType: c.storedOrgType, selectionHash: 'h',
        })
        await storage.deployments.queue(d.id)
        await storage.deployments.markRunning(d.id, new Date().toISOString())
        await storage.deployments.finish(d.id, {
          status: 'failed', finishedAt: new Date().toISOString(), steps: [], testFailures: [], failureMessage: null,
          errors: [{ component: 'Invoice', type: 'ApexClass', fileName: 'classes/Invoice.cls', line: null, column: null, problem: 'Bad' }],
        })
        expectPause(await fixFailedDeploymentText(deps, { deploymentId: d.id }), fixTarget.orgType === 'production')
      }),
      { numRuns: RUNS },
    )
  })
})
