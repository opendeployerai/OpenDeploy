/**
 * SampleOrgTracker (design "Sample mode"; R15.3).
 *
 * The regular Org_Tracker running on a sample activity gateway: the sample
 * Org_Gateway wrapped so that the sample orgs appear to change over time.
 *
 * - Every SAMPLE_ACTIVITY_INTERVAL_MS after SAMPLE_ACTIVITY_EPOCH, each sample
 *   org records one simulated Audit_Entry. The entries take turns over a few
 *   of the org's own (not installed) code components, so the timeline is
 *   derived from the clock alone and is the same in every process.
 * - A component's `lastModifiedDate` is the date of its newest simulated
 *   entry, and its retrieved body ends with one line naming that edit, so the
 *   tracker sees a changed component and commits it.
 *
 * The wrapper only changes the tracker's view. The sample gateway that
 * compares, deployments, and project retrieves use is left as it is, so their
 * sample data does not move. Nothing here starts a Salesforce CLI process; the
 * History_Repository lives in `<Data_Directory>/org-history-sample`, apart from
 * the `cli` one.
 */

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { formatChangeId, parseChangeId } from '../salesforce/args'
import type { AuditTrailQuery, OrgChange, OrgGateway, RetrieveResult } from '../salesforce/gateway'
import type { AuditEntry } from './audit-map'
import { createHistoryRepository, orgHistoryBaseDir } from './repo'
import { createOrgTracker, type OrgTracker, type OrgTrackerDeps } from './tracker'

/** The first simulated Audit_Entry. */
export const SAMPLE_ACTIVITY_EPOCH = Date.parse('2026-01-01T00:00:00.000Z')
/** One simulated Audit_Entry per org this often (the shortest tracking interval). */
export const SAMPLE_ACTIVITY_INTERVAL_MS = 5 * 60_000
/** At most this many components per org receive simulated edits. */
export const SAMPLE_EDITED_COMPONENTS = 3

/** Users the simulated Audit_Entries name, in turn. */
export const SAMPLE_AUDIT_USERS = ['Ada Admin', 'Sam Developer'] as const

/** Editable types and the SetupAuditTrail section an edit of each is recorded under. */
const EDIT_SECTIONS: Readonly<Record<string, string>> = {
  ApexClass: 'Apex Class',
  ApexTrigger: 'Apex Trigger',
  LightningComponentBundle: 'Lightning Web Components',
  ApexPage: 'Visualforce Pages',
}

type ActivityGateway = OrgGateway &
  Required<Pick<OrgGateway, 'queryAuditTrail' | 'listSourceMemberChanges' | 'listMetadataComponents'>>

export type SampleActivityOptions = {
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
}

/** One simulated edit: the slot number, its component, and its Audit_Entry. */
type SampleEdit = { slot: number; changeId: string; entry: AuditEntry }

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** The newest slot at `nowMs`, or -1 before the epoch. */
function latestSlot(nowMs: number): number {
  if (!Number.isFinite(nowMs) || nowMs < SAMPLE_ACTIVITY_EPOCH) return -1
  return Math.floor((nowMs - SAMPLE_ACTIVITY_EPOCH) / SAMPLE_ACTIVITY_INTERVAL_MS)
}

/** A short org tag for Audit_Entry ids. */
function orgTag(org: string): string {
  return org.replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase() || 'ORG'
}

/** The comment line a simulated edit appends to a component's main file. */
export function sampleEditLine(fileName: string, revision: number, entry: AuditEntry): string {
  const text = `Sample edit ${revision} by ${entry.user} at ${entry.date}`
  return /\.(page|xml|html)$/i.test(fileName) ? `<!-- ${text} -->\n` : `// ${text}\n`
}

/**
 * Wraps a sample Org_Gateway with simulated Audit_Entries and content edits.
 * All other calls go to `base` unchanged.
 */
