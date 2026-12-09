import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetConfigForTests } from '@/lib/config'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentSessionRow } from '@/lib/storage/types'
import type { NewAuditEntry } from '@/mcp/audit'
import { getHttpSessions } from '@/mcp/http/sessions'
import { createTokenService, hashToken } from '@/mcp/http/token'

import * as accessRoute from './access/route'
import * as accessLevelRoute from './access/[scope]/[id]/route'
import * as activityRoute from './activity/route'
import * as configRoute from './config/route'
import * as sessionsRoute from './sessions/route'
import * as settingsRoute from './settings/route'
import * as rotateRoute from './token/rotate/route'

const BASE = 'http://127.0.0.1:3000'

let storage: MemoryStorage
let previousOrgSource: string | undefined

function patch(body: unknown): Request {
  return new Request(`${BASE}/api/agent/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function put(scope: string, id: string, body: unknown) {
  const request = new Request(`${BASE}/api/agent/access/${scope}/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return accessLevelRoute.PUT(request, { params: Promise.resolve({ scope, id }) })
}

async function getSettings() {
  const response = await settingsRoute.GET()
  return { response, text: await response.text() }
}

async function seed() {
  const dev = await storage.environments.create({
    username: 'sample-dev@opendeploy.sample',
    alias: 'sample-dev',
    label: 'Dev',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
  const prod = await storage.environments.create({
    username: 'sample-prod@opendeploy.sample',
    alias: 'sample-prod',
    label: 'Prod',
    orgType: 'production',
    instanceUrl: null,
    mode: 'sample',
  })
  const cliEnv = await storage.environments.create({
    username: 'dev@acme.example',
    alias: null,
    label: 'Real',
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'cli',
  })
  const project = await storage.projects.create({ mode: 'sample', label: 'App', root: '/work/app', defaultPackageDir: 'force-app' })
  const cliProject = await storage.projects.create({ mode: 'cli', label: 'Cli', root: '/work/cli', defaultPackageDir: 'force-app' })
  return { dev, prod, cliEnv, project, cliProject }
}

function audit(overrides: Partial<NewAuditEntry>): NewAuditEntry {
  return {
    kind: 'tool',
    at: '2026-03-01T10:00:00.000Z',
    transport: 'stdio',
    sessionId: 's1',
    clientName: 'claude-code',
    clientVersion: '1.0.0',
    toolName: 'list_environments',
    category: 'read',
    approvalEvent: null,
    channel: null,
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: 5,
    environmentIds: [],
    projectId: null,
    deploymentId: null,
    promotionId: null,
    pipelineRunId: null,
    storyId: null,
    approvalId: null,
    jobId: null,
    summary: 'ok',
    ...overrides,
  }
}

beforeEach(() => {
  previousOrgSource = process.env.OPENDEPLOY_ORG_SOURCE
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
})

afterEach(() => {
  vi.restoreAllMocks()
  resetStorageForTests()
  if (previousOrgSource === undefined) delete process.env.OPENDEPLOY_ORG_SOURCE
  else process.env.OPENDEPLOY_ORG_SOURCE = previousOrgSource
  resetConfigForTests()
})

describe('/api/agent/settings', () => {
  it('returns the defaults without a token', async () => {
    const { response, text } = await getSettings()
    expect(response.status).toBe(200)
    const body = JSON.parse(text)
    expect(body.settings).toMatchObject({
      enabled: false,
      httpEnabled: false,
      elicitationApproval: false,
      auditRetentionDays: 90,
      httpAddress: 'http://127.0.0.1:3000/mcp',
      tokenExists: false,
      tokenCreatedAt: null,
    })
    expect(body).not.toHaveProperty('token')
  })

  it('shows the token once when HTTP is turned on, and never in GET', async () => {
    const first = await settingsRoute.PATCH(patch({ httpEnabled: true }))
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe('no-store')
    const body = await first.json()
    expect(body.token).toMatch(/^odmcp_[A-Za-z0-9_-]{43}$/)
    expect(body.settings).toMatchObject({ httpEnabled: true, tokenExists: true })
    expect((await storage.mcpToken.get())?.hash).toBe(hashToken(body.token))

    // Turning it on again creates nothing and shows nothing.
    const again = await (await settingsRoute.PATCH(patch({ httpEnabled: true }))).json()
    expect(again.token).toBeNull()

    const { text } = await getSettings()
    expect(text).not.toContain(body.token)
    expect(text).not.toContain(hashToken(body.token))
    expect(JSON.parse(text).settings.tokenExists).toBe(true)
  })

  it('closes the open HTTP sessions when HTTP is turned off', async () => {
    const closeAll = vi.spyOn(getHttpSessions(), 'closeAll')
    await settingsRoute.PATCH(patch({ httpEnabled: true }))
    expect(closeAll).not.toHaveBeenCalled()
    const response = await settingsRoute.PATCH(patch({ httpEnabled: false }))
    expect(response.status).toBe(200)
    expect(closeAll).toHaveBeenCalledTimes(1)
    expect((await response.json()).settings.httpEnabled).toBe(false)
  })

  it('fills missing levels of the current mode when Agent_Access is turned on', async () => {
    const { dev, prod, cliEnv, project, cliProject } = await seed()
    await storage.accessLevels.set('environment', prod.id, 'read-only')

    const response = await settingsRoute.PATCH(patch({ enabled: true }))
    expect(response.status).toBe(200)
    expect((await response.json()).settings.enabled).toBe(true)

    expect(await storage.accessLevels.get('environment', dev.id)).toBe('full-with-approval')
    expect(await storage.accessLevels.get('environment', prod.id)).toBe('read-only')
    expect(await storage.accessLevels.get('project', project.id)).toBe('full-with-approval')
    expect(await storage.accessLevels.get('environment', cliEnv.id)).toBeNull()
    expect(await storage.accessLevels.get('project', cliProject.id)).toBeNull()
  })

  it.each([0, 3651, 1.5, '30', null])('rejects retention %s with 400 invalid_retention and changes nothing', async (days) => {
    await settingsRoute.PATCH(patch({ auditRetentionDays: 30 }))
    const response = await settingsRoute.PATCH(patch({ enabled: true, auditRetentionDays: days }))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe('invalid_retention')
    expect(body.settings).toMatchObject({ enabled: false, auditRetentionDays: 30 })
    expect(await storage.agentSettings.get()).toMatchObject({ enabled: false, auditRetentionDays: 30 })
  })

  it('accepts retention at both bounds', async () => {
    for (const days of [1, 3650]) {
      const response = await settingsRoute.PATCH(patch({ auditRetentionDays: days }))
      expect(response.status).toBe(200)
      expect((await response.json()).settings.auditRetentionDays).toBe(days)
    }
  })

  it('rejects an unknown field', async () => {
    const response = await settingsRoute.PATCH(patch({ token: 'x' }))
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('invalid_body')
  })
})

describe('POST /api/agent/token/rotate', () => {
  it('returns a new token once and the old one stops verifying', async () => {
    const first = (await (await settingsRoute.PATCH(patch({ httpEnabled: true }))).json()).token as string
    const response = await rotateRoute.POST()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { token } = await response.json()
    expect(token).toMatch(/^odmcp_/)
    expect(token).not.toBe(first)

    const service = createTokenService({ storage })
    expect(await service.verify(first)).toBe(false)
    expect(await service.verify(token)).toBe(true)
    expect((await getSettings()).text).not.toContain(token)
  })
})

describe('/api/agent/access', () => {
  it('lists the current mode with production flags and the production stage', async () => {
    const { dev, prod, project } = await seed()
    await storage.accessLevels.set('environment', dev.id, 'non-production')
    await storage.pipelines.save({
      projectId: project.id,
      mainBranch: 'main',
      stages: [
        { environmentId: dev.id, envBranch: 'dev' },
        { environmentId: prod.id, envBranch: 'main' },
      ],
    })

    const body = await (await accessRoute.GET()).json()
    expect(body.environments).toEqual([
      { id: dev.id, label: 'Dev', orgType: 'sandbox', isProduction: false, level: 'non-production' },
      { id: prod.id, label: 'Prod', orgType: 'production', isProduction: true, level: 'off' },
    ])
    expect(body.projects).toEqual([{ id: project.id, label: 'App', level: 'off' }])
    expect(body.productionStages).toEqual([
      expect.objectContaining({ projectId: project.id, stageName: 'main', environmentLabel: 'Prod' }),
    ])
  })

  it('sets a level with PUT', async () => {
    const { dev, project } = await seed()
    const response = await put('environment', dev.id, { level: 'read-only' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ scope: 'environment', id: dev.id, level: 'read-only' })
    expect(await storage.accessLevels.get('environment', dev.id)).toBe('read-only')

    expect((await put('project', project.id, { level: 'off' })).status).toBe(200)
    expect(await storage.accessLevels.get('project', project.id)).toBe('off')
  })

  it('gives 404 for an unknown id, another mode, or an unknown scope', async () => {
    const { cliEnv, dev } = await seed()
    for (const [scope, id] of [
      ['environment', 'missing'],
      ['environment', cliEnv.id],
      ['project', dev.id],
      ['org', dev.id],
    ] as const) {
      const response = await put(scope, id, { level: 'read-only' })
      expect(response.status).toBe(404)
      expect((await response.json()).code).toBe('not_found')
    }
    expect(await storage.accessLevels.list()).toEqual([])
  })

  it('rejects an unknown level', async () => {
    const { dev } = await seed()
    const response = await put('environment', dev.id, { level: 'admin' })
    expect(response.status).toBe(400)
  })
})

describe('GET /api/agent/sessions', () => {
  it('lists sessions with a heartbeat in the last 30 seconds', async () => {
    const now = Date.now()
    const row = (sessionId: string, heartbeatAt: number): AgentSessionRow => ({
      sessionId,
      transport: 'stdio',
      clientName: 'kiro',
      clientVersion: '0.1',
      ownerId: 'owner',
      startedAt: new Date(now - 60_000).toISOString(),
      heartbeatAt,
    })
    await storage.agentSessions.upsert(row('live', now - 5_000))
    await storage.agentSessions.upsert(row('stale', now - 45_000))

    const body = await (await sessionsRoute.GET()).json()
    expect(body.sessions).toEqual([
      { id: 'live', transport: 'stdio', clientName: 'kiro', clientVersion: '0.1', startedAt: new Date(now - 60_000).toISOString() },
    ])
  })
})

describe('GET /api/agent/config', () => {
  const config = (query: string) => configRoute.GET(new Request(`${BASE}/api/agent/config?${query}`))

  it('returns the stdio snippet with the Web_App paths', async () => {
    const response = await config('client=cursor')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.client).toBe('cursor')
    const entry = JSON.parse(body.snippet).mcpServers.opendeploy
    expect(entry.command).toBe(process.execPath)
    expect(entry.args[0]).toMatch(/bin[\\/]opendeploy\.mjs$/)
    expect(entry.args[1]).toBe('mcp')
    expect(entry.env.OPENDEPLOY_ORG_SOURCE).toBe('sample')
    expect(body.filePath).toMatch(/mcp\.json$/)
    expect(Array.isArray(body.notes)).toBe(true)
  })

  it('returns an HTTP snippet with a placeholder, and refuses unsupported combinations', async () => {
    await settingsRoute.PATCH(patch({ httpEnabled: true }))
    const body = await (await config('client=kiro&transport=http')).json()
    expect(body.snippet).toContain('http://127.0.0.1:3000/mcp')
    expect(body.snippet).toContain('<OPENDEPLOY_MCP_TOKEN>')
    expect(body.snippet).not.toMatch(/odmcp_/)

    expect((await config('client=claude-desktop&transport=http')).status).toBe(400)
    expect((await config('client=nope')).status).toBe(400)
    expect((await config('client=kiro&transport=sse')).status).toBe(400)
  })
})

describe('GET /api/agent/activity', () => {
  const activity = (query = '') => activityRoute.GET(new Request(`${BASE}/api/agent/activity?${query}`))

  async function seedAudit() {
    await storage.agentAudit.append(audit({ at: '2026-03-01T10:00:00.000Z', toolName: 'list_environments' }))
    await storage.agentAudit.append(
      audit({ at: '2026-03-02T10:00:00.000Z', toolName: 'deploy', outcome: 'denied', clientName: 'cursor', deploymentId: 'dep-1' }),
    )
    await storage.agentAudit.append(audit({ at: '2026-03-03T10:00:00.000Z', toolName: 'deploy', deploymentId: 'dep-2' }))
  }

  it('lists newest first and pages with the cursor', async () => {
    await seedAudit()
    const first = await (await activity('limit=2')).json()
    expect(first.items.map((e: { at: string }) => e.at)).toEqual(['2026-03-03T10:00:00.000Z', '2026-03-02T10:00:00.000Z'])
    expect(first.nextCursor).not.toBeNull()
    const second = await (await activity(`limit=2&cursor=${first.nextCursor}`)).json()
    expect(second.items.map((e: { at: string }) => e.at)).toEqual(['2026-03-01T10:00:00.000Z'])
    expect(second.nextCursor).toBeNull()
  })

  it('filters by client, tool, outcome, related id, and date', async () => {
    await seedAudit()
    const ats = async (query: string) => ((await (await activity(query)).json()).items as { at: string }[]).map((e) => e.at)
    expect(await ats('client=cursor')).toEqual(['2026-03-02T10:00:00.000Z'])
    expect(await ats('tool=deploy')).toEqual(['2026-03-03T10:00:00.000Z', '2026-03-02T10:00:00.000Z'])
    expect(await ats('outcome=denied')).toEqual(['2026-03-02T10:00:00.000Z'])
    expect(await ats('relatedId=dep-2')).toEqual(['2026-03-03T10:00:00.000Z'])
    expect(await ats('since=2026-03-02&until=2026-03-02')).toEqual(['2026-03-02T10:00:00.000Z'])
    expect(await ats('since=2026-03-02T12:00:00Z')).toEqual(['2026-03-03T10:00:00.000Z'])
  })

  it('rejects a bad filter', async () => {
    for (const query of ['cursor=abc', 'outcome=maybe', 'limit=0', 'since=yesterday']) {
      const response = await activity(query)
      expect(response.status).toBe(400)
      expect((await response.json()).code).toBe('invalid_query')
    }
  })
})
