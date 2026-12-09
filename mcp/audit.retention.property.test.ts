// Property 46: The retention sweep removes exactly the expired entries.
// **Validates: Requirements 23.6**
//
// Random rows are placed around each step's cutoff (with the ±1 ms boundaries
// drawn often), the sweep runs, and the rows left behind are compared with an
// oracle: a row is gone exactly when it meets its step's rule, every other row
// remains, and pending approvals are never removed. A second run at the same
// time removes nothing. Runs on MemoryStorage and SqliteStorage.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ApprovalStatus } from './approvals/service'
import type { AgentJobStoredStatus } from './jobs/service'
import {
  AGENT_BACKEND_NAMES,
  approvalInput,
  auditEntry,
  jobInput,
  openAgentBackend,
  sessionRow,
  type AgentBackendName,
} from '@/lib/storage/agent-contract-harness'
import { TERMINAL_APPROVAL_STATUSES } from '@/lib/storage/agent-rules'
import { AGENT_SESSION_STALE_MS, AuditRetentionSweep, CHANGE_FEED_RETENTION_MS, DAY_MS, type RetentionStep } from './audit'
import { IDEMPOTENCY_TTL_MS } from './idempotency'

const BASE_NOW = Date.parse('2040-01-01T00:00:00.000Z')
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER

const iso = (ms: number) => new Date(ms).toISOString()

/** An offset from a cutoff, with the boundaries -1, 0, and +1 ms drawn often. */
const delta = (span: number) => fc.oneof(fc.constantFrom(-1, 0, 1), fc.integer({ min: -span, max: span }))

const APPROVAL_STATUSES: ApprovalStatus[] = ['pending', 'approved', ...TERMINAL_APPROVAL_STATUSES]
const JOB_STATUSES: AgentJobStoredStatus[] = ['running', 'succeeded', 'failed', 'canceled']

const scenario = fc.record({
  days: fc.integer({ min: 1, max: 3650 }),
  nowOffset: fc.integer({ min: 0, max: 365 * DAY_MS }),
  audit: fc.array(delta(3 * DAY_MS), { maxLength: 6 }),
  jobs: fc.array(
    fc.record({ delta: delta(3 * DAY_MS), status: fc.constantFrom(...JOB_STATUSES), finished: fc.boolean() }),
    { maxLength: 6 },
  ),
  approvals: fc.array(fc.record({ delta: delta(3 * DAY_MS), status: fc.constantFrom(...APPROVAL_STATUSES) }), {
    maxLength: 6,
  }),
  origins: fc.array(fc.record({ delta: delta(3 * DAY_MS), exists: fc.boolean() }), { maxLength: 6 }),
  idempotency: fc.array(delta(3_600_000), { maxLength: 6 }),
  sessions: fc.array(delta(60_000), { maxLength: 6 }),
  /** Time of the checkpoint sweep, relative to `now - 7 days`. */
  feedDelta: delta(3 * DAY_MS),
  /** Jobs written again after the checkpoint, by index. */
  touchedAfter: fc.array(fc.nat({ max: 5 }), { maxLength: 4 }),
})

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never

