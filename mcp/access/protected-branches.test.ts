import { describe, expect, it } from 'vitest'
import { featureBranchName, promotionBranchName } from '@/lib/git/refs'
import { MemoryStorage } from '@/lib/storage/memory'
import { BRANCH_GUARDED_TOOLS, classifyBranch } from './protected-branches'

async function setup(withPipeline = true) {
  const storage = new MemoryStorage()
  const project = await storage.projects.create({
    mode: 'cli',
    label: 'App',
    root: '/work/App',
    defaultPackageDir: 'force-app',
  })
  if (withPipeline) {
    await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: 'env-int', envBranch: 'int' },
        { environmentId: 'env-uat', envBranch: 'uat' },
        { environmentId: 'env-prod', envBranch: 'main' },
      ],
    })
  }
  const classify = (branch: string) => classifyBranch(project.id, branch, { storage: () => storage })
  return { storage, project, classify }
}

describe('classifyBranch', () => {
  it('classifies every pipeline stage branch, including the Main_Branch, as an Environment_Branch', async () => {
    const { classify } = await setup()
    for (const branch of ['int', 'uat', 'main']) {
      expect(await classify(branch)).toBe('environment-branch')
    }
  })

  it('classifies feature and promotion branches by their reserved prefix', async () => {
    const { classify } = await setup()
    expect(await classify(featureBranchName('US-0001'))).toBe('feature-branch')
    expect(await classify(promotionBranchName('P0001', 'uat'))).toBe('promotion-branch')
  })

  it('classifies other names, case variants, and bare prefixes as other', async () => {
    const { classify } = await setup()
    for (const branch of ['dev', 'Main', 'INT', 'feature/', 'promotion/', 'features/x']) {
      expect(await classify(branch)).toBe('other')
    }
  })

  it('guards nothing for a project without a pipeline', async () => {
    const { classify } = await setup(false)
    expect(await classify('main')).toBe('other')
    expect(await classify(featureBranchName('US-0001'))).toBe('feature-branch')
  })

  it('uses only the named project pipeline', async () => {
    const { storage, classify } = await setup()
    const other = await storage.projects.create({
      mode: 'cli',
      label: 'Other',
      root: '/work/Other',
      defaultPackageDir: 'force-app',
    })
    await storage.pipelines.save({
      projectId: other.id,
      mainBranch: 'trunk',
      stages: [
        { environmentId: 'env-qa', envBranch: 'qa' },
        { environmentId: 'env-prod', envBranch: 'trunk' },
      ],
    })
    expect(await classify('qa')).toBe('other')
    expect(await classify('trunk')).toBe('other')
    expect(await classifyBranch(other.id, 'trunk', { storage: () => storage })).toBe('environment-branch')
    expect(await classifyBranch(other.id, 'main', { storage: () => storage })).toBe('other')
  })
})

describe('BRANCH_GUARDED_TOOLS', () => {
  it('lists the Git tools that change a branch and no read tools', () => {
    expect([...BRANCH_GUARDED_TOOLS].sort()).toEqual(
      ['commit_files', 'create_branch', 'pull_branch', 'push_branch', 'switch_branch'].sort(),
    )
    for (const read of ['get_repository_status', 'list_branches', 'get_file_diff', 'fetch_remote']) {
      expect(BRANCH_GUARDED_TOOLS.has(read)).toBe(false)
    }
  })
})
