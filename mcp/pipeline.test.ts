import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MemoryStorage } from '@/lib/storage/memory'
import type { AgentAccessLevel } from './access/levels'
import type { AuditEntry } from './audit'
import { createSessionLimiter } from './rate-limit'
import type { McpServices } from './services'
import { WaitAborted } from './jobs/service'
import { ABORTED_SUMMARY, type DispatchDeps, type DispatchExtra, dispatch, OutputSchemaViolation, type ToolCallResult } from './pipeline'
import { type AnyToolDefinition, defineTool, type ElicitationPort, type HandlerResult, type ToolContext } from './tool'

const SETTINGS_ADDRESS = 'http://127.0.0.1:3000/settings/agent'
const SFDX_URL = 'force://PlatformCLI::5Aep861secret@example.my.salesforce.com'

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const mutating = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

type Handler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<HandlerResult<Record<string, unknown>>>

const ok = (value: Record<string, unknown>): HandlerResult<Record<string, unknown>> => ({ ok: true, value })

function readTool(handler: Handler, extra: Partial<AnyToolDefinition> = {}): AnyToolDefinition {
  return defineTool({
    name: 'list_things',
    title: 'List things',
    description: 'Lists things. Changes nothing. Never starts an Approval_Request.',
    group: 'environment',
    category: 'read',
    needs: [],
    input: z.object({ env: z.string().optional(), count: z.number().int().optional() }),
    output: z.object({ count: z.number(), note: z.string().optional(), token: z.string().optional() }),
    annotations: readOnly,
    targets: (input) => (input.env ? [{ scope: 'environment', label: input.env }] : []),
    summarize: (out) => `Found ${out.count} things.`,
    handler: handler as AnyToolDefinition['handler'],
    ...extra,
  })
}

function writeTool(handler: Handler): AnyToolDefinition {
  return defineTool({
    name: 'make_thing',
    title: 'Make a thing',
    description: 'Creates a thing in the Local_Database. Never starts an Approval_Request.',
    group: 'deployment',
    category: 'write-local',
    needs: [],
    input: z.object({ env: z.string(), name: z.string() }),
    output: z.object({ id: z.string() }),
    annotations: mutating,
    targets: (input) => [{ scope: 'environment', label: input.env }],
    summarize: (out) => `Made ${out.id}.`,
    handler: handler as AnyToolDefinition['handler'],
  })
}

function metaTool(handler: Handler): AnyToolDefinition {
  return defineTool({
    name: 'get_workflow_guide',
    title: 'Workflow guide',
    description: 'Returns the Workflow_Guide. Changes nothing.',
    group: 'meta',
    category: 'meta',
    needs: [],
    input: z.object({}),
    output: z.object({ guide: z.string() }),
    annotations: readOnly,
    targets: () => [],
    summarize: (out) => out.guide,
    handler: handler as AnyToolDefinition['handler'],
  })
}

const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

let storage: MemoryStorage
let stderr: string[]
let clock: number
let extra: DispatchExtra
let deps: DispatchDeps
let devId: string

async function addEnv(label: string, level: AgentAccessLevel | null): Promise<string> {
  const env = await storage.environments.create({ username: `${label}@x`, alias: null, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
  if (level) await storage.accessLevels.set('environment', env.id, level)
  return env.id
}

async function audit(): Promise<AuditEntry[]> {
  return (await storage.agentAudit.list({ limit: 200 })).items
}

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true)
  return result.structuredContent as { errorCode: string; message: string; nextAction: string; details?: Record<string, unknown> }
}

beforeEach(async () => {
  storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  devId = await addEnv('Dev', 'full-with-approval')
  await addEnv('Hidden', 'off')
  stderr = []
  clock = Date.parse('2026-01-01T00:00:00Z')
  extra = {
    session: {
      id: 'session-1',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => clock }),
      elicit: noElicit,
    },
  }
  deps = {
    storage: () => storage,
    mode: () => 'sample',
    now: () => clock,
    services: () => ({ storage }) as unknown as McpServices,
    serviceAvailable: () => true,
    settingsAddress: () => SETTINGS_ADDRESS,
    outputCheck: 'throw',
    stderr: (line) => stderr.push(line),
  }
})

