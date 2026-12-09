import { describe, expect, it } from 'vitest'
import { approvalInput, auditEntry, jobInput, sessionRow } from '@/lib/storage/agent-contract-harness'
import { MemoryStorage } from '@/lib/storage/memory'
import { REDACTED } from '@/lib/salesforce/redact'
import type { Storage } from '@/lib/storage/types'
import {
  AUDIT_ARGUMENTS_MAX_BYTES,
  AUDIT_ERROR_LOG_INTERVAL_MS,
  AuditRetentionSweep,
  AuditWriter,
  CHANGE_FEED_RETENTION_MS,
  DAY_MS,
  truncateArguments,
} from './audit'

const START = Date.parse('2025-01-01T00:00:00.000Z')
const TOKEN = 'odmcp_' + 'aB3_-xYz09'.repeat(4) + 'Qr7'

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

// --- truncateArguments ---------------------------------------------------------

describe('truncateArguments', () => {
  it('keeps small arguments whole, redacted, and not truncated', () => {
    const out = truncateArguments({ environmentId: 'env-1', token: 'abc', note: `use ${TOKEN}`, idempotencyKey: 'k1' })
    expect(out.argumentsTruncated).toBe(false)
    expect(JSON.parse(out.argumentsJson)).toEqual({
      environmentId: 'env-1',
      token: REDACTED,
      note: `use ${REDACTED}`,
      idempotencyKey: 'k1',
    })
  })

  it('stores missing arguments as {} and never throws on cycles or bigint', () => {
    expect(truncateArguments(undefined)).toEqual({ argumentsJson: '{}', argumentsTruncated: false })
    const cyclic: Record<string, unknown> = { n: BigInt(10) }
    cyclic.self = cyclic
    expect(JSON.parse(truncateArguments(cyclic).argumentsJson)).toEqual({ n: '10', self: '[circular]' })
  })

  it('shortens long strings and arrays when the whole value is above 4096 bytes', () => {
    const out = truncateArguments({ text: 'x'.repeat(5000), ids: Array.from({ length: 30 }, (_, i) => i) })
    expect(out.argumentsTruncated).toBe(true)
    expect(bytes(out.argumentsJson)).toBeLessThanOrEqual(AUDIT_ARGUMENTS_MAX_BYTES)
    const parsed = JSON.parse(out.argumentsJson)
    expect(parsed.text).toBe(`${'x'.repeat(256)}…(5000 chars)`)
    expect(parsed.ids).toEqual([...Array.from({ length: 20 }, (_, i) => i), '…(10 more)'])
  })

  it('leaves values under the limit alone even with long strings', () => {
    const out = truncateArguments({ text: 'x'.repeat(1000) })
    expect(out).toEqual({ argumentsJson: JSON.stringify({ text: 'x'.repeat(1000) }), argumentsTruncated: false })
  })

  it('falls back to the _truncated preview, within 4096 bytes even when escaping grows the text', () => {
    // 300 keys of 200 quote characters each: shortening cuts nothing, and every quote escapes to two bytes.
    const many: Record<string, string> = {}
    for (let i = 0; i < 300; i += 1) many[`k${i}`] = '"'.repeat(200)
    const out = truncateArguments(many)
    expect(out.argumentsTruncated).toBe(true)
    expect(bytes(out.argumentsJson)).toBeLessThanOrEqual(AUDIT_ARGUMENTS_MAX_BYTES)
    const parsed = JSON.parse(out.argumentsJson)
    expect(Object.keys(parsed)).toEqual(['_truncated', 'preview'])
    expect(parsed._truncated).toBe(true)
    expect(JSON.stringify(many).startsWith(parsed.preview)).toBe(true)
  })

  it('keeps at most 3500 bytes of preview and never splits a multi-byte character', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 400; i += 1) many[`k${i}`] = '😀'.repeat(40)
    const out = truncateArguments(many)
    const { preview } = JSON.parse(out.argumentsJson)
    expect(bytes(preview)).toBeLessThanOrEqual(3500)
    expect(preview).not.toMatch(/[\ud800-\udbff]$/)
    expect(preview.length).toBeGreaterThan(0)
  })
})

// --- AuditWriter ---------------------------------------------------------------

function failingStorage(): Pick<Storage, 'agentAudit'> {
  return {
    agentAudit: {
      append: async () => {
        throw new Error(`disk full near ${TOKEN}`)
      },
      list: async () => ({ items: [], nextCursor: null }),
      purgeOlderThan: async () => 0,
    },
  }
}

describe('AuditWriter', () => {
  it('appends through the storage, stamping `at` from its clock and capping the summary', async () => {
    const storage = new MemoryStorage()
    const writer = new AuditWriter({ storage, now: () => START + 5 })
    const { at: _at, ...input } = auditEntry({ summary: `${'s'.repeat(600)} ${TOKEN}` })
    const stored = await writer.append(input)
    expect(stored).toMatchObject({ id: 1, at: iso(START + 5) })
    expect(stored!.summary.length).toBe(500)
    expect((await storage.agentAudit.list({ limit: 10 })).items).toHaveLength(1)

    const explicit = await writer.append(auditEntry({ at: iso(START), summary: `token ${TOKEN}` }))
    expect(explicit).toMatchObject({ at: iso(START), summary: `token ${REDACTED}` })
  })

  it('never throws on a failed append and logs at most once per minute, redacted', async () => {
    let now = START
    const lines: string[] = []
    const writer = new AuditWriter({ storage: failingStorage(), now: () => now, stderr: (line) => lines.push(line) })

    expect(await writer.append(auditEntry())).toBeNull()
    expect(await writer.append(auditEntry())).toBeNull()
    now += AUDIT_ERROR_LOG_INTERVAL_MS - 1
    expect(await writer.append(auditEntry())).toBeNull()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Agent_Activity_Log write failed')
    expect(lines[0]).not.toContain(TOKEN)

    now += 1
    await writer.append(auditEntry({ toolName: 'deploy' }))
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('3 entries')
    expect(lines[1]).toContain('tool deploy')
  })

  it('reports a storage rejection of bad arguments without throwing', async () => {
    const lines: string[] = []
    const writer = new AuditWriter({ storage: new MemoryStorage(), stderr: (line) => lines.push(line) })
    expect(await writer.append(auditEntry({ argumentsJson: '{' }))).toBeNull()
    expect(lines).toHaveLength(1)
  })
})

