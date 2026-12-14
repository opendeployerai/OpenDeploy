/**
 * Org_Tracker (design "Org_Tracker" and the Sync sequence; R8.6 to R8.8, R9.3
 * to R9.9, R10, R12.1 to R12.3).
 *
 * A Sync for one Environment:
 *   1. reads the Tracking_Selection, the Sync_Point, and tracked_components;
 *   2. pages SetupAuditTrail entries newer than the Sync_Point (R10.1);
 *   3. maps their sections to tracked types (R10.2, R10.3) and lists those
 *      types with `sf org list metadata` (R10.4);
 *   4. adds Source_Tracking changes since the last Sync when the org has it (R10.5);
 *   5. plans the retrieve and delete sets with `planSync`;
 *   6. retrieves the candidates into a Staging_Project's `out` folder (R10.6),
 *      copies the files into the History_Branch worktree, removes deleted
 *      components (R10.7, R8.6), and commits only when something changed
 *      (R9.4, R9.5);
 *   7. finishes the Sync record, writing tracked_components and the Sync_Point
 *      in the same transaction, for successes only (R10.8). A failed Sync
 *      records its error and keeps the previous Sync_Point (R10.9).
 *
 * The first Sync of an Environment (no Sync_Point yet) is `initial` and
 * retrieves every Tracked_Component (R9.3). A Sync is never run while tracking
 * is off (R8.7, R8.8), and storage allows one running Sync per Environment (R9.7).
 * The scheduler (TrackerScheduler) calls `runSync`; it is not part of this file.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseChangeId } from '../salesforce/args'
import { AUDIT_PAGE_SIZE, type OrgGateway } from '../salesforce/gateway'
import { isSupportedMetadataType } from '../salesforce/metadata-types'
import { createStagingProject, removeStagingProject } from '../salesforce/staging'
import { StorageConstraintError } from '../storage/errors'
import {
  TRACKING_INTERVAL_MAX_MINUTES,
  TRACKING_INTERVAL_MIN_MINUTES,
  type OrgSync,
  type OrgSyncKind,
  type Storage,
  type StoredSyncPoint,
  type TrackedComponent,
} from '../storage/types'
import { affectedTypes, type AuditEntry } from './audit-map'
import { advanceSyncPoint, compareDates, planSync } from './plan'
import {
  HISTORY_FILES_DIR,
  HistoryRepoError,
  isSafeHistoryPath,
  type HistoryRepository,
} from './repo'
import { trackedTypes, validateSelection, type TrackingSelection } from './selection'

/* ------------------------------------------------------------------ types */

export type SyncRecord = OrgSync

export type TrackingStatus = {
  envId: string
  enabled: boolean
  intervalMinutes: number
  selection: TrackingSelection
  lastCheckAt: string | null
  /** Null before the first successful Sync. */
  syncPoint: { auditAt: string | null; syncedAt: string } | null
  /** Rows in tracked_components. */
  componentCount: number
  running: SyncRecord | null
  /** Newest first. */
  recentSyncs: SyncRecord[]
}

/** One History_Branch commit that changed a Tracked_Component (R12.1). */
export type HistoryVersion = {
  commit: string
  committedAt: string
  subject: string
  /** Users of the Audit_Entries the Sync processed, from the commit's trailers. */
  users: string[]
  /** The component's retrieve-relative paths that the commit touched. */
  files: string[]
}

export type TrackerErrorCode =
  | 'environment_unknown'
  | 'invalid_tracking_selection'
  | 'tracking_interval_range'
  | 'tracking_off'
  | 'sync_in_progress'
  | 'gateway_unsupported'

export type TrackerError = {
  code: TrackerErrorCode
  message: string
  /** Rejected selection entries, for `invalid_tracking_selection`. */
  invalid?: string[]
  /** The running Sync, for `sync_in_progress`. */
  sync?: SyncRecord | null
}

export type TrackerResult<T> = { ok: true; value: T } | { ok: false; error: TrackerError }

