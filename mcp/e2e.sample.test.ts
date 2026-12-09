// End-to-end agent flow in sample mode (task 18.4; R7.4, R7.9, R8.7, R23.1, R23.3, R26.1-R26.3, R26.5, R28.4).
//
// One MCP session drives Dev -> QA (validate, deploy, wait for success) and
// Dev -> Production (validate with RunLocalTests, deploy -> awaiting_approval,
// the Local_User approves through the UI route, wait for success).
//
// `wait_for_job` sleeps on real timers while only `Date` is faked, so each wait
// is called after `advance` has moved the job to where the wait returns at once.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { SAMPLE_RUN_DURATION_MS } from '@/lib/salesforce/sample-gateway'

import { SAMPLE_INSTRUCTIONS_PREFIX } from './server'
import { createTestHarness, type Json, type TestHarness, type ToolAnswer } from './testing/harness'

vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))

const TIMEOUT = 120_000
/** Past the end of a simulated run, with margin for the monitor's poll steps. */
const RUN = SAMPLE_RUN_DURATION_MS + 5_000

describe('sample-mode end-to-end agent flow', () => {
  let h: TestHarness
  let calls = 0

  /** Calls a tool, counts the call, and fails with the answer when it was not ok. */
  async function call(name: string, args: Json = {}): Promise<Json> {
    calls += 1
    const answer: ToolAnswer = await h.callTool(name, args)
    expect(answer, `${name}: ${JSON.stringify(answer)}`).toMatchObject({ ok: true })
    return (answer as { value: Json }).value
  }

  async function pickChanges(): Promise<string[]> {
    const listed = await call('list_changes', { environment: 'Dev' })
    const ids = (listed.items as Json[]).filter((c) => c.kind !== 'deleted').slice(0, 2).map((c) => c.id as string)
    expect(ids.length).toBeGreaterThan(0)
    return ids
  }

  beforeAll(async () => {
    h = await createTestHarness({ mode: 'sample' })
  }, TIMEOUT)

  afterAll(async () => {
    await h?.dispose()
  }, TIMEOUT)

  it(
    'deploys Dev to QA, then Dev to Production through a UI approval, with no sf process and a full audit trail',
    async () => {
      // initialize: the instructions say sample data is in use (R26.5).
      expect(h.instructions()?.startsWith(SAMPLE_INSTRUCTIONS_PREFIX)).toBe(true)
      expect(h.instructions()).toMatch(/sample/i)

      const guide = await call('get_workflow_guide')
      expect(typeof guide.guide).toBe('string')
      expect((guide.guide as string).length).toBeGreaterThan(0)

      const { environments } = await call('list_environments')
      const prod = (environments as Json[]).find((e) => e.label === 'Production')
      expect(prod).toMatchObject({ label: 'Production', orgType: 'production' })
      expect((environments as Json[]).map((e) => e.label)).toEqual(expect.arrayContaining(['Dev', 'QA']))

      // --- Dev to QA ---------------------------------------------------------------
      const qa = await call('create_deployment', { name: 'E2E to QA', target: 'QA', source: { environment: 'Dev' } })
      const qaId = qa.deploymentId as string
      await call('select_changes', { deploymentId: qaId, changeIds: await pickChanges() })

      const qaValidation = await call('validate_deployment', { deploymentId: qaId })
      await h.advance(RUN)
      const qaValidated = await call('wait_for_job', { jobId: qaValidation.jobId, timeoutSeconds: 2 })
      expect(qaValidated).toMatchObject({ settled: true, reason: 'settled', job: { status: 'succeeded' } })

      const qaDeploy = await call('deploy', { deploymentId: qaId })
      expect(qaDeploy.approval).toBeNull()
      await h.advance(RUN)
      const qaDone = await call('wait_for_job', { jobId: qaDeploy.jobId, timeoutSeconds: 2 })
      expect(qaDone).toMatchObject({ settled: true, reason: 'settled', job: { status: 'succeeded' } })
      expect((await h.storage.deployments.get(qaId))?.status).toBe('succeeded')

      // --- Dev to Production ---------------------------------------------------------
      const pr = await call('create_deployment', { name: 'E2E to Production', target: 'Production', source: { environment: 'Dev' } })
      const prId = pr.deploymentId as string
      await call('select_changes', { deploymentId: prId, changeIds: await pickChanges() })

      const prValidation = await call('validate_deployment', { deploymentId: prId })
      expect(prValidation.testLevel).toBe('RunLocalTests')
      await h.advance(RUN)
      const prValidated = await call('wait_for_job', { jobId: prValidation.jobId, timeoutSeconds: 2 })
      expect(prValidated).toMatchObject({ settled: true, job: { status: 'succeeded' } })

      // R7.4: awaiting_approval with the request id, the job id, and the approval address.
      const prDeploy = await call('deploy', { deploymentId: prId })
      expect(prDeploy.status).toBe('awaiting_approval')
      const approval = prDeploy.approval as Json
      expect(approval.id).toEqual(expect.any(String))
      expect(approval.address).toEqual(expect.stringContaining(approval.id as string))
      expect(prDeploy.jobId).toEqual(expect.any(String))

      const waiting = await call('wait_for_job', { jobId: prDeploy.jobId, timeoutSeconds: 1 })
      expect(waiting).toMatchObject({ settled: false, reason: 'awaiting_approval', job: { status: 'awaiting_approval' } })

      // The Local_User approves in the UI with the typed label (R7.7, R7.9).
      const approved = await h.human.approve(approval.id as string, 'Production')
      expect(approved.status, JSON.stringify(approved.body)).toBe(200)
      await h.advance(RUN)
      const prDone = await call('wait_for_job', { jobId: prDeploy.jobId, timeoutSeconds: 2 })
      expect(prDone).toMatchObject({ settled: true, reason: 'settled', job: { status: 'succeeded' } })
      expect((await h.storage.deployments.get(prId))?.status).toBe('succeeded')

      // R26.3: no Salesforce_CLI process in sample mode.
      expect(h.spies.sf.calls).toEqual([])

      // R23.1: one tool entry per call, all from this session.
      const audit = (await h.storage.agentAudit.list({ limit: 500 })).items
      const toolEntries = audit.filter((e) => e.kind === 'tool')
      expect(toolEntries).toHaveLength(calls)
      expect(toolEntries.every((e) => e.sessionId === h.sessionId && e.outcome === 'ok')).toBe(true)

      // R23.3: the approval lifecycle (created by the agent, approved in the UI).
      const lifecycle = audit
        .filter((e) => e.kind === 'approval' && e.approvalId === approval.id)
        .sort((a, b) => a.id - b.id)
        .map((e) => ({ event: e.approvalEvent, channel: e.channel }))
      expect(lifecycle).toEqual([
        { event: 'created', channel: 'agent' },
        { event: 'approved', channel: 'ui' },
      ])

      // R8.7: no tool approves, rejects, or answers an Approval_Request.
      const { tools } = await h.listTools()
      expect(tools.length).toBeGreaterThan(0)
      for (const tool of tools) {
        expect(tool.name, tool.name).not.toMatch(/approve|reject/i)
      }
    },
    TIMEOUT,
  )
})