// --- AuditRetentionSweep -------------------------------------------------------

describe('AuditRetentionSweep', () => {
  it('removes rows strictly older than the retention period and keeps a row exactly at the cutoff', async () => {
    const clock = { ms: START }
    const storage = new MemoryStorage({ now: () => new Date(clock.ms) })
    await storage.agentSettings.set({ auditRetentionDays: 1 })
    const now = START + 2 * DAY_MS
    const cutoff = now - DAY_MS

    await storage.agentAudit.append(auditEntry({ at: iso(cutoff - 1), summary: 'old' }))
    await storage.agentAudit.append(auditEntry({ at: iso(cutoff), summary: 'at cutoff' }))
    await storage.agentJobs.create(
      jobInput({ id: 'job_old', storedStatus: 'succeeded', phase: 'done', finishedAt: iso(cutoff - 1) }),
    )
    await storage.agentJobs.create(jobInput({ id: 'job_running', createdAt: iso(START) }))
    await storage.approvals.create(approvalInput('a'.repeat(64), { requestedAt: iso(START) })) // pending, old
    await storage.approvals.create(approvalInput('b'.repeat(64), { requestedAt: iso(START) }))
    await storage.approvals.transition('AP0002', ['pending'], 'rejected')
    await storage.agentOrigins.record('deployment', '', 'gone', { name: 'claude', version: '1' }, null)
    await storage.idempotency.begin('old-key', 'deploy', 'c'.repeat(64), iso(now - 24 * 3_600_000 - 1))
    await storage.idempotency.begin('new-key', 'deploy', 'c'.repeat(64), iso(now - 24 * 3_600_000))
    await storage.agentSessions.upsert(sessionRow({ sessionId: 'stale', heartbeatAt: now - 30_001 }))
    await storage.agentSessions.upsert(sessionRow({ sessionId: 'live', heartbeatAt: now - 30_000 }))

    const sweep = new AuditRetentionSweep({ storage, stderr: () => {} })
    const result = await sweep.run(now)

    expect(result).toEqual({
      removed: { audit: 1, jobs: 1, approvals: 1, origins: 1, idempotency: 1, sessions: 1, changeFeed: 0 },
      failed: [],
    })
    expect((await storage.agentAudit.list({ limit: 10 })).items.map((e) => e.summary)).toEqual(['at cutoff'])
    expect(await storage.agentJobs.get('job_running')).not.toBeNull()
    expect((await storage.approvals.list()).map((a) => a.id)).toEqual(['AP0001'])
    expect(await storage.idempotency.get('new-key')).not.toBeNull()
    expect((await storage.agentSessions.listLive(now, 60_000)).map((s) => s.sessionId)).toEqual(['live'])

    // Deleting is idempotent.
    expect((await sweep.run(now)).removed.audit).toBe(0)
  })

  it('removes change feed rows only once a checkpoint is more than 7 days old, never the newest row', async () => {
    const storage = new MemoryStorage({ now: () => new Date(START) })
    const sweep = new AuditRetentionSweep({ storage, stderr: () => {} })

    await storage.agentJobs.create(jobInput({ id: 'job_a' })) // seq 1
    await storage.agentJobs.create(jobInput({ id: 'job_b' })) // seq 2
    expect((await sweep.run(START)).removed.changeFeed).toBe(0) // checkpoint seq 2 at START

    await storage.agentJobs.update('job_b', { step: 'x' }) // job_b -> seq 3
    // Exactly 7 days later the checkpoint is not strictly older yet.
    expect((await sweep.run(START + CHANGE_FEED_RETENTION_MS)).removed.changeFeed).toBe(0)
    // Later, job_a (seq 1 < 2) was last written before the checkpoint.
    expect((await sweep.run(START + CHANGE_FEED_RETENTION_MS + 1)).removed.changeFeed).toBe(1)
    expect(await storage.changeFeed.since(0)).toEqual([{ entity: 'job', entityId: 'job_b', seq: 3 }])
    expect(await storage.changeFeed.currentSeq()).toBe(3)
  })

  it('skips the retention-period steps when the settings cannot be read, runs the rest, and never throws', async () => {
    const storage = new MemoryStorage()
    const lines: string[] = []
    const broken: Storage = Object.create(storage, {
      agentSettings: {
        value: {
          get: async () => {
            throw new Error('locked')
          },
          set: storage.agentSettings.set,
        },
      },
      agentSessions: {
        value: {
          ...storage.agentSessions,
          purgeStale: async () => {
            throw new Error('busy')
          },
        },
      },
    })
    await storage.agentAudit.append(auditEntry({ at: iso(0) }))

    const result = await new AuditRetentionSweep({ storage: broken, stderr: (l) => lines.push(l) }).run(START)
    expect(result.failed.sort()).toEqual(['approvals', 'audit', 'jobs', 'origins', 'sessions'])
    expect((await storage.agentAudit.list({ limit: 10 })).items).toHaveLength(1)
    expect(lines).toHaveLength(2)
  })
})
