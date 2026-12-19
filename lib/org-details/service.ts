/**
 * OrgDetailService: every part of OpenDeployer reads Org_Details through it
 * (org-metadata-cache design, "OrgDetailService").
 *
 * - `get` returns a fresh Stored_Copy without loading (R2.1), returns a stale
 *   one at once and starts a Background_Refresh (R2.2), and awaits the loader
 *   when there is no copy (R2.3), on `refresh: true` (R3.6), or for a stale
 *   copy with `awaitStale: true` (R5.4).
 * - Concurrent reads of one key share one load in this process (R2.6), and a
 *   lease in the row keeps the web app and the MCP server from running the
 *   same read. A background refresh skips a key another process holds; an
 *   awaited read polls until the lease clears, then loads itself.
 * - A failed awaited read with a copy throws `DetailReadError` carrying the
 *   copy; the row keeps its payload and records `last_error_*` (R1.3).
 * - Writing an Org_List deletes the rows of orgs no longer in it (R1.7).
 *
 * The store, clock, mode, and sleep are injectable so tests drive time.
 * Imports from the gateways are type-only, so sample mode loads no
 * `child_process`.
 */

import type { AuthorizedOrg } from '../salesforce/gateway'
import type { CliErrorKind } from '../salesforce/cli-runner'
import type { SObjectSummary } from '../data-migration/describe'
import { UnknownOrgError } from '../salesforce/args'
import { getConfig } from '../config'
import { getStorage, type OrgDetailRow, type OrgDetailStore, type OrgSourceMode } from '../storage'
import { codecFor, detailKeys, FRESHNESS_MS, isDetailKind, type DetailKind, type DetailValue } from './kinds'

/* ------------------------------------------------------------- types */

export type RefreshError = { kind: CliErrorKind; message: string }

export interface DetailEnvelope<T> {
  value: T
  /** ISO 8601 Read_Time (R2.4). */
  readAt: string
  /** Older than its Freshness_Limit, or marked stale by `invalidate`. */
  stale: boolean
  /** A read is running for this key, in this process or another. */
  refreshing: boolean
  /** The last failed read, when it is newer than `readAt`. */
  refreshError?: RefreshError
}

export interface GetOptions {
  /** Read from the org regardless of the copy's age (Refresh, R3.6, R5). */
  refresh?: boolean
  /** Treat a stale copy like a missing one: load and await (R5.4). */
  awaitStale?: boolean
  /** The loader's own timeout; the lease lasts this plus LEASE_GRACE_MS. */
  timeoutMs?: number
}

/** Thrown by an awaited `get` whose load failed while a Stored_Copy exists. */
export class DetailReadError<T = unknown> extends Error {
  /** The Stored_Copy, with `refreshError` set to this failure. */
  readonly copy: DetailEnvelope<T>
  readonly refreshError: RefreshError
  readonly cause: unknown

  constructor(copy: DetailEnvelope<T>, refreshError: RefreshError, cause: unknown) {
    super(refreshError.message)
    this.name = 'DetailReadError'
    this.copy = copy
    this.refreshError = refreshError
    this.cause = cause
  }
}

export type Loader<K extends DetailKind> = () => Promise<DetailValue[K]>

export interface OrgDetailService {
  get<K extends DetailKind>(
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    options?: GetOptions,
  ): Promise<DetailEnvelope<DetailValue[K]>>
  /** The Stored_Copy without loading, or null. */
  peek<K extends DetailKind>(kind: K, scope: string, key: string): Promise<DetailEnvelope<DetailValue[K]> | null>
  /** Marks copies stale without deleting them (R9). Without `key`, every key of the scope. */
  invalidate(kind: DetailKind, scope: string, key?: string): Promise<void>
  /** Updates one object's flags in the stored Object_List, adding it when missing (R4.5). */
  mergeObjectFlags(username: string, summary: SObjectSummary): Promise<void>
  /**
   * Maps a username or alias to the username through the stored Org_List.
   * When the name is not there, performs one Refresh of the Org_List, then
   * throws `UnknownOrgError` if it is still unknown (R8.4).
   */
  resolveUsername(target: string, loadOrgList: Loader<'org_list'>, options?: { timeoutMs?: number }): Promise<string>
}

export type OrgDetailServiceDeps = {
  /** Defaults to `getStorage().orgDetails`, resolved at call time. */
  store?: OrgDetailStore | (() => OrgDetailStore)
  /** Defaults to `config.orgSource`, read at call time (R1.8). */
  mode?: () => OrgSourceMode
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  pollTimeoutMs?: number
}

/* --------------------------------------------------------- constants */