export type EnsureFreshResult = { ok: true; syncedAt: string } | { ok: false; reason: string }

export interface OrgTracker {
  getStatus(envId: string): Promise<TrackingStatus>
  saveSettings(
    envId: string,
    input: { enabled: boolean; intervalMinutes: number; selection: TrackingSelection },
  ): Promise<TrackerResult<TrackingStatus>>
  /** "Sync now" (R10.10) or "Full resync" (R10.11). Waits for the Sync and returns its record. */
  syncNow(envId: string, kind: 'manual' | 'full'): Promise<TrackerResult<SyncRecord>>
  /** Waits for a running Sync or runs a `pre_compare` Sync, giving up after `budgetMs` (R11.1, R11.3). */
  ensureFresh(envId: string, budgetMs: number): Promise<EnsureFreshResult>
  /** The component's files at `commit`, or as last synced; null when it is not tracked or not readable (R12.2, R12.3). */
  readComponent(envId: string, changeId: string, commit?: string): Promise<Map<string, string> | null>
  /** Commits that changed the component, newest first (R12.1). */
  history(envId: string, changeId: string): Promise<HistoryVersion[]>
  /** Deletes the History_Branch, the Sync_Point, tracked components, and Sync records (R9.8). */
  deleteHistory(envId: string): Promise<TrackerResult<null>>
  /** Runs one Sync of `kind`. Used by the scheduler and by `syncNow`. */
  runSync(envId: string, kind: OrgSyncKind): Promise<TrackerResult<SyncRecord>>
  /** Resolves when no Sync this tracker started is running (for the Environment, or at all). */
  idle(envId?: string): Promise<void>
}

export type OrgTrackerDeps = {
  storage: Storage
  gateway: OrgGateway | (() => Promise<OrgGateway> | OrgGateway)
  repo: HistoryRepository
  /** Root of the Staging_Projects; must be the gateway's staging root. */
  stagingRoot: string
  now?: () => Date
  /** Staging_Project names. Must return a UUID. */
  uuid?: () => string
  /** Recorded on each Sync for the startup sweep (the Monitor_Lease owner id). */
  ownerId?: string | null
  /** Poll interval while waiting for a Sync another process runs. */
  pollMs?: number
}

/* -------------------------------------------------------------- constants */

export const DEFAULT_INTERVAL_MINUTES = 15
export const ENSURE_FRESH_BUDGET_MS = 30_000
/** Source_Tracking is asked for changes since the last Sync minus this margin, for clock skew. */
export const SOURCE_TRACKING_SKEW_MS = 5 * 60_000
/** At most this many audit pages (2,000 rows each) per Sync; more means "every tracked type". */
export const MAX_AUDIT_PAGES = 50
/** At most this many `org list metadata` calls at once. */
export const LIST_PARALLELISM = 3
/** Audit lines written into one commit message. */
export const MAX_AUDIT_LINES = 500
/** Trailer that carries an Audit_Entry user in the commit message (R12.1). */
export const AUDIT_USER_TRAILER = 'Audit-User: '

const EMPTY_SELECTION: TrackingSelection = { all: false, types: [], components: [] }

/* ---------------------------------------------------------------- helpers */

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return 'The Sync failed.'
}