export function withSampleActivity(base: OrgGateway, options: SampleActivityOptions = {}): ActivityGateway {
  const now = options.now ?? Date.now
  if (typeof base.listMetadataComponents !== 'function' || typeof base.listSourceMemberChanges !== 'function') {
    throw new Error('The sample gateway cannot list components.')
  }
  const listComponents = base.listMetadataComponents.bind(base)
  const listSourceMembers = base.listSourceMemberChanges.bind(base)

  /** The org's own code components that receive edits, in a stable order. */
  async function editedIds(org: string): Promise<string[]> {
    const listing = await base.listChanges(org, { windowDays: 30, now: new Date(now()) })
    return listing.changes
      .filter((change: OrgChange) => change.kind !== 'deleted' && !change.installed && change.type in EDIT_SECTIONS)
      .map((change) => formatChangeId(change.type, change.name))
      .filter((id, index, ids) => ids.indexOf(id) === index)
      .sort()
      .slice(0, SAMPLE_EDITED_COMPONENTS)
  }

  function editAt(org: string, ids: readonly string[], slot: number): SampleEdit {
    const changeId = ids[slot % ids.length]
    const parsed = parseChangeId(changeId)!
    const user = SAMPLE_AUDIT_USERS[slot % SAMPLE_AUDIT_USERS.length]
    return {
      slot,
      changeId,
      entry: {
        id: `0YmSMPL${orgTag(org)}${String(slot).padStart(9, '0')}`,
        date: iso(SAMPLE_ACTIVITY_EPOCH + slot * SAMPLE_ACTIVITY_INTERVAL_MS),
        user,
        action: `changed${parsed.type}`,
        section: EDIT_SECTIONS[parsed.type],
        display: `Changed ${EDIT_SECTIONS[parsed.type]} ${parsed.fullName}`,
      },
    }
  }

  /** The newest edit of each edited component at `nowMs`, with its revision number (1-based). */
  function lastEdits(org: string, ids: readonly string[], nowMs: number): Map<string, { revision: number; edit: SampleEdit }> {
    const out = new Map<string, { revision: number; edit: SampleEdit }>()
    const n = latestSlot(nowMs)
    const k = ids.length
    for (let i = 0; i < k && i <= n; i++) {
      const slot = n - ((n - i) % k)
      out.set(ids[i], { revision: Math.floor((n - i) / k) + 1, edit: editAt(org, ids, slot) })
    }
    return out
  }

  async function queryAuditTrail(org: string, query: AuditTrailQuery): Promise<AuditEntry[]> {
    await base.queryAuditTrail?.(org, query) // validates the org
    const ids = await editedIds(org)
    const n = latestSlot(now())
    if (ids.length === 0 || n < 0) return []
    const limit = Math.max(0, Math.floor(query.limit))
    const slots: number[] = []
    if (query.order === 'desc') {
      for (let slot = n; slot >= 0 && slots.length < limit; slot--) slots.push(slot)
    } else {
      let start = 0
      if (query.since !== null) {
        // `since` is truncated to whole seconds, like the real query.
        const sinceMs = Math.floor(Date.parse(query.since) / 1000) * 1000
        if (!Number.isFinite(sinceMs)) return []
        start = Math.max(0, Math.ceil((sinceMs - SAMPLE_ACTIVITY_EPOCH) / SAMPLE_ACTIVITY_INTERVAL_MS))
      }
      for (let slot = start; slot <= n && slots.length < limit; slot++) slots.push(slot)
    }
    return slots.map((slot) => editAt(org, ids, slot).entry)
  }

  async function listMetadataComponents(org: string, type: string): Promise<Map<string, string>> {
    const listing = await listComponents(org, type)
    const ids = await editedIds(org)
    for (const [id, { edit }] of lastEdits(org, ids, now())) {
      const parsed = parseChangeId(id)!
      if (parsed.type === type && listing.has(parsed.fullName)) listing.set(parsed.fullName, edit.entry.date)
    }
    return listing
  }

  async function retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult> {
    const nowMs = now()
    const result = await base.retrieve(org, changeIds, outputDir)
    const edits = lastEdits(org, await editedIds(org), nowMs)
    const done = new Set<string>()
    for (const file of result.files) {
      const edit = edits.get(file.changeId)
      if (!edit || done.has(file.changeId) || file.fileName.endsWith('-meta.xml')) continue
      done.add(file.changeId)
      const target = path.join(outputDir, ...file.fileName.split('/'))
      const content = await readFile(target, 'utf8')
      const tail = content.endsWith('\n') ? '' : '\n'
      await writeFile(target, `${content}${tail}${sampleEditLine(file.fileName, edit.revision, edit.edit.entry)}`, 'utf8')
    }
    return result
  }

  return {
    mode: base.mode,
    listOrgs: () => base.listOrgs(),
    listChanges: (org, opts) => base.listChanges(org, opts),
    retrieve,
    queryAuditTrail,
    listSourceMemberChanges: (org, since) => listSourceMembers(org, since),
    listMetadataComponents,
    startValidation: (input) => base.startValidation(input),
    startDeploy: (input) => base.startDeploy(input),
    quickDeploy: (input) => base.quickDeploy(input),
    report: (input) => base.report(input),
    cancel: (input) => base.cancel(input),
  }
}

export type SampleOrgTrackerDeps = Omit<OrgTrackerDeps, 'repo' | 'gateway'> & {
  /** The Data_Directory; the history goes to `<dataDir>/org-history-sample`. */
  dataDir: string
  /** The sample Org_Gateway, or a function that returns it. */
  gateway: OrgGateway | (() => Promise<OrgGateway> | OrgGateway)
  /** Milliseconds since the epoch for the simulated activity. Defaults to `Date.now`. */
  activityNow?: () => number
}

/**
 * The Org_Tracker for sample mode (R15.3): the regular tracker on the sample
 * activity gateway, writing to `<dataDir>/org-history-sample`. Its `runSync`
 * is the one the TrackerScheduler calls.
 */
export function createSampleOrgTracker(deps: SampleOrgTrackerDeps): OrgTracker {
  const { dataDir, gateway, activityNow, ...rest } = deps
  let wrapped: { base: OrgGateway; activity: ActivityGateway } | null = null
  const activityGateway = async (): Promise<OrgGateway> => {
    const base = typeof gateway === 'function' ? await gateway() : gateway
    if (base.mode !== 'sample') throw new Error('The sample tracker needs the sample org source.')
    if (wrapped?.base !== base) wrapped = { base, activity: withSampleActivity(base, { now: activityNow }) }
    return wrapped.activity
  }
  return createOrgTracker({
    ...rest,
    gateway: activityGateway,
    repo: createHistoryRepository({ baseDir: orgHistoryBaseDir(dataDir, 'sample') }),
  })
}
