/**
 * Pure Dev Hub rules: the Scratch_Org_Quota view and creation gate, the
 * 60 second quota cache, the "expiring soon" rule, and the join that builds
 * the Scratch orgs table (design "OrgLifecycleService", Properties 11 to 13).
 *
 * No CLI imports. The quota cache takes its reader and clock as arguments, so
 * the service passes `gateway.readQuota` and tests pass a fake clock.
 */

import type { AuthorizedOrg } from '../salesforce/gateway'
import type { Environment, ManagedScratchOrg } from '../storage/types'
import type { ActiveScratchOrgRecord, ScratchQuota } from './gateway'

// ---------------------------------------------------------------------------
// Quota view and creation gate (R4.2, R4.6, R6.9)

export type QuotaLimit = 'active' | 'daily'
export type QuotaLimitView = { max: number; remaining: number; used: number }
export type QuotaView = { active: QuotaLimitView; daily: QuotaLimitView }

function limitView(limit: { max: number; remaining: number }): QuotaLimitView {
  return { max: limit.max, remaining: limit.remaining, used: Math.max(0, limit.max - limit.remaining) }
}

/** Adds the used count (`max - remaining`) to each limit (R4.2). */
export function quotaView(quota: ScratchQuota): QuotaView {
  return { active: limitView(quota.active), daily: limitView(quota.daily) }
}

export type CreationGate =
  | { allowed: true }
  | { allowed: false; exhausted: QuotaLimit[]; message: string }

const LIMIT_NAMES: Record<QuotaLimit, string> = {
  active: 'active scratch org limit',
  daily: 'daily scratch org limit',
}

/**
 * Allows a creation only when both remaining counts are above 0. A refusal
 * names exactly the exhausted limits, active before daily (R4.6, R6.9).
 */
export function creationGate(quota: ScratchQuota): CreationGate {
  const exhausted: QuotaLimit[] = []
  if (!(quota.active.remaining > 0)) exhausted.push('active')
  if (!(quota.daily.remaining > 0)) exhausted.push('daily')
  if (exhausted.length === 0) return { allowed: true }
  const names = exhausted.map((l) => LIMIT_NAMES[l])
  const message =
    names.length === 1
      ? `The Dev Hub has reached its ${names[0]}.`
      : `The Dev Hub has reached its ${names[0]} and its ${names[1]}.`
  return { allowed: false, exhausted, message }
}

// ---------------------------------------------------------------------------
// Quota cache (R4.3, R4.4, R4.5)

export const QUOTA_CACHE_TTL_MS = 60_000

export type CachedQuota = { quota: ScratchQuota; readAt: number }

export type QuotaCacheOptions = {
  /** Reads the limits from the Dev Hub, normally `gateway.readQuota`. */
  read: (devHub: string) => Promise<ScratchQuota>
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  ttlMs?: number
}

export interface QuotaCache {
  /**
   * Returns the stored result when it is younger than the TTL and `refresh`
   * is not set. Otherwise reads again. Concurrent misses share one read.
   * Failed reads are not stored.
   */
  get(devHub: string, options?: { refresh?: boolean }): Promise<CachedQuota>
  /** Discards the stored result for one Dev Hub, or for all when omitted. */
  invalidate(devHub?: string): void
}

const key = (devHub: string) => devHub.toLowerCase()

