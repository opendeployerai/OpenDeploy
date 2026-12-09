import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ToolDescriptor } from '../tool'
import { type AuthorizeContext, authorize, type Decision, type TargetFacts } from './authorize'
import { type AgentAccessLevel, LEVEL_ORDER, type ToolCategory } from './levels'
import { BRANCH_GUARDED_TOOLS, type BranchClass, classifyBranch } from './protected-branches'

// Feature: mcp-server, Property 10
// The protected-branch guard rejects exactly the guarded actions on
// Environment_Branches taken outside a promotion.
// **Validates: Requirements 9.5**
//
// Two parts: `classifyBranch` against an independent oracle over random
// pipelines (exact, case-sensitive match on stage envBranch; no pipeline
// guards nothing), and `authorize` against the same call without branch
// facts, which must differ only by a `protected_branch` denial exactly when
// the tool is guarded, the branch is an Environment_Branch, and the call is
// not inside a promotion.

const RUNS = { numRuns: 200 }

const GUARDED = [...BRANCH_GUARDED_TOOLS]
const UNGUARDED = ['list_branches', 'get_repository_status', 'fetch_remote', 'get_file_diff', 'create_deployment', 'get_workflow_guide', 'get_agent_access']
const CATEGORIES: ToolCategory[] = ['meta', 'read', 'write-local', 'write-remote', 'org-nonprod-write', 'org-prod-validate', 'org-prod-write']
const KINDS: BranchClass[] = ['environment-branch', 'promotion-branch', 'feature-branch', 'other']

// --- classifyBranch ------------------------------------------------------------

/** Stage branch names: letters, digits, `-`, no `/`, so no reserved prefix. */
const stageBranch = fc.stringMatching(/^[A-Za-z][A-Za-z0-9-]{0,7}$/)

/** Swaps the case of every letter; differs from `s` whenever `s` has a letter. */
function swapCase(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
}

function classifyOracle(stages: string[] | null, branch: string): BranchClass {
  if (stages !== null && stages.includes(branch)) return 'environment-branch'
  if (branch.startsWith('promotion/') && branch !== 'promotion/') return 'promotion-branch'
  if (branch.startsWith('feature/') && branch !== 'feature/') return 'feature-branch'
  return 'other'
}

const pipelineArb = fc.option(fc.uniqueArray(stageBranch, { minLength: 0, maxLength: 5 }), { nil: null })

const queryArb = (stages: string[] | null) => {
  const pool = stages ?? []
  const options = [
    stageBranch,
    fc.constantFrom('main', 'feature/', 'promotion/', 'features/x', 'Feature/US-1', 'promotion'),
    stageBranch.map((s) => `feature/${s}`),
    stageBranch.map((s) => `promotion/${s}`),
    fc.string({ maxLength: 12 }),
  ]
  if (pool.length > 0) {
    options.push(fc.constantFrom(...pool), fc.constantFrom(...pool).map(swapCase), fc.constantFrom(...pool).map((s) => `${s} `))
  }
  return fc.oneof(...options)
}

