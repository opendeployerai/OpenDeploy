import { describe, expect, it } from 'vitest'
import { buildWorkflowGuide, type GuideAccess, NOT_REACHABLE, PAUSES_FOR_APPROVAL } from './prompts'

const ON = { enabled: true, elicitationApproval: false }
const ALL = { projects: true, git: true, pipeline: true }
const ACCESS: GuideAccess = {
  environments: [
    { label: 'Dev', orgType: 'sandbox', level: 'full-with-approval' },
    { label: 'Prod', orgType: 'production', level: 'full-with-approval' },
    { label: 'Prod EU', orgType: 'production', level: 'read-only' },
    { label: 'Secret', orgType: 'production', level: 'off' },
  ],
  projects: [{ label: 'App', level: 'full-with-approval' }],
  productionStages: [
    { project: 'App', stage: 'Prod', level: 'full-with-approval' },
    { project: 'Billing', stage: 'Prod', level: 'non-production' },
  ],
}

describe('buildWorkflowGuide (R15.6, R15.7)', () => {
  it('always describes the org-to-org flow and adds the version control flow only with all three areas', () => {
    const full = buildWorkflowGuide('sample', ON, ACCESS, ALL)
    expect(full).toContain('## Org-to-org flow')
    expect(full).toContain('commit_to_user_story')
    for (const missing of ['projects', 'git', 'pipeline'] as const) {
      const guide = buildWorkflowGuide('sample', ON, ACCESS, { ...ALL, [missing]: false })
      expect(guide, missing).toContain('## Org-to-org flow')
      expect(guide, missing).not.toContain('commit_to_user_story')
      expect(guide, missing).not.toContain('Production_Stages')
    }
  })

  it('says pauses for approval at full-with-approval and not reachable below it, and leaves out off', () => {
    const guide = buildWorkflowGuide('cli', ON, ACCESS, ALL)
    expect(guide).toContain(`- Prod (production): full-with-approval. Deploying here ${PAUSES_FOR_APPROVAL}`)
    expect(guide).toContain(`- Prod EU (production): read-only. Deploying here ${NOT_REACHABLE}`)
    expect(guide).toContain(`- App, stage Prod: promoting here ${PAUSES_FOR_APPROVAL}`)
    expect(guide).toContain(`- Billing, stage Prod: promoting here ${NOT_REACHABLE}`)
    expect(guide).toContain('- Dev (sandbox): full-with-approval.\n')
    expect(guide).not.toContain('Secret')
    expect(guide).toContain('Salesforce CLI')
  })

  it('tells the reader when Agent_Access is off and lists no Environment', () => {
    const guide = buildWorkflowGuide('sample', { enabled: false, elicitationApproval: false, settingsAddress: 'http://127.0.0.1:3000/settings/agent' }, ACCESS, ALL)
    expect(guide).toContain('Agent_Access is off')
    expect(guide).toContain('http://127.0.0.1:3000/settings/agent')
    expect(guide).not.toContain('Prod')
  })
})