/** Loader timeout assumed when a caller does not pass one. */
export const DEFAULT_LOADER_TIMEOUT_MS = 120_000
/** Added to the loader timeout for the lease: covers the CLI_Runner's 30 s queue wait. */
export const LEASE_GRACE_MS = 30_000
/** How often an awaited read checks a lease held by another process. */
export const LEASE_POLL_INTERVAL_MS = 250
/** How long an awaited read waits for another process before loading itself. */
export const LEASE_POLL_TIMEOUT_MS = 60_000

/* ----------------------------------------------------------- helpers */

const CLI_ERROR_KINDS: readonly string[] = ['not_installed', 'timeout', 'command_failed', 'bad_output', 'canceled', 'busy']

function asCliErrorKind(value: unknown): CliErrorKind | null {
  return typeof value === 'string' && CLI_ERROR_KINDS.includes(value) ? (value as CliErrorKind) : null
}

/** Reads `{ kind, message }` from a gateway error (`err.error` is a CliError) or any Error. */
export function refreshErrorOf(err: unknown): RefreshError {
  const record = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>
  const inner = (typeof record.error === 'object' && record.error !== null ? record.error : {}) as Record<string, unknown>
  const kind = asCliErrorKind(inner.kind) ?? asCliErrorKind(record.kind) ?? 'command_failed'
  const message =
    typeof inner.message === 'string'
      ? inner.message
      : err instanceof Error
        ? err.message
        : String(err)
  return { kind, message }
}

