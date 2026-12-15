// Examples for the Agent scratch org gate and its wiring into authorize,
// loadTargetFacts, and toToolError (org-lifecycle-management R13.3 to R13.7).
// Property 22 is in scratch-gate.property.test.ts.
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import type { OrgType } from '@/lib/storage/types'
import { toToolError } from '../errors'
import type { TargetRef, ToolDescriptor } from '../tool'
import { authorize, loadTargetFacts, type TargetFacts } from './authorize'
import type { AgentAccessLevel } from './levels'
import { type ScratchGateInput, type ScratchLevelFact, scratchToolGate } from './scratch-gate'

function fact(level: AgentAccessLevel, label = 'DevHub'): ScratchLevelFact {
  return { id: `id-${label}`, label, level }
}

function gate(overrides: Partial<ScratchGateInput> = {}): ReturnType<typeof scratchToolGate> {
  return scratchToolGate({ settings: { enabled: true }, category: 'read', devHub: fact('read-only'), ...overrides })
}

describe('scratchToolGate', () => {
  it('refuses every call while Agent_Access is off, before the Dev Hub check', () => {
    expect(gate({ settings: { enabled: false }, devHub: null })).toMatchObject({
      allow: false,
      denial: { errorCode: 'agent_access_off' },
    })
  })

  it('refuses with devhub_not_saved when the Dev Hub is not saved as an Environment (R13.3)', () => {
    expect(gate({ devHub: null })).toEqual({ allow: false, denial: { code: 'devhub_not_saved', errorCode: 'devhub_not_saved' } })
    expect(gate({ category: 'scratch-org-write', devHub: null })).toMatchObject({ denial: { errorCode: 'devhub_not_saved' } })
  })

  it('allows read tools at read-only or higher on the Dev Hub and refuses at off (R13.4)', () => {
    expect(gate({ devHub: fact('read-only') })).toEqual({ allow: true, effective: 'read-only', route: 'direct' })
    expect(gate({ devHub: fact('off') })).toEqual({
      allow: false,
      denial: {
        code: 'access_denied',
        errorCode: 'permission_denied',
        scope: 'environment',
        label: 'DevHub',
        level: 'off',
        needs: 'read-only',
      },
    })
  })

  it('read tools ignore project and scratch org levels', () => {
    expect(
      gate({
        projects: [fact('off', 'App')],
        scratchOrg: { org: 'so@x', managed: false, environment: fact('off', 'Scratch') },
      }),
    ).toMatchObject({ allow: true })
  })

  it('allows create and delete at non-production on the Dev Hub, always without an Approval_Request (R13.5)', () => {
    const write = { category: 'scratch-org-write' as const }
    expect(gate({ ...write, devHub: fact('read-only') })).toMatchObject({
      allow: false,
      denial: { errorCode: 'permission_denied', needs: 'non-production', label: 'DevHub' },
    })
    expect(gate({ ...write, devHub: fact('non-production') })).toEqual({ allow: true, effective: 'non-production', route: 'direct' })
    expect(gate({ ...write, devHub: fact('full-with-approval') })).toEqual({
      allow: true,
      effective: 'full-with-approval',
      route: 'direct',
    })
  })

  it('refuses a write on a scratch org OpenDeployer did not create (R13.6)', () => {
    expect(
      gate({
        category: 'scratch-org-write',
        devHub: fact('non-production'),
        scratchOrg: { org: 'other@x', managed: false, environment: null },
      }),
    ).toEqual({ allow: false, denial: { code: 'not_managed_scratch_org', errorCode: 'not_managed_scratch_org', org: 'other@x' } })
  })

  it('checks levels before the managed flag', () => {
    expect(
      gate({
        category: 'scratch-org-write',
        devHub: fact('read-only'),
        scratchOrg: { org: 'other@x', managed: false, environment: null },
      }),
    ).toMatchObject({ denial: { errorCode: 'permission_denied' } })
  })

  it('a push needs non-production on the project, the Dev Hub, and the saved scratch org Environment (R13.7)', () => {
    const push = (project: AgentAccessLevel, env: AgentAccessLevel | null) =>
      gate({
        category: 'scratch-org-write',
        devHub: fact('full-with-approval'),
        projects: [fact(project, 'App')],
        scratchOrg: { org: 'so@x', managed: true, environment: env ? fact(env, 'Scratch') : null },
      })
    expect(push('non-production', 'non-production')).toMatchObject({ allow: true, effective: 'non-production' })
    expect(push('non-production', null)).toMatchObject({ allow: true })
    expect(push('read-only', 'non-production')).toMatchObject({
      denial: { errorCode: 'permission_denied', scope: 'project', label: 'App', level: 'read-only' },
    })
    expect(push('non-production', 'read-only')).toMatchObject({
      denial: { errorCode: 'permission_denied', scope: 'environment', label: 'Scratch', level: 'read-only' },
    })
  })
})