function fail<T>(code: TrackerErrorCode, message: string, extra: Partial<TrackerError> = {}): TrackerResult<T> {
  return { ok: false, error: { code, message, ...extra } }
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** One line of commit text: control characters become spaces. */
function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** True when `entry` comes after the Sync_Point in the audit query's order. */
function isAfterPoint(entry: AuditEntry, auditAt: string, auditId: string | null): boolean {
  const byDate = compareDates(entry.date, auditAt)
  if (byDate !== 0) return byDate > 0
  return entry.id > (auditId ?? '')
}

/**
 * Pages SetupAuditTrail from the Sync_Point (R10.1). Each page asks for
 * entries at or after the previous page's last date, LIMIT 2,000, and entries
 * already seen or not after the Sync_Point are dropped. `truncated` is set when
 * paging could not reach the end (a full page with nothing new, or too many
 * pages); the caller then treats every tracked type as affected.
 */
export async function readAuditEntries(
  gateway: Pick<Required<OrgGateway>, 'queryAuditTrail'>,
  org: string,
  auditAt: string,
  auditId: string | null,
): Promise<{ entries: AuditEntry[]; truncated: boolean }> {
  const entries: AuditEntry[] = []
  const seen = new Set<string>()
  let since = auditAt
  for (let page = 0; page < MAX_AUDIT_PAGES; page++) {
    const rows = await gateway.queryAuditTrail(org, { since, limit: AUDIT_PAGE_SIZE })
    let fresh = 0
    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      fresh++
      if (isAfterPoint(row, auditAt, auditId)) entries.push(row)
    }
    if (rows.length < AUDIT_PAGE_SIZE) return { entries, truncated: false }
    if (fresh === 0) return { entries, truncated: true }
    since = rows[rows.length - 1].date
  }
  return { entries, truncated: true }
}

/**
 * `Sync <env label>: <n> changed, <m> deleted`, then the changed and deleted
 * ids, the Audit_Entry lines (`<date> <user> <section>: <display>`), and one
 * `Audit-User:` trailer per distinct user (R9.4).
 */
export function formatCommitMessage(input: {
  label: string
  changed: readonly string[]
  deleted: readonly string[]
  entries: readonly AuditEntry[]
}): string {
  const lines = [`Sync ${oneLine(input.label) || 'environment'}: ${input.changed.length} changed, ${input.deleted.length} deleted`]
  if (input.changed.length > 0) lines.push('', 'Changed:', ...input.changed.map((id) => `  ${oneLine(id)}`))
  if (input.deleted.length > 0) lines.push('', 'Deleted:', ...input.deleted.map((id) => `  ${oneLine(id)}`))
  if (input.entries.length > 0) {
    lines.push('', 'Audit entries:')
    for (const entry of input.entries.slice(0, MAX_AUDIT_LINES)) {
      lines.push(
        `  ${oneLine(entry.date)} ${oneLine(entry.user) || 'unknown user'} ${oneLine(entry.section) || 'unknown section'}: ${oneLine(entry.display)}`,
      )
    }
    if (input.entries.length > MAX_AUDIT_LINES) lines.push(`  ... and ${input.entries.length - MAX_AUDIT_LINES} more`)
    const users = sortedUnique(input.entries.map((entry) => oneLine(entry.user)).filter(Boolean))
    if (users.length > 0) lines.push('', ...users.map((user) => `${AUDIT_USER_TRAILER}${user}`))
  }
  return `${lines.join('\n')}\n`
}

/** The `Audit-User:` trailers of a commit body. */
export function parseAuditUsers(body: string): string[] {
  const users: string[] = []
  for (const line of body.split('\n')) {
    if (line.startsWith(AUDIT_USER_TRAILER)) {
      const user = line.slice(AUDIT_USER_TRAILER.length).trim()
      if (user && !users.includes(user)) users.push(user)
    }
  }
  return users
}

function typeOf(changeId: string): string | null {
  return parseChangeId(changeId)?.type ?? null
}

/* ---------------------------------------------------------------- tracker */

type TrackerGateway = OrgGateway & Required<Pick<OrgGateway, 'queryAuditTrail' | 'listSourceMemberChanges' | 'listMetadataComponents'>>

function hasTrackerReads(gateway: OrgGateway): gateway is TrackerGateway {
  return (
    typeof gateway.queryAuditTrail === 'function' &&
    typeof gateway.listSourceMemberChanges === 'function' &&
    typeof gateway.listMetadataComponents === 'function'
  )
}

/** What a Sync did, before its record is finished. */
type SyncWork = {
  changed: string[]
  deleted: string[]
  unmappedSections: string[]
  commitSha: string | null
  failures: Map<string, string>
  upsert: Omit<TrackedComponent, 'envId'>[]
  syncPoint: Omit<StoredSyncPoint, 'envId'>
  listedTypes: string[]
}