export function createQuotaCache(options: QuotaCacheOptions): QuotaCache {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? QUOTA_CACHE_TTL_MS
  const entries = new Map<string, CachedQuota>()
  const inFlight = new Map<string, { generation: number; promise: Promise<CachedQuota> }>()
  // Bumped on invalidate so a read that started earlier cannot store a stale result.
  const generations = new Map<string, number>()
  const generationOf = (k: string) => generations.get(k) ?? 0

  return {
    get(devHub, opts) {
      const k = key(devHub)
      const t = now()
      const entry = entries.get(k)
      if (!opts?.refresh && entry && t - entry.readAt < ttlMs && t >= entry.readAt) {
        return Promise.resolve(entry)
      }
      const generation = generationOf(k)
      const pending = inFlight.get(k)
      if (pending && pending.generation === generation && !opts?.refresh) return pending.promise

      const promise = options.read(devHub).then(
        (quota) => {
          const result: CachedQuota = { quota, readAt: now() }
          if (generationOf(k) === generation) entries.set(k, result)
          if (inFlight.get(k)?.promise === promise) inFlight.delete(k)
          return result
        },
        (error: unknown) => {
          if (inFlight.get(k)?.promise === promise) inFlight.delete(k)
          throw error
        },
      )
      inFlight.set(k, { generation, promise })
      return promise
    },
    invalidate(devHub) {
      const keys = devHub === undefined ? [...new Set([...entries.keys(), ...inFlight.keys(), ...generations.keys()])] : [key(devHub)]
      for (const k of keys) {
        entries.delete(k)
        inFlight.delete(k)
        generations.set(k, generationOf(k) + 1)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Expiring soon (R5.4)

export const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000

/**
 * Converts an expiration value to epoch milliseconds. Numbers pass through;
 * strings use `Date.parse`, so a date-only `YYYY-MM-DD` value is midnight UTC
 * at the start of that day. Returns null when the value cannot be parsed.
 */
export function expirationInstant(expiration: string | number | null | undefined): number | null {
  if (expiration === null || expiration === undefined) return null
  const ms = typeof expiration === 'number' ? expiration : Date.parse(expiration)
  return Number.isFinite(ms) ? ms : null
}

/** True if and only if `now < expiration <= now + 24 hours` (Property 13). */
export function isExpiringSoon(expiration: string | number | null | undefined, now: number): boolean {
  const e = expirationInstant(expiration)
  if (e === null) return false
  return now < e && e <= now + EXPIRING_SOON_MS
}

// ---------------------------------------------------------------------------
// Scratch org list join (R5.2, R5.3, R5.5)

export type ScratchOrgRow = {
  username: string
  /** The `ActiveScratchOrg` record id, or null for a local-only row. */
  recordId: string | null
  orgId: string | null
  edition: string | null
  createdBy: string | null
  createdDate: string | null
  /** YYYY-MM-DD */
  expirationDate: string | null
  /** The local alias from `sf org list`, else the Managed_Scratch_Org's alias. */
  alias: string | null
  /** The username has an `ActiveScratchOrg` record in the Dev_Hub. */
  inDevHub: boolean
  /** The username is in `sf org list`. */
  authorized: boolean
  /** The username has a Managed_Scratch_Org record that is not deleted. */
  managed: boolean
  /** The username is saved as an Environment that is not removed. */
  environment: boolean
  environmentId: string | null
  /** `sf org list` reports the org as expired or deleted. */
  expired: boolean
}

export type JoinScratchOrgsInput = {
  records: readonly ActiveScratchOrgRecord[]
  orgList: readonly AuthorizedOrg[]
  managed: readonly ManagedScratchOrg[]
  environments: readonly Environment[]
}

/**
 * One row per `ActiveScratchOrg` record, in input order, followed by one row
 * per locally authorized scratch org that is expired or has no record in the
 * Dev_Hub, in `sf org list` order. Each username gets at most one row; an
 * expired org that still has a record is flagged on its record row.
 * Usernames compare case-insensitively.
 */
export function joinScratchOrgs(input: JoinScratchOrgsInput): ScratchOrgRow[] {
  const orgs = new Map<string, AuthorizedOrg>()
  for (const o of input.orgList) if (!orgs.has(key(o.username))) orgs.set(key(o.username), o)
  const managed = new Map<string, ManagedScratchOrg>()
  for (const m of input.managed) if (m.deletedAt === null && !managed.has(key(m.username))) managed.set(key(m.username), m)
  const envs = new Map<string, Environment>()
  for (const e of input.environments) if (e.removedAt === null && !envs.has(key(e.username))) envs.set(key(e.username), e)

  const flags = (username: string) => {
    const k = key(username)
    const org = orgs.get(k) ?? null
    const m = managed.get(k) ?? null
    const env = envs.get(k) ?? null
    return {
      alias: org?.alias ?? m?.alias ?? null,
      authorized: org !== null,
      managed: m !== null,
      environment: env !== null,
      environmentId: env?.id ?? null,
      expired: org?.isExpired === true,
    }
  }

  const rows: ScratchOrgRow[] = []
  const seen = new Set<string>()
  for (const r of input.records) {
    seen.add(key(r.username))
    const f = flags(r.username)
    rows.push({
      username: r.username,
      recordId: r.id,
      orgId: r.orgId,
      edition: r.edition,
      createdBy: r.createdBy,
      createdDate: r.createdDate,
      expirationDate: r.expirationDate,
      inDevHub: true,
      ...f,
    })
  }

  const added = new Set<string>()
  for (const o of input.orgList) {
    const k = key(o.username)
    // A username with a Dev Hub record is already listed, with its expired flag set.
    if (!o.isScratch || added.has(k) || seen.has(k)) continue
    added.add(k)
    const f = flags(o.username)
    const m = managed.get(k)
    rows.push({
      username: o.username,
      recordId: null,
      orgId: o.orgId ?? m?.orgId ?? null,
      edition: null,
      createdBy: null,
      createdDate: null,
      expirationDate: o.expirationDate ?? m?.expirationDate ?? null,
      inDevHub: false,
      ...f,
    })
  }
  return rows
}
