// Feature: mcp-server, Property 55: The activity feed returns exactly the
// matching entries, newest first.
// **Validates: Requirements 25.5, 25.6, 25.7**
//
// Random audit entries (clients, tools, outcomes, kinds, times spread over a
// few UTC days with many on day edges, related ids spread over the six related
// columns) are appended to a MemoryStorage or a SqliteStorage. A random filter
// is sent to GET /api/agent/activity and every page is followed with random
// limits. The concatenated pages must equal an independent oracle (same
// filter rules, newest first by id), with no duplicates, every page within its
// limit, and a cursor only after a full page. Invalid filters give 400
// invalid_query.
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'

import { openAgentBackend, type AgentBackendName } from '@/lib/storage/agent-contract-harness'
import { getStorage, resetStorageForTests, setStorageForTests } from '@/lib/storage'
import type { AuditEntry, AuditOutcome, NewAuditEntry } from '@/mcp/audit'

import { GET } from './activity/route'

const BASE = 'http://127.0.0.1:3000/api/agent/activity'
const DEFAULT_LIMIT = 50

const DAYS = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'] as const
const CLIENTS = ['claude-code', 'cursor', 'codex'] as const
const TOOLS = ['list_environments', 'run_deployment', 'promote'] as const
const OUTCOMES: readonly AuditOutcome[] = ['ok', 'error', 'denied', 'replayed']
const RELATED_IDS = ['r1', 'r2', 'r3', 'AP0001'] as const
const RELATED_COLUMNS = ['deploymentId', 'promotionId', 'pipelineRunId', 'storyId', 'approvalId', 'jobId'] as const

