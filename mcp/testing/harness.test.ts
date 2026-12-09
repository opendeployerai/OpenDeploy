// Smoke test of the MCP test harness (task 18.1; R28.1, R28.8).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { SAMPLE_RUN_DURATION_MS } from '@/lib/salesforce/sample-gateway'

import { SAMPLE_INSTRUCTIONS_PREFIX } from '../server'
import { TOOL_CATALOG } from '../tools/index'
import { createHttpHarness, createTestHarness, HARNESS_START, type HttpHarness, type Json, type TestHarness } from './harness'

vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))

const TIMEOUT = 300_000

describe('createTestHarness', () => {
  let h: TestHarness

  beforeAll(async () => {
    h = await createTestHarness({ mode: 'sample' })
  }, TIMEOUT)

  afterAll(async () => {
    await h?.dispose()
  }, TIMEOUT)

  it('initializes in sample mode on the fake clock with the runner spies installed', () => {
    expect(h.instructions()?.startsWith(SAMPLE_INSTRUCTIONS_PREFIX)).toBe(true)
    expect(h.now()).toBe(HARNESS_START)
    expect(Date.now()).toBe(HARNESS_START)
    expect(h.spies.sf.installed).toBe(true)
    expect(h.spies.git.installed).toBe(true)
  })

  it('lists the catalog, calls a tool, reads a resource, and gets a prompt', async () => {
    const { tools } = await h.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(TOOL_CATALOG.map((t) => t.name).sort())

    const envs = await h.callTool('list_environments')
    expect(envs.ok).toBe(true)
    expect((envs as { value: Json }).value.environments.map((e: Json) => e.label)).toEqual(
      expect.arrayContaining(['Dev', 'QA', 'UAT', 'Production']),
    )

    const created = await h.callTool('create_deployment', { name: 'Harness', target: 'QA', source: { environment: 'Dev' } })
    expect(created, JSON.stringify(created)).toMatchObject({ ok: true })
    const deploymentId = (created as { value: Json }).value.deploymentId as string
    const resource = await h.readResource(`opendeploy://deployments/${deploymentId}`)
    expect(resource.contents.length).toBeGreaterThan(0)

    const prompt = await h.getPrompt('get_started')
    expect(prompt.messages.length).toBeGreaterThan(0)
  })

  it(
    'runs a validation to its end with advance, and approves a production deploy through the UI route',
    async () => {
      const created = await h.callTool('create_deployment', { name: 'To prod', target: 'Production', source: { environment: 'Dev' } })
      expect(created, JSON.stringify(created)).toMatchObject({ ok: true })
      const deploymentId = (created as { value: Json }).value.deploymentId as string
      const changes = await h.callTool('list_changes', { environment: 'Dev' })
      const changeIds = ((changes as { value: Json }).value.items as Json[])
        .filter((c) => c.kind !== 'deleted')
        .slice(0, 2)
        .map((c) => c.id as string)
      expect(await h.callTool('select_changes', { deploymentId, changeIds })).toMatchObject({ ok: true })

      const validation = await h.callTool('validate_deployment', { deploymentId })
      expect(validation, JSON.stringify(validation)).toMatchObject({ ok: true })
      expect((validation as { value: Json }).value.jobId).toBe('job_aaaaaaaaaaab')
      await h.advance(SAMPLE_RUN_DURATION_MS + 5_000)
      expect((await h.storage.deployments.get(deploymentId))?.validation.status).toBe('succeeded')

      const deployed = await h.callTool('deploy', { deploymentId })
      expect(deployed, JSON.stringify(deployed)).toMatchObject({ ok: true, value: { status: 'awaiting_approval' } })
      const approvalId = (deployed as { value: Json }).value.approval.id as string

      const approved = await h.human.approve(approvalId, 'Production')
      expect(approved.status, JSON.stringify(approved.body)).toBe(200)
      expect(approved.body.approval).toMatchObject({ id: approvalId, status: 'consumed' })

      await h.advance(SAMPLE_RUN_DURATION_MS + 5_000)
      expect((await h.storage.deployments.get(deploymentId))?.status).toBe('succeeded')
      expect(h.spies.sf.calls).toEqual([])
    },
    TIMEOUT,
  )

  it('rejects through the UI route', async () => {
    expect((await h.human.reject('AP9999')).status).toBe(404)
  })
})

describe('createHttpHarness', () => {
  let http: HttpHarness

  beforeAll(async () => {
    http = await createHttpHarness()
  }, TIMEOUT)

  afterAll(async () => {
    await http?.dispose()
  }, TIMEOUT)

  it('initializes a session over POST and ends it with DELETE', async () => {
    const { response, sessionId } = await http.initialize()
    expect(response.status).toBe(200)
    expect(sessionId).toBe('http-session-1')

    const deleted = await http.deleteSession(sessionId!)
    expect(deleted.status).toBe(200)
  })

  it('refuses a missing token with 401', async () => {
    expect((await http.send({ token: null })).status).toBe(401)
  })
})