async function check(name: AgentBackendName, s: Scenario): Promise<void> {
  const now = BASE_NOW + s.nowOffset
  const cutoff = now - s.days * DAY_MS
  const backend = openAgentBackend(name, now)
  const { storage, clock } = backend
  try {
    await storage.agentSettings.set({ auditRetentionDays: s.days })
    const expected: Record<Exclude<RetentionStep, 'changeFeed'>, Set<string>> = {
      audit: new Set(),
      jobs: new Set(),
      approvals: new Set(),
      origins: new Set(),
      idempotency: new Set(),
      sessions: new Set(),
    }
    const all = { audit: [] as string[], jobs: [] as string[], approvals: [] as string[], origins: [] as string[] }
    const pending: string[] = []

    for (const [i, d] of s.audit.entries()) {
      const summary = `a${i}`
      await storage.agentAudit.append(auditEntry({ at: iso(cutoff + d), summary }))
      all.audit.push(summary)
      if (cutoff + d < cutoff) expected.audit.add(summary)
    }

    for (const [i, job] of s.jobs.entries()) {
      const id = `job_${i}`
      const finishedAt = job.finished ? cutoff + job.delta : null
      await storage.agentJobs.create(
        jobInput({
          id,
          storedStatus: job.status,
          phase: job.status === 'running' ? 'starting' : 'done',
          createdAt: iso(cutoff - 10 * DAY_MS),
          finishedAt: finishedAt === null ? null : iso(finishedAt),
        }),
      )
      all.jobs.push(id)
      if (job.status !== 'running' && finishedAt !== null && finishedAt < cutoff) expected.jobs.add(id)
    }

    for (const [i, a] of s.approvals.entries()) {
      const requestedAt = cutoff + a.delta
      const created = await storage.approvals.create(
        approvalInput(i.toString(16).padStart(64, '0'), {
          requestedAt: iso(requestedAt),
          expiresAt: iso(requestedAt + DAY_MS),
        }),
      )
      if (a.status !== 'pending') {
        const moved = await storage.approvals.transition(created.id, ['pending'], a.status)
        expect(moved?.status).toBe(a.status)
      } else {
        pending.push(created.id)
      }
      all.approvals.push(created.id)
      if (TERMINAL_APPROVAL_STATUSES.includes(a.status) && requestedAt < cutoff) expected.approvals.add(created.id)
    }

    if (s.origins.length > 0) {
      const env = (label: string, orgType: 'sandbox' | 'production') =>
        storage.environments.create({
          label,
          username: `${label.toLowerCase()}@example.com`,
          mode: 'cli',
          alias: label.toLowerCase(),
          orgType,
          instanceUrl: `https://${label.toLowerCase()}.my.salesforce.com`,
        })
      const dev = await env('Dev', 'sandbox')
      const qa = await env('QA', 'production')
      for (const [i, o] of s.origins.entries()) {
        let id = `gone-${i}`
        if (o.exists) {
          const deployment = await storage.deployments.create({
            mode: 'cli',
            name: `Release ${i}`,
            sourceEnvId: dev.id,
            targetEnvId: qa.id,
            sourceUsername: dev.username,
            targetUsername: qa.username,
            sourceLabel: dev.label,
            targetLabel: qa.label,
            targetOrgType: qa.orgType,
            selectionHash: 'hash-empty',
          })
          id = deployment.id
        }
        clock.set(cutoff + o.delta)
        await storage.agentOrigins.record('deployment', '', id, { name: 'claude', version: '1.0' }, null)
        all.origins.push(id)
        if (!o.exists && cutoff + o.delta < cutoff) expected.origins.add(id)
      }
      clock.set(now)
    }

    const idemCutoff = now - IDEMPOTENCY_TTL_MS
    const keys: string[] = []
    for (const [i, d] of s.idempotency.entries()) {
      const key = `k-${i}`
      await storage.idempotency.begin(key, 'deploy', 'c'.repeat(64), iso(idemCutoff + d))
      keys.push(key)
      if (idemCutoff + d < idemCutoff) expected.idempotency.add(key)
    }

    const sessionIds: string[] = []
    for (const [i, d] of s.sessions.entries()) {
      const sessionId = `s${i}`
      const heartbeatAt = now - AGENT_SESSION_STALE_MS + d
      await storage.agentSessions.upsert(sessionRow({ sessionId, heartbeatAt }))
      sessionIds.push(sessionId)
      if (now - heartbeatAt > AGENT_SESSION_STALE_MS) expected.sessions.add(sessionId)
    }

    // Checkpoint sweep, earlier than `now`. Every cutoff is earlier too, so it
    // removes a subset of what the final sweep would remove.
    const sweep = new AuditRetentionSweep({ storage, stderr: () => {} })
    const checkpointAt = now - CHANGE_FEED_RETENTION_MS + s.feedDelta
    const checkpointSeq = await storage.changeFeed.currentSeq()
    const first = await sweep.run(checkpointAt)
    expect(first.failed).toEqual([])
    expect(first.removed.changeFeed).toBe(0)

    // Jobs written after the checkpoint get a newer seq and stay in the feed.
    for (const index of s.touchedAfter) {
      if (index < all.jobs.length) await storage.agentJobs.update(all.jobs[index], { step: `touch-${index}` })
    }
    const feedBefore = await storage.changeFeed.since(0)
    const seqBefore = await storage.changeFeed.currentSeq()
    const feedExpired = checkpointAt < now - CHANGE_FEED_RETENTION_MS
    const expectedFeed = feedBefore.filter((row) => !(feedExpired && row.seq < checkpointSeq))

    const final = await sweep.run(now)
    expect(final.failed).toEqual([])
    for (const step of Object.keys(expected) as (keyof typeof expected)[]) {
      expect(first.removed[step] + final.removed[step], step).toBe(expected[step].size)
    }
    expect(final.removed.changeFeed).toBe(feedBefore.length - expectedFeed.length)

    const readState = async () => {
      const audit: string[] = []
      let cursor: string | undefined
      for (;;) {
        const page = await storage.agentAudit.list({ limit: 100, cursor })
        audit.push(...page.items.map((e) => e.summary))
        if (page.nextCursor === null) break
        cursor = page.nextCursor
      }
      const jobs: string[] = []
      for (const id of all.jobs) if (await storage.agentJobs.get(id)) jobs.push(id)
      const idempotency: string[] = []
      for (const key of keys) if (await storage.idempotency.get(key)) idempotency.push(key)
      return {
        audit: audit.sort(),
        jobs: jobs.sort(),
        approvals: (await storage.approvals.list()).map((a) => a.id).sort(),
        origins: [...(await storage.agentOrigins.get('deployment', '', all.origins)).keys()].sort(),
        idempotency: idempotency.sort(),
        sessions: (await storage.agentSessions.listLive(now, ANY_AGE_MS)).map((r) => r.sessionId).sort(),
        feed: await storage.changeFeed.since(0),
        seq: await storage.changeFeed.currentSeq(),
      }
    }

    const keep = (ids: string[], gone: Set<string>) => ids.filter((id) => !gone.has(id)).sort()
    const state = await readState()
    expect(state).toEqual({
      audit: keep(all.audit, expected.audit),
      jobs: keep(all.jobs, expected.jobs),
      approvals: keep(all.approvals, expected.approvals),
      origins: keep(all.origins, expected.origins),
      idempotency: keep(keys, expected.idempotency),
      sessions: keep(sessionIds, expected.sessions),
      feed: expectedFeed,
      seq: seqBefore,
    })
    for (const id of pending) expect(state.approvals).toContain(id)

    // Running it again at the same time changes nothing.
    const again = await sweep.run(now)
    expect(again).toEqual({
      removed: { audit: 0, jobs: 0, approvals: 0, origins: 0, idempotency: 0, sessions: 0, changeFeed: 0 },
      failed: [],
    })
    expect(await readState()).toEqual(state)
  } finally {
    backend.dispose()
  }
}

describe.each(AGENT_BACKEND_NAMES)('Property 46 on %s', (name) => {
  it('removes exactly the expired entries, never a pending approval, and a second run removes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, (s) => check(name, s)),
      { numRuns: 100 },
    )
  }, 300_000)
})