describe('dispatch: success envelope', () => {
  it('returns the summary as text and the value as structuredContent, and audits ok', async () => {
    const result = await dispatch(readTool(async () => ok({ count: 3 })), { env: 'Dev' }, extra, deps)
    expect(result).toEqual({ content: [{ type: 'text', text: 'Found 3 things.' }], structuredContent: { count: 3 } })
    const [entry] = await audit()
    expect(entry).toMatchObject({
      kind: 'tool',
      toolName: 'list_things',
      outcome: 'ok',
      errorCode: null,
      sessionId: 'session-1',
      transport: 'stdio',
      clientName: 'test-client',
      environmentIds: [devId],
      argumentsJson: '{"env":"Dev"}',
      summary: 'Found 3 things.',
    })
  })

  it('clips the summary to 500 characters', async () => {
    const tool = readTool(async () => ({ ok: true, value: { count: 1 }, summary: 'x'.repeat(2000) }))
    const result = await dispatch(tool, {}, extra, deps)
    expect(result.content[0].text.length).toBeLessThanOrEqual(500)
  })
})

describe('dispatch: stage 1, the access gate', () => {
  it('refuses a non-meta tool with agent_access_off and the settings address, before validation', async () => {
    await storage.agentSettings.set({ enabled: false })
    let ran = false
    const result = await dispatch(readTool(async () => ((ran = true), ok({ count: 0 }))), { bogus: 1 }, extra, deps)
    const error = errorOf(result)
    expect(error.errorCode).toBe('agent_access_off')
    expect(error.details).toEqual({ settingsAddress: SETTINGS_ADDRESS })
    expect(result.content[0].text).toContain(SETTINGS_ADDRESS)
    expect(ran).toBe(false)
    expect((await audit())[0]).toMatchObject({ outcome: 'denied', errorCode: 'agent_access_off' })
  })

  it('lets the meta tools answer, and reads the setting again on every call', async () => {
    await storage.agentSettings.set({ enabled: false })
    const guide = metaTool(async () => ok({ guide: 'Guide.' }))
    expect((await dispatch(guide, {}, extra, deps)).isError).toBeUndefined()

    const tool = readTool(async () => ok({ count: 1 }))
    expect(errorOf(await dispatch(tool, {}, extra, deps)).errorCode).toBe('agent_access_off')
    await storage.agentSettings.set({ enabled: true })
    expect((await dispatch(tool, {}, extra, deps)).isError).toBeUndefined()
  })
})