// --- authorize wiring ---------------------------------------------------------

function envFact(level: AgentAccessLevel, label = 'DevHub', orgType: OrgType = 'production'): TargetFacts['environments'][number] {
  return { id: `env-${label}`, label, orgType, level }
}

const LIST_SCRATCH: ToolDescriptor = { name: 'list_scratch_orgs', category: 'read', annotations: { readOnlyHint: true } }
const DELETE_SCRATCH: ToolDescriptor = { name: 'delete_scratch_org', category: 'scratch-org-write', annotations: { readOnlyHint: false } }

describe('authorize with scratch facts', () => {
  const ctx = (scratch: TargetFacts['scratch'], enabled = true) => ({
    settings: { enabled },
    targets: { environments: [], projects: [], ...(scratch ? { scratch } : {}) },
    client: null,
  })

  it('routes scratch-org-write tools through the gate and never to an Approval_Request', () => {
    // A production Dev Hub at full-with-approval still goes direct (R13.5).
    expect(
      authorize(DELETE_SCRATCH, ctx({ devHub: envFact('full-with-approval'), scratchOrg: { org: 'so@x', managed: true, environment: null } })),
    ).toEqual({ allow: true, effective: 'full-with-approval', route: 'direct' })
    expect(
      authorize(DELETE_SCRATCH, ctx({ devHub: envFact('non-production'), scratchOrg: { org: 'so@x', managed: false, environment: null } })),
    ).toMatchObject({ allow: false, denial: { errorCode: 'not_managed_scratch_org' } })
  })

  it('fails closed with devhub_not_saved for a scratch-org-write tool without scratch facts', () => {
    expect(authorize(DELETE_SCRATCH, ctx(undefined))).toMatchObject({ allow: false, denial: { errorCode: 'devhub_not_saved' } })
  })

  it('applies the gate to read tools that name the Dev Hub', () => {
    expect(authorize(LIST_SCRATCH, ctx({ devHub: null }))).toMatchObject({ denial: { errorCode: 'devhub_not_saved' } })
    expect(authorize(LIST_SCRATCH, ctx({ devHub: envFact('read-only') }))).toMatchObject({ allow: true, route: 'direct' })
    expect(authorize(LIST_SCRATCH, ctx({ devHub: null }, false))).toMatchObject({ denial: { errorCode: 'agent_access_off' } })
  })
})

// --- loadTargetFacts ----------------------------------------------------------