export function createOrgTracker(deps: OrgTrackerDeps): OrgTracker {
  const { storage, repo } = deps
  const now = deps.now ?? (() => new Date())
  const uuid = deps.uuid ?? randomUUID
  const pollMs = deps.pollMs ?? 500
  /** Syncs this tracker is running, by Environment. */
  const active = new Map<string, Promise<SyncRecord>>()
  /** Background Syncs started by saveSettings. */
  const background = new Set<Promise<unknown>>()
  /** Environments whose history is being deleted. */
  const deleting = new Set<string>()
  /**
   * Types listed by a successful Sync since this process started, per
   * Environment. A tracked type with no stored component is listed once, so a
   * type added to the selection is picked up without an Audit_Entry.
   */
  const listedTypes = new Map<string, Set<string>>()

  async function gatewayOf(): Promise<OrgGateway> {
    return typeof deps.gateway === 'function' ? await deps.gateway() : deps.gateway
  }

  async function activeEnvironment(envId: string) {
    const env = await storage.environments.get(envId)
    return env && env.removedAt === null ? env : null
  }

  async function getStatus(envId: string): Promise<TrackingStatus> {
    const [settings, point, components, running, recentSyncs] = await Promise.all([
      storage.trackingSettings.get(envId),
      storage.trackingSyncPoints.get(envId),
      storage.trackedComponents.list(envId),
      storage.orgSyncs.running(envId),
      storage.orgSyncs.listRecent(envId, 10),
    ])
    return {
      envId,
      enabled: settings?.enabled ?? false,
      intervalMinutes: settings?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES,
      selection: settings?.selection ?? EMPTY_SELECTION,
      lastCheckAt: settings?.lastCheckAt ?? null,
      syncPoint: point ? { auditAt: point.auditAt, syncedAt: point.syncedAt } : null,
      componentCount: components.length,
      running,
      recentSyncs,
    }
  }

  function track<T>(promise: Promise<T>): void {
    const tail = promise.catch(() => undefined)
    background.add(tail)
    void tail.then(() => background.delete(tail))
  }

  async function saveSettings(
    envId: string,
    input: { enabled: boolean; intervalMinutes: number; selection: TrackingSelection },
  ): Promise<TrackerResult<TrackingStatus>> {
    if (!(await activeEnvironment(envId))) return fail('environment_unknown', 'The environment does not exist.')
    const selection = validateSelection(input.selection)
    if (!selection.ok) {
      return fail('invalid_tracking_selection', selection.error.message, { invalid: selection.error.invalid })
    }
    if (
      !Number.isInteger(input.intervalMinutes) ||
      input.intervalMinutes < TRACKING_INTERVAL_MIN_MINUTES ||
      input.intervalMinutes > TRACKING_INTERVAL_MAX_MINUTES
    ) {
      return fail(
        'tracking_interval_range',
        `The interval must be a whole number of minutes from ${TRACKING_INTERVAL_MIN_MINUTES} to ${TRACKING_INTERVAL_MAX_MINUTES}.`,
      )
    }
    await storage.trackingSettings.save({
      envId,
      enabled: input.enabled === true,
      intervalMinutes: input.intervalMinutes,
      selection: selection.value,
    })
    // Turning tracking on starts the first Sync right away (R9.3).
    if (input.enabled === true && !(await storage.trackingSyncPoints.get(envId)) && !active.has(envId)) {
      track(runSync(envId, 'initial'))
    }
    return { ok: true, value: await getStatus(envId) }
  }

  async function runSync(envId: string, requested: OrgSyncKind): Promise<TrackerResult<SyncRecord>> {
    const env = await activeEnvironment(envId)
    if (!env) return fail('environment_unknown', 'The environment does not exist.')
    const settings = await storage.trackingSettings.get(envId)
    // No metadata is tracked for an Environment whose tracking is off (R8.7, R8.8).
    if (!settings?.enabled) return fail('tracking_off', 'Tracking is off for this environment.')
    if (deleting.has(envId)) {
      return fail('sync_in_progress', 'The history of this environment is being deleted.', { sync: null })
    }
    const gateway = await gatewayOf()
    if (!hasTrackerReads(gateway)) {
      return fail('gateway_unsupported', 'This org source cannot track org history.')
    }
    const point = await storage.trackingSyncPoints.get(envId)
    // The first Sync is `initial` and retrieves everything (R9.3).
    const kind: OrgSyncKind = requested !== 'full' && point === null ? 'initial' : requested

    let sync: OrgSync
    try {
      sync = await storage.orgSyncs.start({ envId, kind, ownerId: deps.ownerId ?? null })
    } catch (error) {
      if (error instanceof StorageConstraintError && error.constraint === 'sync_running') {
        return fail('sync_in_progress', 'A Sync is already running for this environment.', {
          sync: await storage.orgSyncs.running(envId),
        })
      }
      throw error
    }

    const run = (async (): Promise<SyncRecord> => {
      let finished: SyncRecord | null
      try {
        const work = await doSync({ envId, label: env.label, org: env.username, selection: settings.selection, point, kind, gateway })
        const failureList = [...work.failures].map(([id, problem]) => `${id}: ${oneLine(problem)}`)
        finished = await storage.orgSyncs.finish(
          sync.id,
          {
            status: 'succeeded',
            changedCount: work.changed.length,
            deletedCount: work.deleted.length,
            unmappedSections: work.unmappedSections,
            commitSha: work.commitSha,
            errorMessage:
              failureList.length > 0
                ? `${failureList.length} component(s) could not be retrieved and will be tried again: ${failureList.join('; ')}`
                : null,
          },
          { upsert: work.upsert, remove: work.deleted, syncPoint: work.syncPoint },
        )
        if (finished) {
          const listed = listedTypes.get(envId) ?? new Set<string>()
          for (const type of work.listedTypes) listed.add(type)
          listedTypes.set(envId, listed)
        }
      } catch (error) {
        // A failed Sync keeps the previous Sync_Point and records the error (R10.9).
        finished = await storage.orgSyncs.finish(sync.id, {
          status: 'failed',
          changedCount: 0,
          deletedCount: 0,
          unmappedSections: [],
          commitSha: null,
          errorMessage: errorMessage(error),
        })
      }
      return finished ?? (await storage.orgSyncs.get(sync.id)) ?? sync
    })()

    active.set(envId, run)
    try {
      return { ok: true, value: await run }
    } finally {
      if (active.get(envId) === run) active.delete(envId)
    }
  }

  async function doSync(input: {
    envId: string
    label: string
    org: string
    selection: TrackingSelection
    point: StoredSyncPoint | null
    kind: OrgSyncKind
    gateway: TrackerGateway
  }): Promise<SyncWork> {
    const { envId, org, selection, point, gateway } = input
    const startedAt = now().toISOString()
    const tracked = trackedTypes(selection)
    const full = input.kind === 'full' || input.kind === 'initial' || point === null || point.auditAt === null

    // 1. Audit_Entries since the Sync_Point (R10.1). Before the first one, the
    // newest entry anchors the Sync_Point.
    let entries: AuditEntry[] = []
    let truncated = false
    let anchor: AuditEntry | null = null
    if (point?.auditAt) {
      ;({ entries, truncated } = await readAuditEntries(gateway, org, point.auditAt, point.auditId))
    } else {
      anchor = (await gateway.queryAuditTrail(org, { since: null, limit: 1, order: 'desc' }))[0] ?? null
    }

    // 2. Types to list (R10.2 to R10.4, R13).
    const storedRows = await storage.trackedComponents.list(envId)
    const stored = new Map(storedRows.map((row) => [row.changeId, row]))
    const affected = affectedTypes(entries, tracked)
    const listTypes = new Set<string>(full || truncated ? tracked : affected.types)
    if (!full) {
      const storedTypes = new Set(storedRows.map((row) => typeOf(row.changeId)))
      const listedBefore = listedTypes.get(envId) ?? new Set<string>()
      for (const id of selection.components) {
        const type = typeOf(id)
        if (type && !stored.has(id)) listTypes.add(type)
      }
      for (const type of tracked) {
        if (!storedTypes.has(type) && !listedBefore.has(type)) listTypes.add(type)
      }
    }
    const types: string[] = [...listTypes].filter((type) => isSupportedMetadataType(type)).sort()
    const listed = await mapLimit(types, LIST_PARALLELISM, (type) => gateway.listMetadataComponents(org, type))
    const listings = new Map<string, Map<string, string>>(types.map((type, index) => [type, listed[index]]))

    // 3. Source_Tracking changes since the last Sync (R10.5).
    let sourceTracking = new Map<string, string>()
    if (!full && point) {
      const since = new Date(Date.parse(point.syncedAt) - SOURCE_TRACKING_SKEW_MS)
      if (Number.isFinite(since.getTime())) {
        sourceTracking = (await gateway.listSourceMemberChanges(org, since.toISOString())) ?? new Map()
      }
    }

    // 4. Plan (R8.6, R10.4, R10.5, R10.7, R10.11).
    const plan = planSync({
      selection,
      stored,
      listings,
      sourceTrackingChanged: new Set(sourceTracking.keys()),
      full,
    })
    const dateOf = (id: string): string => {
      const parsed = parseChangeId(id)
      const listedDate = parsed ? listings.get(parsed.type)?.get(parsed.fullName) : undefined
      return listedDate ?? sourceTracking.get(id) ?? stored.get(id)?.lastModified ?? startedAt
    }

    const worktree = await repo.ensureBranch(envId)
    const filesDir = path.join(worktree.dir, HISTORY_FILES_DIR)
    const failures = new Map<string, string>()
    const retrieved = new Map<string, string[]>()
    const absent: string[] = []
    const changed: string[] = []

    // 5. Retrieve into a Staging_Project and copy into the worktree (R10.6).
    if (plan.retrieve.length > 0) {
      const name = uuid()
      const project = await createStagingProject(deps.stagingRoot, name)
      try {
        const outDir = path.join(project, 'out')
        const result = await gateway.retrieve(org, plan.retrieve, outDir)
        const wanted = new Set(plan.retrieve)
        for (const { changeId, problem } of result.problems) {
          if (!wanted.has(changeId)) continue
          const existing = failures.get(changeId)
          failures.set(changeId, existing ? `${existing}\n${problem}` : problem)
        }
        const files = new Map<string, Set<string>>()
        for (const file of result.files) {
          if (!wanted.has(file.changeId) || failures.has(file.changeId)) continue
          if (!isSafeHistoryPath(file.fileName)) {
            failures.set(file.changeId, `The retrieved path ${file.fileName} cannot be stored.`)
            continue
          }
          const set = files.get(file.changeId) ?? new Set<string>()
          set.add(file.fileName)
          files.set(file.changeId, set)
        }
        for (const id of plan.retrieve) {
          if (failures.has(id)) continue
          const paths = files.get(id)
          // No files and no problem: the org no longer has the component (R10.7).
          if (!paths || paths.size === 0) absent.push(id)
          else retrieved.set(id, sortedUnique(paths))
        }

        for (const [id, paths] of retrieved) {
          const oldPaths = stored.get(id)?.paths ?? []
          if (await differs(filesDir, oldPaths, outDir, paths)) changed.push(id)
          const stale = oldPaths.filter((rel) => !paths.includes(rel) && isSafeHistoryPath(rel))
          if (stale.length > 0) await repo.removeFiles(envId, stale)
          await repo.copyFiles(envId, outDir, paths)
        }
      } finally {
        await removeStagingProject(deps.stagingRoot, name)
      }
    }

    // 6. Remove deleted and deselected components (R8.6, R10.7).
    const deleted = sortedUnique([...plan.delete, ...absent.filter((id) => stored.has(id))])
    for (const id of deleted) {
      const paths = (stored.get(id)?.paths ?? []).filter(isSafeHistoryPath)
      if (paths.length > 0) await repo.removeFiles(envId, paths)
    }

    // 7. Commit only when something changed (R9.4, R9.5).
    const processedEntries = anchor ? [] : entries
    const commitSha = await repo.commit(
      envId,
      formatCommitMessage({ label: input.label, changed: sortedUnique(changed), deleted, entries: processedEntries }),
    )
    const head = commitSha ?? (await repo.log(envId, { maxCount: 1 }))[0]?.sha ?? ''
    const changedSet = new Set(changed)
    const upsert = [...retrieved].map(([id, paths]) => ({
      changeId: id,
      lastModified: dateOf(id),
      paths,
      lastCommit: changedSet.has(id) ? head : (stored.get(id)?.lastCommit ?? head),
    }))

    // 8. The Sync_Point moves only past what succeeded (R10.8). When any
    // component failed, the Audit_Entries are read again next time, and the
    // failed components keep their old dates so they are selected again.
    let advanced: AuditEntry[] = []
    if (failures.size === 0) {
      if (anchor) advanced = [anchor]
      else if (point?.auditAt) advanced = entries
      else advanced = [{ id: '', date: startedAt, user: '', action: '', section: '', display: '' }]
    }
    const next = advanceSyncPoint(
      {
        auditAt: point?.auditAt ?? null,
        auditId: point?.auditId ?? null,
        syncedAt: point?.syncedAt ?? startedAt,
        lastModified: new Map(),
      },
      { entries: advanced, succeeded: new Map(upsert.map((row) => [row.changeId, row.lastModified])), syncedAt: startedAt },
    )

    return {
      changed: sortedUnique(changed),
      deleted,
      unmappedSections: affected.unmappedSections,
      commitSha,
      failures,
      upsert,
      syncPoint: { auditAt: next.auditAt, auditId: next.auditId === '' ? null : next.auditId, syncedAt: next.syncedAt },
      listedTypes: types,
    }
  }

  /** True when the worktree's files for a component differ from the retrieved ones. */
  async function differs(filesDir: string, oldPaths: readonly string[], outDir: string, newPaths: readonly string[]) {
    if (oldPaths.length !== newPaths.length || oldPaths.some((rel) => !newPaths.includes(rel))) return true
    for (const rel of newPaths) {
      const [before, after] = await Promise.all([
        readFile(path.join(filesDir, ...rel.split('/'))).catch(() => null),
        readFile(path.join(outDir, ...rel.split('/'))),
      ])
      if (before === null || !before.equals(after)) return true
    }
    return false
  }

  async function syncNow(envId: string, kind: 'manual' | 'full'): Promise<TrackerResult<SyncRecord>> {
    return runSync(envId, kind)
  }

  async function waitForRecord(envId: string, syncId: string): Promise<SyncRecord | null> {
    const mine = active.get(envId)
    if (mine) return mine
    for (;;) {
      const record = await storage.orgSyncs.get(syncId)
      if (!record || record.status !== 'running') return record
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }

  async function freshness(envId: string): Promise<EnsureFreshResult> {
    let record: SyncRecord | null
    const mine = active.get(envId)
    if (mine) {
      record = await mine
    } else {
      const running = await storage.orgSyncs.running(envId)
      if (running) {
        record = await waitForRecord(envId, running.id)
      } else {
        const result = await runSync(envId, 'pre_compare')
        if (result.ok) record = result.value
        else if (result.error.code === 'sync_in_progress' && result.error.sync) {
          record = await waitForRecord(envId, result.error.sync.id)
        } else return { ok: false, reason: result.error.message }
      }
    }
    if (!record) return { ok: false, reason: 'The Sync record was not found.' }
    if (record.status !== 'succeeded') return { ok: false, reason: record.errorMessage ?? 'The Sync failed.' }
    if (record.errorMessage) return { ok: false, reason: record.errorMessage }
    const point = await storage.trackingSyncPoints.get(envId)
    if (!point) return { ok: false, reason: 'The environment has not been synced yet.' }
    return { ok: true, syncedAt: point.syncedAt }
  }

  async function ensureFresh(envId: string, budgetMs: number): Promise<EnsureFreshResult> {
    const settings = await storage.trackingSettings.get(envId)
    if (!settings?.enabled) return { ok: false, reason: 'Tracking is off for this environment.' }
    const work = freshness(envId).catch((error): EnsureFreshResult => ({ ok: false, reason: errorMessage(error) }))
    let timer: ReturnType<typeof setTimeout> | undefined
    // On timeout the Sync keeps running in the background (design "ensureFresh").
    const timeout = new Promise<EnsureFreshResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: `The history check did not finish within ${Math.round(budgetMs / 1000)} seconds.` }),
        Math.max(0, budgetMs),
      )
    })
    try {
      return await Promise.race([work, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function readComponent(envId: string, changeId: string, commit?: string): Promise<Map<string, string> | null> {
    const row = await storage.trackedComponents.get(envId, changeId)
    if (!row || row.paths.length === 0) return null
    const files = new Map<string, string>()
    try {
      if (commit === undefined) {
        // Exact bytes of the last synced version, so history reads equal live retrieves (R11.6).
        for (const rel of row.paths) {
          const content = await repo.readWorking(envId, rel)
          if (content === null) return null
          files.set(rel, content)
        }
        return files
      }
      for (const rel of row.paths) {
        const content = await repo.show(envId, commit, rel)
        if (content !== null) files.set(rel, content)
      }
    } catch (error) {
      if (error instanceof HistoryRepoError) return null
      throw error
    }
    return files.size > 0 ? files : null
  }

  async function history(envId: string, changeId: string): Promise<HistoryVersion[]> {
    const row = await storage.trackedComponents.get(envId, changeId)
    const paths = (row?.paths ?? []).filter(isSafeHistoryPath)
    if (paths.length === 0) return []
    const commits = await repo.log(envId, { paths })
    const filesByCommit = new Map<string, string[]>()
    for (const rel of paths) {
      for (const commit of await repo.log(envId, { paths: [rel] })) {
        const list = filesByCommit.get(commit.sha) ?? []
        list.push(rel)
        filesByCommit.set(commit.sha, list)
      }
    }
    return commits.map((commit) => ({
      commit: commit.sha,
      committedAt: commit.committedAt,
      subject: commit.subject,
      users: parseAuditUsers(commit.body),
      files: filesByCommit.get(commit.sha) ?? [],
    }))
  }

  async function deleteHistory(envId: string): Promise<TrackerResult<null>> {
    if (!(await storage.environments.get(envId))) return fail('environment_unknown', 'The environment does not exist.')
    if (deleting.has(envId)) return fail('sync_in_progress', 'The history is already being deleted.', { sync: null })
    const running = await storage.orgSyncs.running(envId)
    if (active.has(envId) || running) {
      return fail('sync_in_progress', 'A Sync is running for this environment. Try again when it finishes.', { sync: running })
    }
    deleting.add(envId)
    try {
      await repo.removeBranch(envId)
      try {
        await storage.trackingHistory.deleteAllForEnv(envId)
      } catch (error) {
        if (error instanceof StorageConstraintError && error.constraint === 'sync_running') {
          return fail('sync_in_progress', 'A Sync is running for this environment. Try again when it finishes.', {
            sync: await storage.orgSyncs.running(envId),
          })
        }
        throw error
      }
      listedTypes.delete(envId)
      return { ok: true, value: null }
    } finally {
      deleting.delete(envId)
    }
  }

  async function idle(envId?: string): Promise<void> {
    for (;;) {
      const pending = envId === undefined ? [...active.values(), ...background] : [active.get(envId), ...background].filter(Boolean)
      if (pending.length === 0) return
      await Promise.allSettled(pending)
    }
  }

  return { getStatus, saveSettings, syncNow, ensureFresh, readComponent, history, deleteHistory, runSync, idle }
}