describe('Property 10: protected-branch guard', () => {
  it('classifyBranch marks exactly the project pipeline stage branches as Environment_Branches', async () => {
    await fc.assert(
      fc.asyncProperty(
        pipelineArb.chain((stages) => fc.tuple(fc.constant(stages), queryArb(stages), pipelineArb)),
        async ([stages, branch, otherStages]) => {
          const storage = new MemoryStorage()
          const project = await storage.projects.create({ mode: 'cli', label: 'App', root: '/work/App', defaultPackageDir: 'force-app' })
          const other = await storage.projects.create({ mode: 'cli', label: 'Other', root: '/work/Other', defaultPackageDir: 'force-app' })
          const save = (projectId: string, names: string[]) =>
            storage.pipelines.save({
              projectId,
              mainBranch: names.at(-1) ?? 'main',
              stages: names.map((envBranch, i) => ({ environmentId: `env-${projectId}-${i}`, envBranch })),
            })
          if (stages !== null) await save(project.id, stages)
          // Another project's pipeline never makes a branch protected here.
          if (otherStages !== null) await save(other.id, otherStages)

          const kind = await classifyBranch(project.id, branch, { storage: () => storage })
          expect(kind).toBe(classifyOracle(stages, branch))

          // End to end: an agent call is never inside a promotion, so a guarded
          // tool on a classified Environment_Branch is refused.
          const tool = { name: 'commit_files', category: 'write-local' as const, annotations: { readOnlyHint: false } }
          const decision = authorize(tool, {
            settings: { enabled: true },
            targets: {
              environments: [],
              projects: [{ id: project.id, label: 'App', level: 'non-production' }],
              branch: { name: branch, kind, inPromotion: false },
            },
            client: null,
          })
          if (kind === 'environment-branch') {
            expect(decision).toEqual({ allow: false, denial: { code: 'protected_branch', errorCode: 'protected_branch', branch } })
          } else {
            expect(decision.allow).toBe(true)
          }
        },
      ),
      RUNS,
    )
  })

  // --- authorize -----------------------------------------------------------------

  const levelArb = fc.constantFrom<AgentAccessLevel>(...LEVEL_ORDER)
  const envFactArb = fc.record({
    level: levelArb,
    orgType: fc.constantFrom('sandbox' as const, 'production' as const, 'scratch' as const),
    read: fc.boolean(),
  })

  const callArb = fc.record({
    name: fc.oneof(fc.constantFrom(...GUARDED), fc.constantFrom(...UNGUARDED)),
    category: fc.constantFrom(...CATEGORIES),
    readOnlyHint: fc.boolean(),
    enabled: fc.boolean(),
    envs: fc.array(envFactArb, { maxLength: 3 }),
    projectLevels: fc.array(levelArb, { maxLength: 2 }),
    destinationIsProductionStage: fc.boolean(),
    branchName: fc.oneof(stageBranch, stageBranch.map((s) => `feature/${s}`)),
    kind: fc.constantFrom(...KINDS),
    inPromotion: fc.boolean(),
  })

  it('authorize adds a protected_branch denial iff the tool is guarded, the branch is an Environment_Branch, and no promotion is running', () => {
    fc.assert(
      fc.property(callArb, (call) => {
        const tool: ToolDescriptor = { name: call.name, category: call.category, annotations: { readOnlyHint: call.readOnlyHint } }
        const base: TargetFacts = {
          environments: call.envs.map((e, i) => ({
            id: `env-${i}`,
            label: `Env${i}`,
            orgType: e.orgType,
            level: e.level,
            ...(e.read ? { role: 'read' as const } : {}),
          })),
          projects: call.projectLevels.map((level, i) => ({ id: `p-${i}`, label: `P${i}`, level })),
          ...(call.destinationIsProductionStage ? { destinationIsProductionStage: true } : {}),
        }
        const ctx = (targets: TargetFacts): AuthorizeContext => ({ settings: { enabled: call.enabled }, targets, client: null })

        const without: Decision = authorize(tool, ctx(base))
        const withBranch: Decision = authorize(
          tool,
          ctx({ ...base, branch: { name: call.branchName, kind: call.kind, inPromotion: call.inPromotion } }),
        )

        const guarded = BRANCH_GUARDED_TOOLS.has(call.name) && call.kind === 'environment-branch' && !call.inPromotion
        if (without.allow && guarded) {
          // Every level that would otherwise allow the call is refused.
          expect(withBranch).toEqual({
            allow: false,
            denial: { code: 'protected_branch', errorCode: 'protected_branch', branch: call.branchName },
          })
        } else {
          // The branch facts change nothing: an earlier denial stands, and an
          // allowed call stays allowed with the same level and route.
          expect(withBranch).toEqual(without)
        }
        if (withBranch.allow === false && withBranch.denial.code === 'protected_branch') expect(guarded).toBe(true)
      }),
      RUNS,
    )
  })
})
