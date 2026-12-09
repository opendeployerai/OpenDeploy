// Feature: mcp-server, Property 31: A tool whose service area is unavailable answers `not_available` without running
//
// **Validates: Requirements 17.5**
//
// For any tool with a non-empty `needs` list and any availability map in
// which at least one of those areas is unavailable, the call returns
// `not_available` and the handler is not invoked; for a tool whose areas are
// all available, the call reaches the handler.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ToolCategory } from './access/levels'
import { type DispatchExtra, dispatch } from './pipeline'
import { createSessionLimiter } from './rate-limit'
import type { McpServices } from './services'
import { type AnyToolDefinition, defineTool, type ElicitationPort, SERVICE_AREAS, type ServiceArea } from './tool'

const CATEGORIES: readonly ToolCategory[] = [
  'meta',
  'read',
  'write-local',
  'write-remote',
  'org-nonprod-write',
  'org-prod-validate',
  'org-prod-write',
]

const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type Scenario = {
  needs: ServiceArea[]
  availability: Record<ServiceArea, boolean>
  category: ToolCategory
  readOnly: boolean
  idempotencyKey: string | null
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  needs: fc.subarray([...SERVICE_AREAS], { minLength: 0 }).chain((areas) => fc.shuffledSubarray(areas, { minLength: areas.length })),
  availability: fc.record({ projects: fc.boolean(), git: fc.boolean(), pipeline: fc.boolean() }),
  category: fc.constantFrom(...CATEGORIES),
  readOnly: fc.boolean(),
  idempotencyKey: fc.option(fc.stringMatching(/^[\x20-\x7E]{1,40}$/), { nil: null }),
})

function fakeTool(s: Scenario, onRun: () => void): AnyToolDefinition {
  return defineTool({
    name: 'fake_area_tool',
    title: 'Fake area tool',
    description: 'A generated tool for the service-area property. Never starts an Approval_Request.',
    group: 'project',
    category: s.category,
    needs: s.needs,
    input: z.object({ env: z.string() }),
    output: z.object({ ran: z.boolean() }),
    annotations: s.readOnly
      ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    targets: (input) => [{ scope: 'environment', label: input.env }],
    summarize: () => 'Ran.',
    handler: (async () => {
      onRun()
      return { ok: true, value: { ran: true } }
    }) as AnyToolDefinition['handler'],
  })
}

describe('Property 31: unavailable service areas answer not_available without running', () => {
  it('refuses before the handler when a needed area is missing, and runs otherwise', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        const storage = new MemoryStorage()
        await storage.agentSettings.set({ enabled: true })
        const env = await storage.environments.create({
          username: 'dev@x',
          alias: null,
          label: 'Dev',
          orgType: 'sandbox',
          instanceUrl: null,
          mode: 'sample',
        })
        await storage.accessLevels.set('environment', env.id, 'full-with-approval')

        const clock = Date.parse('2026-01-01T00:00:00Z')
        const extra: DispatchExtra = {
          session: {
            id: 'session-1',
            transport: 'stdio',
            client: { name: 'test-client', version: '1.0.0' },
            capabilities: undefined,
            limiter: createSessionLimiter({ now: () => clock }),
            elicit: noElicit,
          },
        }
        let calls = 0
        const tool = fakeTool(s, () => calls++)
        const args: Record<string, unknown> = { env: 'Dev' }
        const useKey = !s.readOnly && s.idempotencyKey !== null
        if (useKey) args.idempotencyKey = s.idempotencyKey

        const result = await dispatch(tool, args, extra, {
          storage: () => storage,
          mode: () => 'sample',
          now: () => clock,
          services: () => ({ storage }) as unknown as McpServices,
          serviceAvailable: (area) => s.availability[area],
          settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
          outputCheck: 'throw',
          stderr: () => {},
        })

        const missing = s.needs.filter((area) => !s.availability[area])
        const entries = (await storage.agentAudit.list({ limit: 200 })).items

        if (missing.length > 0) {
          expect(result.isError).toBe(true)
          const error = result.structuredContent as { errorCode: string; details?: { area?: ServiceArea } }
          expect(error.errorCode).toBe('not_available')
          expect(missing).toContain(error.details?.area)
          expect(calls).toBe(0)
          if (useKey) expect(await storage.idempotency.get(s.idempotencyKey as string)).toBeNull()
          expect(entries).toHaveLength(1)
          expect(entries[0]).toMatchObject({ toolName: 'fake_area_tool', outcome: 'denied', errorCode: 'not_available' })
        } else {
          expect(result.isError).toBeUndefined()
          expect(result.structuredContent).toEqual({ ran: true })
          expect(calls).toBe(1)
          expect(entries).toHaveLength(1)
          expect(entries[0]).toMatchObject({ toolName: 'fake_area_tool', outcome: 'ok' })
        }
      }),
      { numRuns: 150 },
    )
  })
})