async function world(options: { designate?: boolean; saveDevHub?: boolean } = {}) {
  const storage = new MemoryStorage()
  if (options.saveDevHub !== false) {
    const hub = await storage.environments.create({
      username: 'hub@x',
      alias: null,
      label: 'Hub',
      orgType: 'production',
      instanceUrl: null,
      mode: 'sample',
    })
    await storage.accessLevels.set('environment', hub.id, 'non-production')
  }
  if (options.designate !== false) await storage.devHubs.set('sample', 'hub@x')
  const managed = await storage.managedScratchOrgs.create({
    mode: 'sample',
    username: 'so1@x',
    orgId: '00D000000000001AAA',
    alias: 'feature',
    devHubUsername: 'hub@x',
    expirationDate: '2027-01-01',
    operationId: null,
  })
  const load = (refs: TargetRef[]) => loadTargetFacts({ targets: () => refs }, {}, { storage: () => storage, mode: () => 'sample' })
  return { storage, managed, load }
}

describe('loadTargetFacts for scratch refs', () => {
  it('resolves the Designated_Dev_Hub to its saved Environment and level', async () => {
    const { load } = await world()
    expect(await load([{ scope: 'dev_hub' }])).toMatchObject({
      ok: true,
      facts: { environments: [], scratch: { devHub: { label: 'Hub', level: 'non-production' } } },
    })
  })

  it('gives a null Dev Hub when none is designated or it is not saved', async () => {
    expect(await (await world({ designate: false })).load([{ scope: 'dev_hub' }])).toMatchObject({ facts: { scratch: { devHub: null } } })
    expect(await (await world({ saveDevHub: false })).load([{ scope: 'dev_hub' }])).toMatchObject({ facts: { scratch: { devHub: null } } })
  })

  it('marks a scratch org managed by username or alias and unmanaged once deleted or unknown', async () => {
    const { storage, load } = await world()
    expect(await load([{ scope: 'scratch_org', org: 'feature' }])).toMatchObject({
      facts: { scratch: { devHub: { label: 'Hub' }, scratchOrg: { org: 'feature', managed: true, environment: null } } },
    })
    expect(await load([{ scope: 'scratch_org', org: 'stranger@x' }])).toMatchObject({
      facts: { scratch: { scratchOrg: { managed: false } } },
    })
    await storage.managedScratchOrgs.markDeleted('sample', 'so1@x', '2026-12-01T00:00:00.000Z')
    expect(await load([{ scope: 'scratch_org', org: 'so1@x' }])).toMatchObject({
      facts: { scratch: { scratchOrg: { managed: false } } },
    })
  })

  it("adds the scratch org's saved Environment with its level", async () => {
    const { storage, load } = await world()
    const env = await storage.environments.create({
      username: 'so1@x',
      alias: 'feature',
      label: 'Feature',
      orgType: 'scratch',
      instanceUrl: null,
      mode: 'sample',
    })
    await storage.accessLevels.set('environment', env.id, 'read-only')
    const result = await load([{ scope: 'scratch_org', org: 'feature' }])
    expect(result).toMatchObject({
      facts: { scratch: { scratchOrg: { managed: true, environment: { label: 'Feature', level: 'read-only' } } } },
    })
    if (!result.ok) throw new Error('expected facts')
    expect(authorize(DELETE_SCRATCH, { settings: { enabled: true }, targets: result.facts, client: null })).toMatchObject({
      allow: false,
      denial: { errorCode: 'permission_denied', label: 'Feature' },
    })
  })
})

// --- Error_Codes --------------------------------------------------------------

describe('toToolError for scratch denials', () => {
  it('maps devhub_not_saved and not_managed_scratch_org with a next action', () => {
    expect(toToolError({ from: 'denial', denial: { code: 'devhub_not_saved', errorCode: 'devhub_not_saved' } })).toMatchObject({
      errorCode: 'devhub_not_saved',
      message: expect.stringContaining('saved as an Environment'),
      nextAction: expect.any(String),
    })
    expect(
      toToolError({ from: 'denial', denial: { code: 'not_managed_scratch_org', errorCode: 'not_managed_scratch_org', org: 'x@y' } }),
    ).toMatchObject({ errorCode: 'not_managed_scratch_org', message: expect.stringContaining('"x@y"'), details: { org: 'x@y' } })
  })
})