const DAY_MS = 86_400_000
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`)

afterEach(() => {
  resetStorageForTests()
})

// --- Generators -------------------------------------------------------------------

/** A time in one of DAYS, often exactly on the first or last millisecond. */
const timeArb = fc
  .tuple(
    fc.constantFrom(...DAYS),
    fc.oneof(fc.constant(0), fc.constant(DAY_MS - 1), fc.integer({ min: 0, max: DAY_MS - 1 })),
  )
  .map(([day, offset]) => new Date(dayStart(day) + offset).toISOString())

const entryArb = fc
  .record({
    kind: fc.constantFrom('tool' as const, 'approval' as const),
    at: timeArb,
    clientName: fc.option(fc.constantFrom(...CLIENTS), { nil: null }),
    toolName: fc.option(fc.constantFrom(...TOOLS), { nil: null }),
    outcome: fc.constantFrom(...OUTCOMES),
    related: fc.array(fc.tuple(fc.constantFrom(...RELATED_COLUMNS), fc.constantFrom(...RELATED_IDS)), {
      maxLength: 3,
    }),
  })
  .map(({ related, ...rest }): NewAuditEntry => {
    const entry: NewAuditEntry = {
      ...rest,
      transport: 'stdio',
      sessionId: 's1',
      clientVersion: '1.0.0',
      category: 'read',
      approvalEvent: rest.kind === 'approval' ? 'created' : null,
      channel: rest.kind === 'approval' ? 'agent' : null,
      errorCode: null,
      argumentsJson: '{}',
      argumentsTruncated: false,
      durationMs: 1,
      environmentIds: [],
      projectId: null,
      deploymentId: null,
      promotionId: null,
      pipelineRunId: null,
      storyId: null,
      approvalId: null,
      jobId: null,
      summary: 'entry',
    }
    for (const [column, id] of related) entry[column] = id
    return entry
  })

/** A date bound: a plain date, or an exact instant (often equal to an entry's time). */
const boundArb = (times: string[]) =>
  fc.oneof(
    fc.constantFrom(...DAYS),
    times.length > 0 ? fc.constantFrom(...times) : timeArb,
    timeArb,
  )

type Filter = {
  client?: string
  tool?: string
  outcome?: AuditOutcome
  kind?: 'tool' | 'approval'
  since?: string
  until?: string
  relatedId?: string
}

const filterArb = (times: string[]): fc.Arbitrary<Filter> =>
  fc.record(
    {
      client: fc.constantFrom(...CLIENTS, 'unknown-client'),
      tool: fc.constantFrom(...TOOLS, 'unknown_tool'),
      outcome: fc.constantFrom(...OUTCOMES),
      kind: fc.constantFrom('tool' as const, 'approval' as const),
      since: boundArb(times),
      until: boundArb(times),
      relatedId: fc.constantFrom(...RELATED_IDS, 'missing'),
    },
    { requiredKeys: [] },
  )

/** undefined means "send no limit" (the default of 50 applies). */
const limitArb = fc.oneof(fc.integer({ min: 1, max: 6 }), fc.constant(200), fc.constant(undefined))

// --- Oracle -------------------------------------------------------------------------

const isDateOnly = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)

function matches(entry: AuditEntry, filter: Filter): boolean {
  const ms = Date.parse(entry.at)
  if (filter.client !== undefined && entry.clientName !== filter.client) return false
  if (filter.tool !== undefined && entry.toolName !== filter.tool) return false
  if (filter.outcome !== undefined && entry.outcome !== filter.outcome) return false
  if (filter.kind !== undefined && entry.kind !== filter.kind) return false
  if (filter.since !== undefined) {
    const from = isDateOnly(filter.since) ? dayStart(filter.since) : Date.parse(filter.since)
    if (ms < from) return false
  }
  if (filter.until !== undefined) {
    // A plain date covers the whole UTC day.
    if (isDateOnly(filter.until) ? ms >= dayStart(filter.until) + DAY_MS : ms > Date.parse(filter.until)) return false
  }
  if (filter.relatedId !== undefined && !RELATED_COLUMNS.some((column) => entry[column] === filter.relatedId)) {
    return false
  }
  return true
}

// --- Driver -------------------------------------------------------------------------

function url(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, String(value))
  return `${BASE}?${search.toString()}`
}

async function call(params: Record<string, string | number | undefined>) {
  const response = await GET(new Request(url(params)))
  return { status: response.status, body: await response.json() }
}

async function withBackend<T>(name: AgentBackendName, fn: () => Promise<T>): Promise<T> {
  const backend = openAgentBackend(name)
  setStorageForTests(backend.storage)
  try {
    return await fn()
  } finally {
    resetStorageForTests()
    backend.dispose()
  }
}

const scenarioArb = fc.array(entryArb, { maxLength: 30 }).chain((entries) =>
  fc.record({
    entries: fc.constant(entries),
    filter: filterArb(entries.map((e) => e.at)),
    limits: fc.array(limitArb, { minLength: 1, maxLength: 40 }),
  }),
)

describe('Property 55: the activity feed returns exactly the matching entries, newest first', () => {
  for (const backendName of ['MemoryStorage', 'SqliteStorage'] as const) {
    it(`pages through exactly the oracle's matches on ${backendName}`, async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async ({ entries, filter, limits }) => {
          await withBackend(backendName, async () => {
            const stored: AuditEntry[] = []
            for (const entry of entries) stored.push(await getStorage().agentAudit.append(entry))
            const expected = stored.filter((e) => matches(e, filter)).sort((a, b) => b.id - a.id)

            const seen: AuditEntry[] = []
            let cursor: string | undefined
            for (let page = 0; page <= stored.length + 1; page++) {
              const limit = limits[page % limits.length]
              const { status, body } = await call({ ...filter, cursor, limit })
              expect(status).toBe(200)
              const effective = limit ?? DEFAULT_LIMIT
              expect(body.items.length).toBeLessThanOrEqual(effective)
              seen.push(...body.items)
              if (body.nextCursor === null) {
                cursor = undefined
                break
              }
              // A cursor only follows a full page, and it moves strictly down.
              expect(body.items.length).toBe(effective)
              expect(body.nextCursor).toBe(String(body.items[body.items.length - 1].id))
              cursor = body.nextCursor
            }
            expect(cursor).toBeUndefined()

            const ids = seen.map((e) => e.id)
            expect(new Set(ids).size).toBe(ids.length)
            expect(seen).toEqual(expected)
          })
        }),
        { numRuns: 100 },
      )
    }, 120_000)
  }

  it('rejects invalid filters with 400 invalid_query', async () => {
    const invalidArb = fc.constantFrom<Record<string, string>>(
      { outcome: 'success' },
      { kind: 'tools' },
      { cursor: 'abc' },
      { cursor: '-1' },
      { cursor: '1.5' },
      { cursor: '1234567890123456' },
      { limit: '0' },
      { limit: '201' },
      { limit: '1.5' },
      { limit: 'ten' },
      { since: 'yesterday' },
      { until: '2026-13-45' },
      { since: '2026-02-30T25:00:00Z' },
      { client: 'x'.repeat(501) },
      { relatedId: ' ' },
    )
    await withBackend('MemoryStorage', async () => {
      await fc.assert(
        fc.asyncProperty(invalidArb, filterArb([]), async (invalid, valid) => {
          const { status, body } = await call({ ...valid, ...invalid })
          expect(status).toBe(400)
          expect(body.code).toBe('invalid_query')
        }),
        { numRuns: 100 },
      )
    })
  })
})