describe('dispatch: stage 2, validate', () => {
  it('refuses an unknown top-level field with invalid_input naming it', async () => {
    const error = errorOf(await dispatch(readTool(async () => ok({ count: 0 })), { bogus: 1 }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details?.fields).toEqual(['bogus'])
  })

  it('names every failing field, and runs before authorize', async () => {
    // `Nowhere` does not exist, but the type error is reported first.
    const error = errorOf(await dispatch(readTool(async () => ok({ count: 0 })), { env: 'Nowhere', count: 'x' }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details?.fields).toEqual(['count'])
    expect((await audit())[0]).toMatchObject({ outcome: 'denied', errorCode: 'invalid_input' })
  })

  it('refuses an idempotencyKey outside the pattern', async () => {
    const tool = writeTool(async () => ok({ id: 'd1' }))
    const error = errorOf(await dispatch(tool, { env: 'Dev', name: 'n', idempotencyKey: '' }, extra, deps))
    expect(error.details?.fields).toEqual(['idempotencyKey'])
  })
})

describe('dispatch: stage 2, crossCheck', () => {
  const pairTool = (handler: Handler) =>
    readTool(handler, {
      input: z.object({ env: z.string().optional(), count: z.number().int().optional(), other: z.string().optional() }),
      crossCheck: (input: { env?: string; other?: string }) =>
        (input.env === undefined) === (input.other === undefined) ? [{ path: ['env'], message: 'give exactly one of env or other' }] : [],
    })

  it('refuses a cross-field rule with invalid_input naming the field, before target lookup and the handler', async () => {
    let ran = false
    const tool = pairTool(async () => ((ran = true), ok({ count: 0 })))
    // `Nowhere` is unknown, but the cross-field rule is reported first.
    const error = errorOf(await dispatch(tool, { env: 'Nowhere', other: 'x' }, extra, deps))
    expect(error.errorCode).toBe('invalid_input')
    expect(error.details?.fields).toEqual(['env'])
    expect(ran).toBe(false)
    const [entry] = await audit()
    expect(entry).toMatchObject({ outcome: 'denied', errorCode: 'invalid_input' })
  })

  it('runs only after the schema parse succeeds, and lets a valid call through', async () => {
    const tool = pairTool(async () => ok({ count: 1 }))
    const schemaError = errorOf(await dispatch(tool, { count: 'x' }, extra, deps))
    expect(schemaError.details?.fields).toEqual(['count'])
    expect((await dispatch(tool, { env: 'Dev' }, extra, deps)).isError).toBeUndefined()
  })
})

describe('dispatch: stage 3, authorize', () => {
  it('answers not_available for a missing service area without running the handler', async () => {
    let ran = false
    const tool = readTool(async () => ((ran = true), ok({ count: 0 })), { needs: ['git'] })
    const error = errorOf(await dispatch(tool, {}, extra, { ...deps, serviceAvailable: (area) => area !== 'git' }))
    expect(error.errorCode).toBe('not_available')
    expect(ran).toBe(false)
  })

  it('lists the visible labels for an unknown label, and answers a hidden label the same way', async () => {
    const tool = readTool(async () => ok({ count: 0 }))
    const unknown = errorOf(await dispatch(tool, { env: 'Nowhere' }, extra, deps))
    expect(unknown.errorCode).toBe('not_found')
    expect(unknown.details?.validLabels).toEqual(['Dev'])
    expect(unknown.message).toBe('Environment "Nowhere" was not found. Valid labels: Dev.')

    const hidden = errorOf(await dispatch(tool, { env: 'Hidden' }, extra, deps))
    expect(hidden.errorCode).toBe('not_found')
    expect(hidden.message).toBe('Environment "Hidden" was not found. Valid labels: Dev.')
  })

  it('reads levels on every call: permission_denied after the level drops', async () => {
    const tool = writeTool(async () => ok({ id: 'd1' }))
    expect((await dispatch(tool, { env: 'Dev', name: 'a' }, extra, deps)).isError).toBeUndefined()
    await storage.accessLevels.set('environment', devId, 'read-only')
    const error = errorOf(await dispatch(tool, { env: 'Dev', name: 'b' }, extra, deps))
    expect(error.errorCode).toBe('permission_denied')
    expect(error.details).toMatchObject({ label: 'Dev', level: 'read-only' })
    expect((await audit())[0]).toMatchObject({ outcome: 'denied', errorCode: 'permission_denied', category: 'write-local' })
  })
})

describe('dispatch: stage 4, rate limit', () => {
  it('refuses a fifth concurrent call, and frees slots when calls finish', async () => {
    const gates: (() => void)[] = []
    const tool = readTool(() => new Promise((resolve) => gates.push(() => resolve(ok({ count: 1 })))))
    const running = [1, 2, 3, 4].map(() => dispatch(tool, {}, extra, deps))
    await new Promise((r) => setTimeout(r, 10))
    expect(gates).toHaveLength(4)

    const refused = errorOf(await dispatch(tool, {}, extra, deps))
    expect(refused.errorCode).toBe('rate_limited')
    expect(refused.details).toMatchObject({ retryAfterSeconds: 1, limit: 'calls' })

    // Authorize runs before the limiter: a denied call is not reported as rate_limited.
    expect(errorOf(await dispatch(tool, { env: 'Nowhere' }, extra, deps)).errorCode).toBe('not_found')

    for (const open of gates) open()
    await Promise.all(running)
    const quick = readTool(async () => ok({ count: 2 }))
    expect((await dispatch(quick, {}, extra, deps)).isError).toBeUndefined()
  })

  it('runs before idempotency, so a refused call leaves no key behind', async () => {
    for (let i = 0; i < 30; i += 1) {
      expect((await dispatch(writeTool(async () => ok({ id: `d${i}` })), { env: 'Dev', name: `n${i}` }, extra, deps)).isError).toBeUndefined()
    }
    const error = errorOf(await dispatch(writeTool(async () => ok({ id: 'x' })), { env: 'Dev', name: 'x', idempotencyKey: 'k-late' }, extra, deps))
    expect(error.errorCode).toBe('rate_limited')
    expect(error.details?.limit).toBe('mutations')
    expect(await storage.idempotency.get('k-late')).toBeNull()
  })
})

describe('dispatch: stage 5, idempotency', () => {
  it('replays a repeated key without running the handler, audited as replayed', async () => {
    let runs = 0
    const tool = writeTool(async () => ({ ok: true, value: { id: `d${++runs}` }, related: { deploymentId: `d${runs}` } }))
    const args = { env: 'Dev', name: 'n', idempotencyKey: 'key-1' }
    const first = await dispatch(tool, args, extra, deps)
    const second = await dispatch(tool, args, extra, deps)
    expect(runs).toBe(1)
    expect(second).toEqual(first)
    const entries = await audit()
    expect(entries.map((e) => e.outcome)).toEqual(['replayed', 'ok'])
    expect(entries[0].deploymentId).toBe('d1')
  })

  it('refuses a reused key with other arguments', async () => {
    const tool = writeTool(async () => ok({ id: 'd1' }))
    await dispatch(tool, { env: 'Dev', name: 'a', idempotencyKey: 'key-2' }, extra, deps)
    const error = errorOf(await dispatch(tool, { env: 'Dev', name: 'b', idempotencyKey: 'key-2' }, extra, deps))
    expect(error.errorCode).toBe('idempotency_conflict')
    expect((await audit())[0]).toMatchObject({ outcome: 'denied', errorCode: 'idempotency_conflict' })
  })
})

describe('dispatch: stage 6, the handler', () => {
  it('maps a thrown error to a redacted internal_error, frees the slot, and keeps serving', async () => {
    const boom = readTool(async () => {
      throw new Error(`exploded near ${SFDX_URL}`)
    })
    for (let i = 0; i < 6; i += 1) {
      const error = errorOf(await dispatch(boom, {}, extra, deps))
      expect(error.errorCode).toBe('internal_error')
      expect(error.message).not.toContain('5Aep861secret')
    }
    // Six throws on a limit of four: every slot was released.
    expect((await dispatch(readTool(async () => ok({ count: 1 })), {}, extra, deps)).isError).toBeUndefined()
    const entries = await audit()
    expect(entries).toHaveLength(7)
    expect(entries.slice(1).every((e) => e.outcome === 'error' && e.errorCode === 'internal_error')).toBe(true)
  })

  it('treats WaitAborted as a client abort: no stderr stack, audited as error with no Error_Code', async () => {
    const tool = readTool(async () => {
      throw new WaitAborted()
    })
    const result = await dispatch(tool, {}, extra, deps)
    expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: 'internal_error' } })
    expect(result.content[0].text).toContain('aborted by the client')
    expect(stderr).toEqual([])
    const [entry] = await audit()
    expect(entry).toMatchObject({ outcome: 'error', errorCode: null, summary: ABORTED_SUMMARY })
  })

  it('treats any throw after the request signal aborted as a client abort, and frees the slot', async () => {
    for (let i = 0; i < 5; i += 1) {
      const controller = new AbortController()
      const tool = readTool(async () => {
        controller.abort()
        throw new Error('socket closed')
      })
      expect((await dispatch(tool, {}, { ...extra, signal: controller.signal }, deps)).isError).toBe(true)
    }
    expect(stderr).toEqual([])
    expect((await dispatch(readTool(async () => ok({ count: 1 })), {}, extra, deps)).isError).toBeUndefined()
    const entries = await audit()
    expect(entries.filter((e) => e.summary === ABORTED_SUMMARY && e.errorCode === null && e.outcome === 'error')).toHaveLength(5)
  })

  it('maps a returned failure through toToolError and copies related ids to the audit entry', async () => {
    const tool = writeTool(async () => ({
      ok: false,
      failure: { from: 'idempotency', kind: 'conflict', key: 'x' },
      related: { deploymentId: 'dep-9' },
    }))
    const error = errorOf(await dispatch(tool, { env: 'Dev', name: 'n' }, extra, deps))
    expect(error.errorCode).toBe('idempotency_conflict')
    expect((await audit())[0]).toMatchObject({ outcome: 'error', deploymentId: 'dep-9' })
  })

  it('passes the session, a clock, and the services to the handler', async () => {
    let seen: ToolContext | null = null
    await dispatch(readTool(async (_input, ctx) => ((seen = ctx), ok({ count: 0 }))), {}, extra, deps)
    expect(seen!.session).toEqual({ id: 'session-1', transport: 'stdio', client: { name: 'test-client', version: '1.0.0' }, capabilities: undefined })
    expect(seen!.now().getTime()).toBe(clock)
    expect(seen!.services.storage).toBe(storage)
  })

  it('sends redacted, increasing progress notifications only with a progress token', async () => {
    const sent: { progress: number; message?: string }[] = []
    const tool = readTool(async (_input, ctx) => {
      ctx.progress({ step: `retrieving ${SFDX_URL}`, done: 0, total: 2 })
      ctx.progress({ step: 'deploying', done: 2, total: 2 })
      return ok({ count: 0 })
    })
    await dispatch(tool, {}, { ...extra, sendNotification: (n) => void sent.push(n.params) }, deps)
    expect(sent).toEqual([])
    await dispatch(tool, {}, { ...extra, progressToken: 't', sendNotification: (n) => void sent.push(n.params) }, deps)
    expect(sent.map((p) => p.progress)).toEqual([1, 2])
    expect(sent[0].message).not.toContain('5Aep861secret')
  })
})