function msOf(iso: string | null): number | null {
  if (iso === null) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

/** A row is stale when now >= min(readAt + limit, staleAt). */
export function isRowStale(row: Pick<OrgDetailRow, 'kind' | 'readAt' | 'staleAt'>, nowMs: number): boolean {
  const readMs = msOf(row.readAt)
  if (readMs === null) return true
  const limitAt = readMs + FRESHNESS_MS[row.kind]
  const staleMs = msOf(row.staleAt)
  const until = staleMs === null ? limitAt : Math.min(limitAt, staleMs)
  return nowMs >= until
}

function leaseHeld(row: OrgDetailRow, nowMs: number): boolean {
  const until = msOf(row.refreshingUntil)
  return until !== null && until >= nowMs
}

/** The row's payload decoded by the kind's codec, or null when it fails its schema. */
function decode<K extends DetailKind>(kind: K, row: OrgDetailRow | null): DetailValue[K] | null {
  if (row === null) return null
  let raw: unknown
  try {
    raw = JSON.parse(row.payload)
  } catch {
    return null
  }
  const parsed = codecFor(kind).schema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/* ----------------------------------------------------------- service */

class DefaultOrgDetailService implements OrgDetailService {
  private readonly storeOf: () => OrgDetailStore
  private readonly modeOf: () => OrgSourceMode
  private readonly now: () => Date
  private readonly sleep: (ms: number) => Promise<void>
  private readonly pollIntervalMs: number
  private readonly maxPolls: number
  /** Running loads, keyed by mode|kind|scope|key. Resolves null when a background load skipped. */
  private readonly inflight = new Map<string, Promise<DetailEnvelope<unknown> | null>>()
  /** Serializes `mergeObjectFlags` per Object_List. */
  private readonly mergeChains = new Map<string, Promise<void>>()

  constructor(deps: OrgDetailServiceDeps) {
    const store = deps.store
    this.storeOf = typeof store === 'function' ? store : store ? () => store : () => getStorage().orgDetails
    this.modeOf = deps.mode ?? (() => getConfig().orgSource)
    this.now = deps.now ?? (() => new Date())
    this.sleep = deps.sleep ?? defaultSleep
    this.pollIntervalMs = deps.pollIntervalMs ?? LEASE_POLL_INTERVAL_MS
    this.maxPolls = Math.max(1, Math.ceil((deps.pollTimeoutMs ?? LEASE_POLL_TIMEOUT_MS) / this.pollIntervalMs))
  }

  async get<K extends DetailKind>(
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    options: GetOptions = {},
  ): Promise<DetailEnvelope<DetailValue[K]>> {
    assertKind(kind)
    const mode = this.modeOf()
    const store = this.storeOf()
    const timeoutMs = options.timeoutMs ?? DEFAULT_LOADER_TIMEOUT_MS

    if (!options.refresh) {
      const row = await store.get(mode, kind, scope, key)
      const value = decode(kind, row)
      if (row !== null && value !== null) {
        const nowMs = this.now().getTime()
        if (!isRowStale(row, nowMs)) return this.envelope(mode, row, value, nowMs)
        if (!options.awaitStale) {
          // Background_Refresh (R2.2): errors land in last_error_*, never thrown.
          if (!this.inflight.has(flightKey(mode, kind, scope, key))) {
            this.flight(mode, kind, scope, key, load, timeoutMs, true).catch(() => undefined)
          }
          return { ...this.envelope(mode, row, value, nowMs), stale: true, refreshing: true }
        }
      }
    }
    return this.awaited(mode, kind, scope, key, load, timeoutMs)
  }

  async peek<K extends DetailKind>(kind: K, scope: string, key: string): Promise<DetailEnvelope<DetailValue[K]> | null> {
    assertKind(kind)
    const mode = this.modeOf()
    const row = await this.storeOf().get(mode, kind, scope, key)
    const value = decode(kind, row)
    if (row === null || value === null) return null
    return this.envelope(mode, row, value, this.now().getTime())
  }

  async invalidate(kind: DetailKind, scope: string, key?: string): Promise<void> {
    assertKind(kind)
    await this.storeOf().markStale(this.modeOf(), kind, scope, key ?? null, this.now().toISOString())
  }

  async mergeObjectFlags(username: string, summary: SObjectSummary): Promise<void> {
    const { kind, scope, key } = detailKeys.objectList(username)
    const mode = this.modeOf()
    const id = flightKey(mode, kind, scope, key)
    const previous = this.mergeChains.get(id) ?? Promise.resolve()
    const next = previous.then(async () => {
      const store = this.storeOf()
      const row = await store.get(mode, kind, scope, key)
      const list = decode(kind, row)
      // No stored list: one object is not a list of the org's objects, so nothing is written.
      if (row === null || list === null) return
      let found = false
      let changed = false
      const merged = list.map((entry) => {
        if (entry.name !== summary.name) return entry
        found = true
        if (entry.queryable === summary.queryable && entry.createable === summary.createable) return entry
        changed = true
        return { ...entry, queryable: summary.queryable, createable: summary.createable }
      })
      if (!found) {
        merged.push({
          name: summary.name,
          label: summary.label,
          ...(summary.custom === undefined ? {} : { custom: summary.custom }),
          queryable: summary.queryable,
          createable: summary.createable,
        })
        changed = true
      }
      if (!changed) return
      const payload = codecFor(kind).sanitize(merged)
      await store.put({ mode, kind, scope, key, payload: JSON.stringify(payload), readAt: row.readAt, staleAt: row.staleAt })
    })
    const settled = next.catch(() => undefined)
    this.mergeChains.set(id, settled)
    void settled.then(() => {
      if (this.mergeChains.get(id) === settled) this.mergeChains.delete(id)
    })
    return next
  }

  async resolveUsername(target: string, loadOrgList: Loader<'org_list'>, options: { timeoutMs?: number } = {}): Promise<string> {
    const { kind, scope, key } = detailKeys.orgList()
    const stored = await this.peek(kind, scope, key)
    const known = stored ? matchOrg(target, stored.value) : null
    if (known !== null) return known
    const refreshed = await this.get(kind, scope, key, loadOrgList, { refresh: true, timeoutMs: options.timeoutMs })
    const resolved = matchOrg(target, refreshed.value)
    if (resolved === null) throw new UnknownOrgError(String(target))
    return resolved
  }

  /* ------------------------------------------------------- internals */

  private envelope<T>(mode: OrgSourceMode, row: OrgDetailRow, value: T, nowMs: number): DetailEnvelope<T> {
    const envelope: DetailEnvelope<T> = {
      value,
      readAt: row.readAt,
      stale: isRowStale(row, nowMs),
      refreshing: this.inflight.has(flightKey(mode, row.kind, row.scope, row.key)) || leaseHeld(row, nowMs),
    }
    const errorMs = msOf(row.lastErrorAt)
    const readMs = msOf(row.readAt)
    const errorKind = asCliErrorKind(row.lastErrorKind) ?? 'command_failed'
    if (errorMs !== null && readMs !== null && errorMs > readMs && row.lastErrorMessage !== null) {
      envelope.refreshError = { kind: errorKind, message: row.lastErrorMessage }
    }
    return envelope
  }

  /** Joins or starts a load and awaits it; converts a failure with a copy into DetailReadError. */
  private async awaited<K extends DetailKind>(
    mode: OrgSourceMode,
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    timeoutMs: number,
  ): Promise<DetailEnvelope<DetailValue[K]>> {
    try {
      for (;;) {
        const running = this.inflight.get(flightKey(mode, kind, scope, key))
        const result = await (running ?? this.flight(mode, kind, scope, key, load, timeoutMs, false))
        // null: the joined load was a background one that skipped; start an awaited one.
        if (result !== null) return result as DetailEnvelope<DetailValue[K]>
      }
    } catch (err) {
      const row = await this.storeOf().get(mode, kind, scope, key)
      const value = decode(kind, row)
      if (row === null || value === null) throw err
      const refreshError = refreshErrorOf(err)
      const copy = { ...this.envelope(mode, row, value, this.now().getTime()), refreshError }
      throw new DetailReadError(copy, refreshError, err)
    }
  }

  /** Registers one load for the key in `inflight` before any await (R2.6). */
  private flight<K extends DetailKind>(
    mode: OrgSourceMode,
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    timeoutMs: number,
    background: boolean,
  ): Promise<DetailEnvelope<DetailValue[K]> | null> {
    const id = flightKey(mode, kind, scope, key)
    const promise: Promise<DetailEnvelope<DetailValue[K]> | null> = this.runLoad(
      mode,
      kind,
      scope,
      key,
      load,
      timeoutMs,
      background,
    ).finally(() => {
      if (this.inflight.get(id) === promise) this.inflight.delete(id)
    })
    this.inflight.set(id, promise)
    return promise
  }

  private async runLoad<K extends DetailKind>(
    mode: OrgSourceMode,
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    timeoutMs: number,
    background: boolean,
  ): Promise<DetailEnvelope<DetailValue[K]> | null> {
    const store = this.storeOf()
    const leaseMs = timeoutMs + LEASE_GRACE_MS
    const tryLease = () => {
      const now = this.now()
      return store.takeLease(mode, kind, scope, key, new Date(now.getTime() + leaseMs).toISOString(), now.toISOString())
    }

    let leased = await tryLease()
    if (!leased) {
      // Another process is reading this key.
      if (background) return null
      const seen = (await store.get(mode, kind, scope, key))?.readAt ?? null
      for (let poll = 0; poll < this.maxPolls && !leased; poll++) {
        await this.sleep(this.pollIntervalMs)
        const done = await this.newerCopy(mode, kind, scope, key, seen)
        if (done) return done
        leased = await tryLease()
      }
      if (leased) {
        // The other process may have written between the check and the lease.
        const done = await this.newerCopy(mode, kind, scope, key, seen)
        if (done) {
          await store.releaseLease(mode, kind, scope, key)
          return done
        }
      }
      // Without the lease after the poll timeout, load anyway.
    }

    let value: DetailValue[K]
    try {
      const codec = codecFor(kind)
      value = codec.schema.parse(codec.sanitize(await load()))
    } catch (err) {
      if (leased) {
        const { kind: errorKind, message } = refreshErrorOf(err)
        await store
          .releaseLease(mode, kind, scope, key, { kind: errorKind, message, at: this.now().toISOString() })
          .catch(() => undefined)
      }
      throw err
    }

    const readAt = this.now().toISOString()
    await store.put({ mode, kind, scope, key, payload: JSON.stringify(value), readAt, staleAt: null })
    if (kind === 'org_list') {
      await store.deleteScopesNotIn(
        mode,
        (value as DetailValue['org_list']).map((org) => org.username),
      )
    }
    return { value, readAt, stale: false, refreshing: false }
  }

  /** The row as an envelope when its Read_Time differs from `seen` and no lease is held. */
  private async newerCopy<K extends DetailKind>(
    mode: OrgSourceMode,
    kind: K,
    scope: string,
    key: string,
    seen: string | null,
  ): Promise<DetailEnvelope<DetailValue[K]> | null> {
    const row = await this.storeOf().get(mode, kind, scope, key)
    if (row === null || row.readAt === seen) return null
    const nowMs = this.now().getTime()
    if (leaseHeld(row, nowMs)) return null
    const value = decode(kind, row)
    if (value === null) return null
    return { value, readAt: row.readAt, stale: isRowStale(row, nowMs), refreshing: false }
  }
}

function flightKey(mode: OrgSourceMode, kind: DetailKind, scope: string, key: string): string {
  return [mode, kind, scope, key].join('\u0000')
}

function assertKind(kind: string): asserts kind is DetailKind {
  if (!isDetailKind(kind)) throw new Error(`Unknown org detail kind: ${kind}`)
}

function matchOrg(target: string, orgs: readonly AuthorizedOrg[]): string | null {
  if (typeof target !== 'string' || target === '') return null
  const org = orgs.find((o) => o.username === target || (o.alias !== null && o.alias === target))
  return org ? org.username : null
}

export function createOrgDetailService(deps: OrgDetailServiceDeps = {}): OrgDetailService {
  return new DefaultOrgDetailService(deps)
}

/* ---------------------------------------------------- process-wide one */

// On globalThis so Next.js dev hot reloads share one in-process single flight.
const globalService = globalThis as typeof globalThis & { __opendeployOrgDetailService?: OrgDetailService }

/** The process-wide OrgDetailService over `getStorage().orgDetails`. */
export function getOrgDetailService(): OrgDetailService {
  globalService.__opendeployOrgDetailService ??= createOrgDetailService()
  return globalService.__opendeployOrgDetailService
}

/** Test hook: make getOrgDetailService() return the given instance, or a new default one when omitted. */
export function setOrgDetailServiceForTests(service?: OrgDetailService): void {
  globalService.__opendeployOrgDetailService = service
}