describe('dispatch: stages 7 and 8, redact then cap', () => {
  it('redacts the summary and structuredContent, before the cap measures the result', async () => {
    const tool = readTool(async () => ({
      ok: true,
      // 100 KB under a secret key: redacted first, so the cap has nothing to cut.
      value: { count: 1, token: 'a'.repeat(100_000), note: `login at ${SFDX_URL}` },
      summary: `Used ${SFDX_URL}`,
    }))
    const result = await dispatch(tool, {}, extra, deps)
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent.token).toBe('[redacted]')
    expect(result.structuredContent.note).not.toContain('5Aep861secret')
    expect(result.structuredContent).not.toHaveProperty('truncated')
    expect(result.content[0].text).not.toContain('5Aep861secret')
  })

  it('answers result_too_large when the cap cannot fit the result', async () => {
    // 20,000 numbers: no string to shorten and not a page, so nothing fits.
    const tool = readTool(async () => ok({ count: 1, more: Array.from({ length: 20_000 }, (_, i) => i) }), {
      output: z.object({ count: z.number(), more: z.array(z.number()) }),
    })
    const error = errorOf(await dispatch(tool, {}, extra, deps))
    expect(error.errorCode).toBe('result_too_large')
    expect((await audit())[0]).toMatchObject({ outcome: 'error', errorCode: 'result_too_large' })
  })

  it('throws on an output schema violation in tests, and still audits and frees the slot', async () => {
    const bad = readTool(async () => ok({ count: 'three' }))
    for (let i = 0; i < 5; i += 1) {
      await expect(dispatch(bad, {}, extra, deps)).rejects.toBeInstanceOf(OutputSchemaViolation)
    }
    expect((await dispatch(readTool(async () => ok({ count: 1 })), {}, extra, deps)).isError).toBeUndefined()
    expect((await audit()).slice(1).every((e) => e.outcome === 'error')).toBe(true)
  })

  it('logs an output schema violation to stderr in production mode and returns the result', async () => {
    const bad = readTool(async () => ok({ count: 'three' }))
    const result = await dispatch(bad, {}, extra, { ...deps, outputCheck: 'log' })
    expect(result.structuredContent).toEqual({ count: 'three' })
    expect(stderr.some((line) => line.includes('does not match its output schema'))).toBe(true)
  })
})

describe('dispatch: stage 9, audit', () => {
  it('records exactly one entry per call on every path, with redacted arguments', async () => {
    await dispatch(readTool(async () => ok({ count: 1 })), { env: SFDX_URL }, extra, deps)
    const [entry] = await audit()
    expect(await audit()).toHaveLength(1)
    expect(entry.argumentsJson).not.toContain('5Aep861secret')
  })

  it('never lets a failing audit write change the result', async () => {
    const failing = { append: () => Promise.reject(new Error('disk full')) }
    const result = await dispatch(readTool(async () => ok({ count: 1 })), {}, extra, { ...deps, audit: failing })
    expect(result.isError).toBeUndefined()
    expect(stderr.some((line) => line.includes('audit failed'))).toBe(true)
  })
})
