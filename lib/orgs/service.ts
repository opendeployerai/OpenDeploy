/**
 * OrgLifecycleService: every user and agent entry point of the
 * Org_Lifecycle_Manager (design "OrgLifecycleService").
 *
 * The service is built from a shared context (`ServiceContext`) and one group
 * of operations per area. Each group is a function of the context that
 * returns its methods, and `createOrgLifecycleService` spreads the groups into
 * one object. Later areas (scratch org creation and deletion, push, pull, and
 * tests, sandboxes, operations) add a group and its methods to
 * `OrgLifecycleService` without touching the others.
 *
 * Dev Hub group (R3, R4, R5):
 * - `getDevHub` reads the designation of the current mode, computes its
 *   availability against `sf org list` with a reconnect plan when it is
 *   unavailable (R3.7), and then reads the quota (R4.1) and the
 *   `ActiveScratchOrg` list (R5.1) as separate sections, so one failing does
 *   not hide the other (R4.7).
 * - `designateDevHub` stores a Dev_Hub's username for the current mode,
 *   replacing the previous one (R3.3), and rejects other orgs with
 *   `not_dev_hub` (R3.4). It never runs `sf config set` (R3.5).
 * - `clearDevHub` deletes only the designation; Managed_Scratch_Org records
 *   stay (R3.6).
 * - `readQuota`, the scratch org list, and the sandbox list are Org_Details
 *   (`dev_hub_quota`, `scratch_org_list`, `sandbox_list`) read through the
 *   OrgDetailService, keyed by the Dev Hub or Production_Org username
 *   (org-metadata-cache R1.1, R2.1, R2.2). Reads that precede a change (the
 *   creation gate, deletion records, sandbox name checks) do not return a
 *   stale copy.
 * - `openOrg` runs `sf org open` for a known org and returns no URL (R5.6, R5.7).
 *
 * Scratch org group (R6, R7):
 * - `createScratchOrg` checks, in this order: Dev Hub designated and available
 *   (R3.8, R3.9), alias, duration (R6.5), definition (R6.6, R6.7), Environment
 *   label (R6.8), and the quota gate (R6.9). Only then does it insert the
 *   `scratch_create` Org_Operation and run `sf org create scratch --async`,
 *   storing the job id (R6.10). The OrgOperationMonitor finishes the creation.
 * - `deleteScratchOrgs` deletes each target separately and reports one outcome
 *   per target (R7.4). Each passes the BusyGuard (R7.5); on success its
 *   Environment is removed (R7.6), its Managed_Scratch_Org is marked deleted
 *   (R7.7), and the stored quota is marked stale (R4.5). On failure nothing changes
 *   (R7.10).
 * - `cleanExpired` diffs `sf org list` before and after `sf org list --clean`
 *   and removes the Environments of the orgs that went away (R7.8, R7.9).
 *
 * Source group (R8, R9):
 * - `push` and `pull` accept only scratch orgs (R8.1), take the Project_Lock
 *   named `scratch push <alias>` or `scratch pull <alias>` (R8.8, R8.9), insert
 *   a running Org_Operation with this process's `owner_id`, and run the CLI in
 *   the background in the Project_Root (R8.2, R8.4). The lock is released when
 *   the command ends. Source_Conflicts fail the operation with
 *   `result.conflicts`; the caller reruns with `ignoreConflicts: true` (R8.6, R8.7).
 * - `startTests` accepts only scratch orgs and sandboxes (R9.1), RunLocalTests
 *   or valid Apex class names (R9.2, R9.3), and stores the test run id that
 *   `sf apex run test` returns without waiting (R9.4).
 *
 * Sandbox group (R10, R11):
 * - `listSandboxes` reads `SandboxInfo` and `SandboxProcess` of a connected
 *   Production_Org and joins them (R10.1, R10.2).
 * - `createSandbox` requires a connected Production_Org, a valid and unused
 *   Sandbox_Name (R10.4), and `confirmed: true` (R10.5), then inserts a
 *   `sandbox_create` Org_Operation and runs `sf org create sandbox --async`
 *   (R10.6). The OrgOperationMonitor follows its progress and resumes it.
 * - `refreshSandbox` and `deleteSandbox` check the typed Sandbox_Name before
 *   anything else, so a mismatch starts no CLI command and inserts no
 *   Org_Operation (R11.9). Both pass the BusyGuard (R11.10). A deletion needs
 *   the sandbox in `sf org list`, else `sandbox_not_authorized` with a
 *   reconnect plan (R11.7); it runs in the background and removes the
 *   sandbox's Environment when it succeeds (R11.6, R11.8).
 */

import { getConfig } from '../config'
import { describeProjectBusy, getProjectLock, type ProjectLock, type ProjectLockHolder } from '../projects/lock'
import { classifyOrg, getOrgRegistry, loginCommandFor, validateLabel, type OrgRegistry } from '../environments/registry'
import { processSyncOwnerId } from '../org-history/scheduler'
import { UnknownOrgError } from '../salesforce/args'
import type { CliError } from '../salesforce/cli-runner'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import { redactText } from '../salesforce/redact'
import {
  getStorage,
  StorageConstraintError,
  type ComponentError,
  type Environment,
  type OrgOperation,
  type OrgOperationActor,
  type OrgSourceMode,
  type Storage,
} from '../storage'
import { findBlocker, targetKey, type Blocker, type GuardDeployment, type OrgTarget } from './busy-guard'
import { DefinitionError, resolveDefinition, type ResolvedDefinition } from './definition'
import { cleanupDiff, planDeletion, type DeletionPlan } from './deletion'
import {
  checkTypedConfirmation,
  validateApexClassName,
  validateDuration,
  validateOrgAlias,
  validateSandboxName,
} from './validate'
import { SANDBOX_LICENSE_TYPES, validateSandboxDescription, type SandboxLicenseType } from './args'
import { findSandboxUsername, joinSandboxes, sandboxUsernameFor, type SandboxRow } from './sandboxes'
import {
  creationGate,
  quotaView,
  joinScratchOrgs,
  type CreationGate,
  type QuotaView,
  type ScratchOrgRow,
} from './dev-hub'
import { detailKeys, type DetailKey, type DetailKind, type DetailValue } from '../org-details/kinds'
import {
  createOrgDetailService,
  getOrgDetailService,
  type DetailEnvelope,
  type GetOptions,
  type OrgDetailService,
} from '../org-details/service'
import { detailMeta, readDetail, type DetailCollector, type DetailMeta } from '../org-details/detail-meta'
import type { OrgLifecycleGateway, PullResult, PushResult, SourceConflict, TestRunInput } from './gateway'
import { getOrgLifecycleGateway } from './index'
import { reconnectPlan, type ReconnectPlan } from './login'

// ---------------------------------------------------------------------------
// Results and errors

/** Error codes from the design's error table that the service returns. */
export type OrgLifecycleErrorCode =
  | 'not_dev_hub'
  | 'devhub_missing'
  | 'devhub_unavailable'
  | 'unknown_org'
  | 'cli_error'
  | 'invalid_alias'
  | 'invalid_duration'
  | 'invalid_definition'
  | 'invalid_label'
  | 'unknown_project'
  | 'quota_exhausted'
  | 'org_busy'
  | 'not_scratch_org'
  | 'not_test_org'
  | 'invalid_class_name'
  | 'project_busy'
  | 'not_production_org'
  | 'org_unavailable'
  | 'invalid_sandbox_name'
  | 'invalid_license_type'
  | 'invalid_description'
  | 'confirmation_required'
  | 'confirmation_mismatch'
  | 'sandbox_not_authorized'

export type OrgLifecycleError = {
  code: OrgLifecycleErrorCode
  /** Already redacted. */
  message: string
  /** For validator failures: the rule that was broken. */
  rule?: string
  /** For `quota_exhausted`: the limits whose remaining count is 0 (R6.9). */
  exhausted?: readonly ('active' | 'daily')[]
  /** For `org_busy`: the running operation or deployment (R7.5, R12.4). */
  blocker?: Blocker
  /** The Org_Operation the failure was recorded on, when one was inserted (R6.16). */
  operationId?: string
  /** For `cli_error`: the CLI failure, so routes can pick 502 or 503. */
  cliError?: CliError
  /**
   * For `devhub_unavailable`: how to log in to the Dev Hub again (R3.7). For
   * `org_unavailable` and `sandbox_not_authorized`: how to log in to that org (R11.7).
   */
  reconnect?: ReconnectPlan
  /** For `project_busy`: the operation that holds the Project_Lock (R8.8). */
  heldBy?: ProjectLockHolder
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: OrgLifecycleError }

/** How a route reads Org_Details: `refresh` reads the org again (R3.6). */
export type ReadOptions = {
  refresh?: boolean
  /**
   * Records each envelope for the route's `detail`, and returns the
   * Stored_Copy when a read fails while one exists (R3.8, R7.1).
   */
  detail?: DetailCollector
}

/** Options of one Org_Detail read through `ServiceContext.detail`. */
export type DetailOptions = GetOptions & { detail?: DetailCollector }

export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

export function fail<T = never>(code: OrgLifecycleErrorCode, message: string, extra: Partial<OrgLifecycleError> = {}): Result<T> {
  return { ok: false, error: { ...extra, code, message: redactText(message) } }
}

/** The CliError behind a thrown gateway or registry failure. */
export function toCliError(error: unknown): CliError {
  if (error instanceof OrgGatewayError) return error.error
  const message = error instanceof Error && error.message ? error.message : String(error)
  const name = error instanceof Error ? error.name : 'Error'
  return { kind: 'command_failed', name, message: redactText(message) }
}

/** Maps a thrown gateway error to `unknown_org` or `cli_error`. */
export function gatewayFailure<T = never>(error: unknown): Result<T> {
  if (error instanceof UnknownOrgError) return fail('unknown_org', error.message)
  const cliError = toCliError(error)
  return fail('cli_error', cliError.message, { cliError })
}

// ---------------------------------------------------------------------------
// Views

export type DevHubAvailability =
  | { available: true }
  | {
      available: false
      /** `org_list_failed`: `sf org list` could not be read, so availability is unknown. */
      reason: 'not_authorized' | 'disconnected' | 'org_list_failed'
      message: string
      loginCommand: string | null
    }

export type DevHubQuota = QuotaView & {
  /** Whether a creation is allowed, and which limits are exhausted (R4.6). */
  gate: CreationGate
  /** When the limits were read (ISO 8601); older than now when served from the cache. */
  readAt: string
  /** The Dev_Hub_Quota's Read_Time and refresh state (org-metadata-cache R2.4). */
  detail?: DetailMeta
}

/** One section of the Dev Hub view: a value, or the error that stopped it (R4.7). */
export type Section<T> = { ok: true; value: T } | { ok: false; error: OrgLifecycleError }

export type DevHubView = {
  mode: OrgSourceMode
  /** The Designated_Dev_Hub of the current mode, or null when none is set (R3.8). */
  designation: {
    username: string
    alias: string | null
    designatedAt: string
    /** The active Environment saved for the Dev Hub, if any. */
    environmentId: string | null
  } | null
  /** Null when no Dev Hub is designated. */
  availability: DevHubAvailability | null
  /** Set when the designated Dev Hub is unavailable (R3.7). */
  reconnect: ReconnectPlan | null
  /** Null when no Dev Hub is designated or it is unavailable. */
  quota: Section<DevHubQuota> | null
  /** Null when no Dev Hub is designated or it is unavailable. */
  scratchOrgs: Section<ScratchOrgRow[]> | null
  /** The Scratch_Org_List's Read_Time and refresh state, when it was read (R2.4). */
  scratchOrgsDetail?: DetailMeta
  /** The oldest Read_Time and combined refresh state of every Org_Detail in the view. */
  detail?: DetailMeta
}

// ---------------------------------------------------------------------------
// Dependencies and context

export type OrgLifecycleServiceDeps = {
  gateway?: () => Promise<OrgLifecycleGateway>
  storage?: () => Storage
  registry?: () => OrgRegistry
  /** Which mode's records to use. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** Clock in milliseconds. */
  now?: () => number
  /**
   * Where the Dev_Hub_Quota, Scratch_Org_List, and Sandbox_List are stored.
   * With injected storage, mode, or clock, a service over that storage, mode,
   * and clock; otherwise the process-wide `getOrgDetailService()`.
   */
  orgDetails?: () => OrgDetailService
  /** Data_Directory that holds the Default_Definition. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** Recorded on Org_Operations this process runs itself. Defaults to `processSyncOwnerId()`. */
  ownerId?: () => string
  /** The Project_Lock taken by Scratch_Push and Scratch_Pull (R8.8, R8.9). Defaults to `getProjectLock()`. */
  lock?: () => ProjectLock
  /**
   * Receives each background task (a push or pull) after it starts. The task
   * never rejects. Tests use it to wait for completion; the default ignores it.
   */
  background?: (task: Promise<void>) => void
}

/** What every operation group shares. */
export type ServiceContext = {
  gateway: () => Promise<OrgLifecycleGateway>
  storage: () => Storage
  registry: () => OrgRegistry
  mode: () => OrgSourceMode
  now: () => number
  orgDetails: () => OrgDetailService
  /**
   * Reads one Org_Detail through the OrgDetailService. When a read fails while
   * a Stored_Copy exists, returns the copy if `options.detail` is given (for
   * routes, R3.8) and otherwise rethrows the gateway error, so internal
   * callers see the same failures as before the store existed.
   */
  detail<K extends DetailKind>(
    key: DetailKey<K>,
    load: () => Promise<DetailValue[K]>,
    options?: DetailOptions,
  ): Promise<DetailEnvelope<DetailValue[K]>>
  /** Marks one Org_Detail stale; a store failure is ignored. */
  invalidateDetail(key: DetailKey): Promise<void>
  dataDir: () => string
  ownerId: () => string
  lock: () => ProjectLock
  background: (task: Promise<void>) => void
  /** Active Environments of the current mode. */
  activeEnvironments(): Promise<Environment[]>
  /** The Designated_Dev_Hub with its availability, read against `sf org list`. */
  resolveDevHub(options?: ReadOptions): Promise<ResolvedDevHub>
  /** Like `resolveDevHub`, but fails with `devhub_missing` or `devhub_unavailable`. */
  requireAvailableDevHub(): Promise<Result<{ username: string; orgs: AuthorizedOrg[]; environments: Environment[] }>>
}

export type ResolvedDevHub =
  | { designated: false; orgs: AuthorizedOrg[] | null; environments: Environment[] }
  | {
      designated: true
      username: string
      designatedAt: string
      org: AuthorizedOrg | null
      environment: Environment | null
      /** Null when `sf org list` failed. */
      orgs: AuthorizedOrg[] | null
      environments: Environment[]
      availability: DevHubAvailability
      reconnect: ReconnectPlan | null
    }

const CONNECTED = 'Connected'

function devHubAvailability(
  username: string,
  org: AuthorizedOrg | null,
  env: Environment | null,
  orgs: AuthorizedOrg[] | null,
  listError: string | null,
): { availability: DevHubAvailability; reconnect: ReconnectPlan | null } {
  if (orgs === null) {
    return {
      availability: {
        available: false,
        reason: 'org_list_failed',
        message: `Could not read sf org list to check the Dev Hub ${username}: ${listError ?? 'unknown error'}`,
        loginCommand: null,
      },
      reconnect: null,
    }
  }
  if (org === null) {
    const target = { alias: env?.alias ?? null, username, orgType: env?.orgType ?? 'production', instanceUrl: env?.instanceUrl ?? null }
    return {
      availability: {
        available: false,
        reason: 'not_authorized',
        message: `The Dev Hub ${username} is not authorized in the Salesforce CLI. Reconnect it to create and delete scratch orgs.`,
        loginCommand: loginCommandFor(target),
      },
      reconnect: reconnectPlan(target),
    }
  }
  if (org.connectedStatus !== CONNECTED) {
    const target = {
      alias: org.alias ?? env?.alias ?? null,
      username,
      orgType: classifyOrg(org),
      instanceUrl: org.instanceUrl ?? env?.instanceUrl ?? null,
    }
    return {
      availability: {
        available: false,
        reason: 'disconnected',
        message: `The Dev Hub ${username} is not connected (status: ${org.connectedStatus}). Reconnect it to create and delete scratch orgs.`,
        loginCommand: loginCommandFor(target),
      },
      reconnect: reconnectPlan(target),
    }
  }
  return { availability: { available: true }, reconnect: null }
}

function createContext(deps: OrgLifecycleServiceDeps): ServiceContext {
  const gateway = deps.gateway ?? getOrgLifecycleGateway
  const storage = deps.storage ?? getStorage
  const registry = deps.registry ?? getOrgRegistry
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? Date.now
  // Same rule as the org registry: injected storage, mode, or clock keep the
  // Org_Details in that storage under that mode and clock.
  const injected = deps.storage !== undefined || deps.mode !== undefined || deps.now !== undefined
  const orgDetails =
    deps.orgDetails ??
    (injected
      ? (() => {
          const service = createOrgDetailService({
            store: () => storage().orgDetails,
            mode,
            now: deps.now ? () => new Date(now()) : undefined,
          })
          return () => service
        })()
      : getOrgDetailService)

  async function detail<K extends DetailKind>(
    key: DetailKey<K>,
    load: () => Promise<DetailValue[K]>,
    options: DetailOptions = {},
  ): Promise<DetailEnvelope<DetailValue[K]>> {
    const { detail: collector, ...get } = options
    return readDetail(key.kind, () => orgDetails().get(key.kind, key.scope, key.key, load, get), collector)
  }

  async function invalidateDetail(key: DetailKey): Promise<void> {
    await orgDetails()
      .invalidate(key.kind, key.scope, key.key)
      .catch(() => undefined)
  }

  async function resolveDevHub(options: ReadOptions = {}): Promise<ResolvedDevHub> {
    const [designation, environments] = await Promise.all([
      storage().devHubs.get(mode()),
      activeEnvironments(),
    ])
    let orgs: AuthorizedOrg[] | null = null
    let listError: string | null = null
    try {
      orgs = (await registry().listOrgs(options)).orgs
    } catch (error) {
      listError = toCliError(error).message
    }
    if (!designation) return { designated: false, orgs, environments }

    const username = designation.username
    const org = orgs?.find((candidate) => candidate.username === username) ?? null
    const environment = environments.find((env) => env.username === username) ?? null
    const { availability, reconnect } = devHubAvailability(username, org, environment, orgs, listError)
    return {
      designated: true,
      username,
      designatedAt: designation.designatedAt,
      org,
      environment,
      orgs,
      environments,
      availability,
      reconnect,
    }
  }

  async function activeEnvironments(): Promise<Environment[]> {
    const current = mode()
    return (await storage().environments.list()).filter((env) => env.mode === current && env.removedAt === null)
  }

  async function requireAvailableDevHub(): Promise<
    Result<{ username: string; orgs: AuthorizedOrg[]; environments: Environment[] }>
  > {
    const hub = await resolveDevHub()
    if (!hub.designated) {
      return fail('devhub_missing', 'Choose a Dev Hub on the Orgs screen before working with scratch orgs.')
    }
    if (!hub.availability.available || hub.orgs === null) {
      const message = hub.availability.available ? 'The Dev Hub is unavailable.' : hub.availability.message
      return fail('devhub_unavailable', message, hub.reconnect ? { reconnect: hub.reconnect } : {})
    }
    return ok({ username: hub.username, orgs: hub.orgs, environments: hub.environments })
  }

  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const ownerId = deps.ownerId ?? processSyncOwnerId
  const lock = deps.lock ?? getProjectLock
  const background = deps.background ?? (() => undefined)

  return {
    gateway,
    storage,
    registry,
    mode,
    now,
    orgDetails,
    detail,
    invalidateDetail,
    dataDir,
    ownerId,
    lock,
    background,
    activeEnvironments,
    resolveDevHub,
    requireAvailableDevHub,
  }
}

// ---------------------------------------------------------------------------
// Dev Hub operations (R3, R4, R5)

export type DevHubOperations = {
  getDevHub(options?: ReadOptions): Promise<DevHubView>
  designateDevHub(username: string): Promise<Result<DevHubView>>
  clearDevHub(): Promise<void>
  readQuota(options?: ReadOptions): Promise<Result<DevHubQuota>>
  openOrg(org: string): Promise<Result<null>>
  /**
   * Marks the stored quota and scratch org list of one Dev Hub stale, or of
   * the designated one when omitted (R4.5, org-metadata-cache R9.3). The next
   * creation gate reads it again. Runs in the background; a store failure is
   * ignored.
   */
  invalidateQuota(devHub?: string): void
}

/** The Dev_Hub_Quota of a Dev Hub username through the OrgDetailService. */
function readQuotaDetail(ctx: ServiceContext, devHub: string, options: DetailOptions = {}) {
  return ctx.detail(detailKeys.devHubQuota(devHub), async () => (await ctx.gateway()).readQuota(devHub), options)
}

/** The Dev Hub's `ActiveScratchOrg` records through the OrgDetailService. */
function readScratchOrgListDetail(ctx: ServiceContext, devHub: string, options: DetailOptions = {}) {
  return ctx.detail(
    detailKeys.scratchOrgList(devHub),
    async () => (await ctx.gateway()).listActiveScratchOrgs(devHub),
    options,
  )
}

/**
 * A scratch org creation or deletion changed the Dev Hub's counts and its
 * `ActiveScratchOrg` records: marks its Dev_Hub_Quota and Scratch_Org_List
 * stale (R4.5, org-metadata-cache R9.3). Store failures are ignored.
 */
async function invalidateScratchDetails(ctx: ServiceContext, devHub: string): Promise<void> {
  await Promise.all([
    ctx.invalidateDetail(detailKeys.devHubQuota(devHub)),
    ctx.invalidateDetail(detailKeys.scratchOrgList(devHub)),
  ])
}

function devHubOperations(ctx: ServiceContext): DevHubOperations {
  async function quotaFor(devHub: string, options: ReadOptions): Promise<Result<DevHubQuota>> {
    try {
      const stored = await readQuotaDetail(ctx, devHub, { refresh: options.refresh === true, detail: options.detail })
      return ok({
        ...quotaView(stored.value),
        gate: creationGate(stored.value),
        readAt: stored.readAt,
        detail: detailMeta(stored),
      })
    } catch (error) {
      return gatewayFailure(error)
    }
  }

  async function scratchOrgsFor(
    devHub: string,
    orgs: AuthorizedOrg[],
    environments: Environment[],
    options: ReadOptions,
  ): Promise<{ section: Result<ScratchOrgRow[]>; detail?: DetailMeta }> {
    try {
      const [stored, managed] = await Promise.all([
        readScratchOrgListDetail(ctx, devHub, { refresh: options.refresh === true, detail: options.detail }),
        ctx.storage().managedScratchOrgs.list(ctx.mode()),
      ])
      return {
        section: ok(joinScratchOrgs({ records: stored.value, orgList: orgs, managed, environments })),
        detail: detailMeta(stored),
      }
    } catch (error) {
      return { section: gatewayFailure(error) }
    }
  }

  /** The view; `refresh` reads the Org_List, quota, and scratch org list again (R3.5, R3.6). */
  async function getDevHub(options: ReadOptions = {}): Promise<DevHubView> {
    const view = await buildDevHubView(options)
    const detail = options.detail?.meta()
    return detail ? { ...view, detail } : view
  }

  async function buildDevHubView(options: ReadOptions): Promise<DevHubView> {
    const hub = await ctx.resolveDevHub(options)
    const mode = ctx.mode()
    if (!hub.designated) {
      return { mode, designation: null, availability: null, reconnect: null, quota: null, scratchOrgs: null }
    }
    const designation = {
      username: hub.username,
      alias: hub.org?.alias ?? hub.environment?.alias ?? null,
      designatedAt: hub.designatedAt,
      environmentId: hub.environment?.id ?? null,
    }
    if (!hub.availability.available || hub.orgs === null) {
      return { mode, designation, availability: hub.availability, reconnect: hub.reconnect, quota: null, scratchOrgs: null }
    }
    // Separate sections: a quota failure still shows the list, and the reverse (R4.7).
    const [quota, scratch] = await Promise.all([
      quotaFor(hub.username, options),
      scratchOrgsFor(hub.username, hub.orgs, hub.environments, options),
    ])
    const view: DevHubView = { mode, designation, availability: hub.availability, reconnect: null, quota, scratchOrgs: scratch.section }
    if (scratch.detail) view.scratchOrgsDetail = scratch.detail
    return view
  }

  return {
    getDevHub: (options) => getDevHub(options),

    async designateDevHub(username) {
      if (typeof username !== 'string' || username.trim() === '') {
        return fail('unknown_org', 'Choose an authorized org to use as the Dev Hub.')
      }
      const find = (orgs: AuthorizedOrg[]) =>
        orgs.find((org) => org.username === username) ?? orgs.find((org) => org.alias === username) ?? null
      let org: AuthorizedOrg | null
      try {
        org = find((await ctx.registry().listOrgs()).orgs)
        // A login moments ago may not be in the cached list yet.
        org ??= find((await ctx.registry().listOrgs({ refresh: true })).orgs)
      } catch (error) {
        return gatewayFailure(error)
      }
      if (!org) return fail('unknown_org', `${username} is not an authorized org. Connect it first.`)
      if (!org.isDevHub) {
        // R3.4: the stored designation is unchanged.
        return fail('not_dev_hub', `Dev Hub is not enabled in ${org.alias ?? org.username}. Enable it in Setup → Dev Hub.`)
      }
      const previous = await ctx.storage().devHubs.get(ctx.mode())
      // Only the OpenDeployer designation changes; `target-dev-hub` stays as it is (R3.5).
      await ctx.storage().devHubs.set(ctx.mode(), org.username)
      if (previous && previous.username !== org.username) await ctx.invalidateDetail(detailKeys.devHubQuota(previous.username))
      return ok(await getDevHub())
    },

    async clearDevHub() {
      const previous = await ctx.storage().devHubs.get(ctx.mode())
      // Managed_Scratch_Org records are kept (R3.6).
      await ctx.storage().devHubs.clear(ctx.mode())
      if (previous) await ctx.invalidateDetail(detailKeys.devHubQuota(previous.username))
    },

    async readQuota(options = {}) {
      const hub = await ctx.requireAvailableDevHub()
      if (!hub.ok) return { ok: false, error: hub.error }
      return quotaFor(hub.value.username, options)
    },

    async openOrg(org) {
      if (typeof org !== 'string' || org === '') return fail('unknown_org', 'Choose an authorized org to open.')
      try {
        // The gateway checks the org against `sf org list` (assertKnownOrg) and
        // discards the frontdoor URL, so no session URL reaches the caller (R5.6, R5.7).
        await (await ctx.gateway()).openOrg(org)
        return ok(null)
      } catch (error) {
        return gatewayFailure(error)
      }
    },

    invalidateQuota(devHub) {
      // Without a Dev Hub, the designated one of the current mode.
      const task = devHub !== undefined
        ? invalidateScratchDetails(ctx, devHub)
        : ctx
            .storage()
            .devHubs.get(ctx.mode())
            .then((designation) => (designation ? invalidateScratchDetails(ctx, designation.username) : undefined))
      void task.catch(() => undefined)
    },
  }
}

// ---------------------------------------------------------------------------
// Scratch org operations (R6, R7)

/** Who asked for an operation. Agents are gated before they reach the service (R13). */
export type Actor = { kind: 'user' } | { kind: 'agent'; sessionId: string }

/** The Default_Definition, or a JSON file inside a registered Local_Project (R6.2). */
export type ScratchDefinitionChoice =
  | { kind: 'default' }
  | { kind: 'project'; projectId: string; path: string }

export type CreateScratchInput = {
  alias: string
  /** Defaults to the Default_Definition. */
  definition?: ScratchDefinitionChoice
  /** Days until expiry; omitted means 7 (R6.4). */
  durationDays?: number | null
  /** Save the new org as an Environment with this label when it is ready (R6.14). */
  saveAsEnvironment?: { label: string } | null
  /** Push this Local_Project to the new org when it is ready (R6.15). */
  pushProjectId?: string | null
}

/** The `params` stored on a `scratch_create` Org_Operation; the monitor reads them. Never secrets. */
export type ScratchCreateParams = {
  devHub: string
  alias: string
  definitionFile: string
  definitionSource: 'default' | 'project'
  definitionProjectId: string | null
  edition: string
  durationDays: number
  saveAsLabel: string | null
  pushProjectId: string | null
  agentSessionId: string | null
}

export type DeleteOutcome =
  | {
      target: string
      ok: true
      username: string
      /** `cli`: `sf org delete scratch` (R7.2); `record`: the `ActiveScratchOrg` record (R7.3). */
      method: 'cli' | 'record'
      operationId: string
      /** The Environment that was removed (R7.6), or null when none was saved. */
      environmentId: string | null
    }
  | {
      target: string
      ok: false
      username: string | null
      error: OrgLifecycleError
      operationId: string | null
    }

export type CleanupResult = {
  /** Scratch org usernames whose local authorizations `sf org list --clean` removed (R7.9). */
  removed: string[]
  /** Ids of the Environments removed for those orgs. */
  removedEnvironments: string[]
}

export type ScratchOrgOperations = {
  createScratchOrg(input: CreateScratchInput, actor: Actor): Promise<Result<OrgOperation>>
  deleteScratchOrgs(targets: string[], actor: Actor): Promise<Result<DeleteOutcome[]>>
  cleanExpired(): Promise<Result<CleanupResult>>
}

const lower = (value: string) => value.toLowerCase()

function describeBlocker(label: string, blocker: Blocker): string {
  const what = blocker.kind === 'deployment' ? `the deployment "${blocker.name}"` : `the operation "${blocker.name}"`
  return `${label} is in use: ${what} is running. Wait until it finishes, then try again.`
}

function isTargetBusy(error: unknown): boolean {
  return error instanceof StorageConstraintError && error.constraint === 'org_operation_target_busy'
}

function errorMessage(error: unknown): string {
  return toCliError(error).message
}

/** Running deployments of this mode that read from or write to an org (R7.5, R11.10). */
async function runningDeploymentsOf(ctx: ServiceContext): Promise<GuardDeployment[]> {
  const current = ctx.mode()
  const running = (await ctx.storage().deployments.listRunning()).filter((d) => d.mode === current)
  const guards: GuardDeployment[] = []
  for (const d of running) {
    guards.push({ id: d.id, name: d.name, targetUsername: d.targetUsername })
    if (d.sourceUsername) guards.push({ id: d.id, name: d.name, targetUsername: d.sourceUsername })
  }
  return guards
}

/** An Authorized_Org from the latest `sf org list`, by username or alias; a second read skips the cache. */
async function findAuthorizedOrg(ctx: ServiceContext, org: unknown): Promise<Result<AuthorizedOrg>> {
  if (typeof org !== 'string' || org.trim() === '') return fail('unknown_org', 'Choose an authorized org.')
  const find = (orgs: AuthorizedOrg[]) =>
    orgs.find((o) => lower(o.username) === lower(org)) ?? orgs.find((o) => o.alias === org) ?? null
  try {
    const found = find((await ctx.registry().listOrgs()).orgs) ?? find((await ctx.registry().listOrgs({ refresh: true })).orgs)
    if (!found) return fail('unknown_org', `${org} is not an authorized org. Connect it first.`)
    return ok(found)
  } catch (error) {
    return gatewayFailure(error)
  }
}

/** Inserts an Org_Operation, mapping the unique-index race to `org_busy` (R12.4). */
async function insertOperation(
  ctx: ServiceContext,
  input: Parameters<Storage['orgOperations']['create']>[0],
  label: string,
): Promise<Result<OrgOperation>> {
  try {
    return ok(await ctx.storage().orgOperations.create(input))
  } catch (error) {
    if (isTargetBusy(error)) return fail('org_busy', `${label} is in use: another operation for it is already running.`)
    throw error
  }
}

function scratchOrgOperations(ctx: ServiceContext): ScratchOrgOperations {
  async function activeOperations(): Promise<OrgOperation[]> {
    return ctx.storage().orgOperations.listActive(ctx.mode())
  }

  const runningDeployments = () => runningDeploymentsOf(ctx)

  async function resolveScratchDefinition(choice: ScratchDefinitionChoice): Promise<Result<ResolvedDefinition>> {
    try {
      if (choice.kind === 'default') return ok(await resolveDefinition({ kind: 'default', dataDir: ctx.dataDir() }))
      const project = typeof choice.projectId === 'string' ? await ctx.storage().projects.get(choice.projectId) : null
      if (!project || project.mode !== ctx.mode()) {
        return fail('invalid_definition', 'The project of the scratch org definition file is not registered.', {
          rule: 'not_found',
        })
      }
      return ok(await resolveDefinition({ kind: 'project', projectRoot: project.root, path: choice.path }))
    } catch (error) {
      if (error instanceof DefinitionError) return fail('invalid_definition', error.message, { rule: error.problem })
      throw error
    }
  }

  async function createScratchOrg(input: CreateScratchInput, actor: Actor): Promise<Result<OrgOperation>> {
    // 1. Dev Hub designated and available (R3.8, R3.9).
    const hub = await ctx.requireAvailableDevHub()
    if (!hub.ok) return { ok: false, error: hub.error }
    const devHub = hub.value.username

    // 2. Alias (Org_Alias rules, unique among Authorized_Orgs).
    const existingAliases = hub.value.orgs.flatMap((org) => (org.alias ? [org.alias] : []))
    const alias = validateOrgAlias(typeof input.alias === 'string' ? input.alias : '', existingAliases)
    if (!alias.ok) return fail('invalid_alias', alias.message, { rule: alias.rule })

    // 3. Duration (R6.4, R6.5).
    const duration = validateDuration(input.durationDays)
    if (!duration.ok) return fail('invalid_duration', duration.message, { rule: duration.rule })

    // 4. Definition (R6.2, R6.6, R6.7).
    const choice = input.definition ?? { kind: 'default' }
    const definition = await resolveScratchDefinition(choice)
    if (!definition.ok) return definition

    // 5. Environment label, checked before anything starts (R6.8).
    let saveAsLabel: string | null = null
    if (input.saveAsEnvironment) {
      const labels = (await ctx.activeEnvironments()).map((env) => env.label)
      const label = validateLabel(String(input.saveAsEnvironment.label ?? ''), labels)
      if (!label.ok) return fail('invalid_label', label.message, { rule: label.rule })
      saveAsLabel = label.label
    }

    // The follow-up push project must be registered in this mode (R6.15).
    const pushProjectId = input.pushProjectId ?? null
    if (pushProjectId !== null) {
      const project = await ctx.storage().projects.get(pushProjectId)
      if (!project || project.mode !== ctx.mode()) {
        return fail('unknown_project', 'The project to push to the new scratch org is not registered.')
      }
    }

    // 6. Quota gate (R4.6, R6.9).
    let gate: CreationGate
    try {
      // A stale copy (older than its limit, or marked stale after a creation or
      // deletion) is read again and awaited, so it cannot let a creation through.
      gate = creationGate((await readQuotaDetail(ctx, devHub, { awaitStale: true })).value)
    } catch (error) {
      return gatewayFailure(error)
    }
    if (!gate.allowed) return fail('quota_exhausted', gate.message, { exhausted: gate.exhausted })

    // One Active_Org_Operation per target (R12.4); the unique index catches races.
    const target: OrgTarget = { kind: 'alias', alias: alias.value }
    const blocker = findBlocker(target, await activeOperations(), [])
    if (blocker) return fail('org_busy', describeBlocker(alias.value, blocker), { blocker })

    const params: ScratchCreateParams = {
      devHub,
      alias: alias.value,
      definitionFile: definition.value.path,
      definitionSource: choice.kind,
      definitionProjectId: choice.kind === 'project' ? choice.projectId : null,
      edition: definition.value.edition,
      durationDays: duration.value,
      saveAsLabel,
      pushProjectId,
      agentSessionId: actor.kind === 'agent' ? actor.sessionId : null,
    }
    let operation: OrgOperation
    try {
      operation = await ctx.storage().orgOperations.create({
        mode: ctx.mode(),
        kind: 'scratch_create',
        status: 'pending',
        targetKey: targetKey(target),
        targetLabel: alias.value,
        parentOrg: devHub,
        projectId: pushProjectId,
        params,
        actor: actor.kind satisfies OrgOperationActor,
      })
    } catch (error) {
      if (isTargetBusy(error)) {
        return fail('org_busy', `${alias.value} is in use: another operation for it is already running.`)
      }
      throw error
    }

    // R6.10: start `sf org create scratch --async` and store the job id.
    let jobId: string
    try {
      jobId = (
        await (await ctx.gateway()).startScratchCreate({
          devHub,
          alias: alias.value,
          definitionFile: definition.value.path,
          durationDays: duration.value,
        })
      ).jobId
    } catch (error) {
      // R6.16: the operation fails with the CLI's message; a final status discards the quota (R4.5).
      await ctx.storage().orgOperations.update(operation.id, { status: 'failed', errorMessage: errorMessage(error) })
      await invalidateScratchDetails(ctx, devHub)
      const failure = gatewayFailure<OrgOperation>(error)
      if (!failure.ok) failure.error.operationId = operation.id
      return failure
    }
    const running = await ctx.storage().orgOperations.update(operation.id, { status: 'running', jobRef: jobId })
    // The Dev Hub's counts changed; a stale stored quota must not let another creation through.
    await invalidateScratchDetails(ctx, devHub)
    return ok(running)
  }

  async function deleteScratchOrgs(targets: string[], actor: Actor): Promise<Result<DeleteOutcome[]>> {
    // Deletion is disabled while the Dev Hub is missing or unavailable (R3.9).
    const hub = await ctx.requireAvailableDevHub()
    if (!hub.ok) return { ok: false, error: hub.error }
    const devHub = hub.value.username
    const orgs = hub.value.orgs
    const managed = (await ctx.storage().managedScratchOrgs.list(ctx.mode())).filter((row) => row.deletedAt === null)

    // The Dev Hub's ActiveScratchOrg records, read once and only when a target is not authorized locally.
    let records: Promise<Result<{ id: string; username: string }[]>> | null = null
    const loadRecords = () =>
      (records ??= (async () => {
        try {
          // A deletion follows, so the records are read from the Dev Hub, not a stored copy (R5).
          return ok((await readScratchOrgListDetail(ctx, devHub, { refresh: true })).value)
        } catch (error) {
          return gatewayFailure<{ id: string; username: string }[]>(error)
        }
      })())

    const outcomes: DeleteOutcome[] = []
    let anySucceeded = false
    const failed = (target: string, username: string | null, error: OrgLifecycleError, operationId: string | null = null) =>
      outcomes.push({ target, ok: false, username, error, operationId })

    // R7.4: each target separately, each with its own outcome, in input order.
    for (const target of targets) {
      if (typeof target !== 'string' || target.trim() === '') {
        failed(String(target), null, { code: 'unknown_org', message: 'Choose a scratch org to delete.' })
        continue
      }
      const listed =
        orgs.find((org) => lower(org.username) === lower(target)) ?? orgs.find((org) => org.alias === target) ?? null
      if (listed && !listed.isScratch) {
        failed(target, listed.username, {
          code: 'not_scratch_org',
          message: `${listed.alias ?? listed.username} is not a scratch org. Only scratch orgs can be deleted here.`,
        })
        continue
      }
      const managedRow =
        managed.find((row) => lower(row.username) === lower(listed?.username ?? target)) ??
        (listed ? undefined : managed.find((row) => row.alias === target))
      let username = listed?.username ?? managedRow?.username ?? target
      let recordId: string | null = null
      if (!listed) {
        const loaded = await loadRecords()
        if (!loaded.ok) {
          failed(target, username, loaded.error)
          continue
        }
        const record = loaded.value.find((row) => lower(row.username) === lower(username))
        if (record) {
          recordId = record.id
          username = record.username
        }
      }
      const plan: DeletionPlan = planDeletion({ username, recordId }, orgs)
      if (plan.kind === 'not_found') {
        failed(target, null, {
          code: 'unknown_org',
          message: `${target} is not authorized in the Salesforce CLI, and the Dev Hub has no active scratch org with that username.`,
        })
        continue
      }

      // R7.5: refuse while a deployment or another Org_Operation uses the org.
      const label = listed?.alias ?? managedRow?.alias ?? username
      const orgTarget: OrgTarget = { kind: 'org', username }
      const blocker = findBlocker(orgTarget, await activeOperations(), await runningDeployments())
      if (blocker) {
        failed(target, username, { code: 'org_busy', message: describeBlocker(label, blocker), blocker })
        continue
      }

      let operation: OrgOperation
      try {
        operation = await ctx.storage().orgOperations.create({
          mode: ctx.mode(),
          kind: 'scratch_delete',
          status: 'running',
          targetKey: targetKey(orgTarget),
          relatedKeys: label !== username ? [targetKey({ kind: 'alias', alias: label })] : [],
          targetLabel: label,
          parentOrg: devHub,
          params: { username, method: plan.kind, recordId: plan.kind === 'record' ? plan.recordId : null },
          actor: actor.kind,
          ownerId: ctx.ownerId(),
        })
      } catch (error) {
        if (isTargetBusy(error)) {
          failed(target, username, {
            code: 'org_busy',
            message: `${label} is in use: another operation for it is already running.`,
          })
          continue
        }
        throw error
      }

      try {
        const gateway = await ctx.gateway()
        if (plan.kind === 'cli') await gateway.deleteScratch(plan.org)
        else await gateway.deleteActiveScratchOrgRecord(devHub, plan.recordId)
      } catch (error) {
        // R7.10: report the CLI's message; the Environment and Managed_Scratch_Org stay as they are.
        await ctx.storage().orgOperations.update(operation.id, { status: 'failed', errorMessage: errorMessage(error) })
        await invalidateScratchDetails(ctx, devHub)
        const failure = gatewayFailure(error)
        if (!failure.ok) failed(target, username, { ...failure.error, operationId: operation.id }, operation.id)
        continue
      }

      // R7.6: remove the saved Environment; storage keeps the row for existing deployments.
      const environment = (await ctx.activeEnvironments()).find((env) => lower(env.username) === lower(username)) ?? null
      if (environment) await ctx.registry().remove(environment.id)
      // R7.7: mark the Managed_Scratch_Org deleted.
      await ctx.storage().managedScratchOrgs.markDeleted(
        ctx.mode(),
        managedRow?.username ?? username,
        new Date(ctx.now()).toISOString(),
      )
      // R4.5, org-metadata-cache R9.3: a deletion reached a Final_Status.
      await invalidateScratchDetails(ctx, devHub)
      await ctx.storage().orgOperations.update(operation.id, {
        status: 'succeeded',
        result: { method: plan.kind, environmentId: environment?.id ?? null },
      })
      anySucceeded = true
      outcomes.push({
        target,
        ok: true,
        username,
        method: plan.kind,
        operationId: operation.id,
        environmentId: environment?.id ?? null,
      })
    }

    if (anySucceeded) {
      // Read `sf org list` (R8.3) and the Dev Hub's ActiveScratchOrg records again so the next list
      // stops showing deleted orgs. The records need a Refresh, not only the stale mark above: a
      // stale copy is still returned once, and a deleted org's record row would stay in the list
      // until the Background_Refresh finished (R9.3). A failure here changes no outcome; the
      // copy then stays marked stale.
      await Promise.all([
        ctx.registry().listOrgs({ refresh: true }).catch(() => undefined),
        readScratchOrgListDetail(ctx, devHub, { refresh: true }).catch(() => undefined),
      ])
    }
    return ok(outcomes)
  }

  async function cleanExpired(): Promise<Result<CleanupResult>> {
    let before: AuthorizedOrg[]
    let after: AuthorizedOrg[]
    try {
      // R7.8, R7.9: read `sf org list` before and after `sf org list --clean`.
      before = (await ctx.registry().listOrgs({ refresh: true })).orgs
      await (await ctx.gateway()).cleanExpired()
      after = (await ctx.registry().listOrgs({ refresh: true })).orgs
    } catch (error) {
      return gatewayFailure(error)
    }
    const removed = cleanupDiff(before, after)
    const removedKeys = new Set(removed.map(lower))
    const removedEnvironments: string[] = []
    for (const env of await ctx.activeEnvironments()) {
      if (!removedKeys.has(lower(env.username))) continue
      const result = await ctx.registry().remove(env.id)
      if (result.ok) removedEnvironments.push(env.id)
    }
    return ok({ removed, removedEnvironments })
  }

  return { createScratchOrg, deleteScratchOrgs, cleanExpired }
}

// ---------------------------------------------------------------------------
// Push, pull, and test runs (R8, R9)

export type PushPullRequest = {
  projectId: string
  /** Username or alias of the Scratch_Org. */
  org: string
  /** Rerun after Source_Conflicts with `--ignore-conflicts` (R8.6, R8.7). */
  ignoreConflicts?: boolean
}

/** The `params` stored on a `push` or `pull` Org_Operation. */
export type PushPullParams = {
  projectId: string
  org: string
  ignoreConflicts: boolean
  agentSessionId: string | null
}

export type StartTestsRequest = {
  /** Username or alias of a scratch org or sandbox. */
  org: string
  level?: 'RunLocalTests'
  classNames?: string[]
}

/** The `params` stored on a `test_run` Org_Operation; the monitor reads `org`. */
export type TestRunParams = {
  org: string
  level: 'RunLocalTests' | null
  classNames: string[] | null
  agentSessionId: string | null
}

/**
 * `result` of a finished push or pull. A failed push or pull stores
 * `conflicts` (R8.6) or, for a push, `errors` (R8.3).
 */
export type PushOperationResult =
  | { deployed: Extract<PushResult, { ok: true }>['deployed'] }
  | { conflicts: SourceConflict[] }
  | { errors: ComponentError[] }
export type PullOperationResult = { files: Extract<PullResult, { ok: true }>['files'] } | { conflicts: SourceConflict[] }

export type SourceOperations = {
  push(input: PushPullRequest, actor: Actor): Promise<Result<OrgOperation>>
  pull(input: PushPullRequest, actor?: Actor): Promise<Result<OrgOperation>>
  startTests(input: StartTestsRequest, actor: Actor): Promise<Result<OrgOperation>>
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function sourceOperations(ctx: ServiceContext): SourceOperations {
  const findOrg = (org: unknown) => findAuthorizedOrg(ctx, org)
  const insert = (input: Parameters<Storage['orgOperations']['create']>[0], label: string) =>
    insertOperation(ctx, input, label)

  async function busyCheck(target: OrgTarget, label: string): Promise<Result<null>> {
    const blocker = findBlocker(target, await ctx.storage().orgOperations.listActive(ctx.mode()), [])
    return blocker ? fail('org_busy', describeBlocker(label, blocker), { blocker }) : ok(null)
  }

  async function runPushOrPull(
    kind: 'push' | 'pull',
    input: PushPullRequest,
    actor: Actor,
  ): Promise<Result<OrgOperation>> {
    const projectId = typeof input?.projectId === 'string' ? input.projectId : ''
    const project = projectId ? await ctx.storage().projects.get(projectId) : null
    if (!project || project.mode !== ctx.mode()) {
      return fail('unknown_project', `The project to ${kind} is not registered.`)
    }

    // R8.1: Scratch_Push and Scratch_Pull only for orgs the CLI reports as scratch orgs.
    const found = await findOrg(input.org)
    if (!found.ok) return found
    const org = found.value
    const label = org.alias ?? org.username
    if (!org.isScratch) {
      return fail('not_scratch_org', `${label} is not a scratch org. Push and pull work only with scratch orgs.`)
    }

    const target: OrgTarget = { kind: 'org', username: org.username }
    const busy = await busyCheck(target, label)
    if (!busy.ok) return busy

    // R8.8, R8.9: hold the Project_Lock for the whole run; refuse when another operation holds it.
    const handle = await ctx.lock().acquire(project.id, `scratch ${kind} ${label}`)
    if (!handle.ok) return fail('project_busy', describeProjectBusy(handle), { heldBy: handle.heldBy })

    const ignoreConflicts = input.ignoreConflicts === true
    const params: PushPullParams = {
      projectId: project.id,
      org: org.username,
      ignoreConflicts,
      agentSessionId: actor.kind === 'agent' ? actor.sessionId : null,
    }
    let operation: Result<OrgOperation>
    try {
      operation = await insert(
        {
          mode: ctx.mode(),
          kind,
          status: 'running',
          targetKey: targetKey(target),
          relatedKeys: org.alias ? [targetKey({ kind: 'alias', alias: org.alias })] : [],
          targetLabel: label,
          projectId: project.id,
          params,
          actor: actor.kind,
          // Non-resumable: the startup sweep skips rows whose owner is still live (R12.8).
          ownerId: ctx.ownerId(),
        },
        label,
      )
    } catch (error) {
      await handle.release()
      throw error
    }
    if (!operation.ok) {
      await handle.release()
      return operation
    }
    const id = operation.value.id

    // Runs in this process without `--async`, so Source_Tracking is updated when the command ends.
    const task = (async () => {
      try {
        const gateway = await ctx.gateway()
        const pushPullInput = { org: org.username, projectRoot: project.root, ignoreConflicts }
        const outcome: PushResult | PullResult =
          kind === 'push' ? await gateway.push(pushPullInput) : await gateway.pull(pushPullInput)
        if (outcome.ok) {
          // R8.3, R8.5: deployed components, or retrieved files relative to the Project_Root.
          const result = 'deployed' in outcome ? { deployed: outcome.deployed } : { files: outcome.files }
          await ctx.storage().orgOperations.update(id, { status: 'succeeded', result })
        } else if ('conflicts' in outcome) {
          // R8.6: list the conflicts; the screen offers a rerun with `ignoreConflicts: true` (R8.7).
          await ctx.storage().orgOperations.update(id, {
            status: 'failed',
            result: { conflicts: outcome.conflicts },
            errorMessage: redactText(
              `${plural(outcome.conflicts.length, 'component')} changed both in the project and in ${label}. ` +
                `Run the ${kind} again ignoring conflicts to overwrite them.`,
            ),
          })
        } else {
          // R8.3: each component error with its component, file, line, and problem.
          await ctx.storage().orgOperations.update(id, {
            status: 'failed',
            result: { errors: outcome.errors },
            errorMessage: redactText(`The push to ${label} failed with ${plural(outcome.errors.length, 'component error')}.`),
          })
        }
      } catch (error) {
        await ctx.storage()
          .orgOperations.update(id, { status: 'failed', errorMessage: errorMessage(error) })
          .catch(() => undefined)
      } finally {
        await handle.release()
      }
    })()
    ctx.background(task)
    return operation
  }

  async function startTests(input: StartTestsRequest, actor: Actor): Promise<Result<OrgOperation>> {
    // R9.1: only scratch orgs and sandboxes.
    const found = await findOrg(input?.org)
    if (!found.ok) return found
    const org = found.value
    const label = org.alias ?? org.username
    if (!org.isScratch && !org.isSandbox) {
      return fail('not_test_org', `${label} is not a scratch org or sandbox. Run tests only in a scratch org or sandbox.`)
    }

    // R9.2, R9.3: either RunLocalTests or a list of valid Apex test class names.
    const hasClasses = input.classNames !== undefined && input.classNames !== null
    if (hasClasses === (input.level !== undefined && input.level !== null)) {
      return fail('invalid_class_name', 'Choose either the RunLocalTests test level or a list of Apex test classes.', {
        rule: 'selection',
      })
    }
    let selection: { level: 'RunLocalTests' } | { classNames: string[] }
    if (hasClasses) {
      if (!Array.isArray(input.classNames) || input.classNames.length === 0) {
        return fail('invalid_class_name', 'Choose at least one Apex test class.', { rule: 'empty' })
      }
      for (const name of input.classNames) {
        const check = validateApexClassName(typeof name === 'string' ? name : String(name))
        if (!check.ok) return fail('invalid_class_name', check.message, { rule: check.rule })
      }
      selection = { classNames: [...input.classNames] }
    } else {
      if (input.level !== 'RunLocalTests') {
        return fail('invalid_class_name', 'The test level must be RunLocalTests.', { rule: 'level' })
      }
      selection = { level: 'RunLocalTests' }
    }

    const target: OrgTarget = { kind: 'org', username: org.username }
    const busy = await busyCheck(target, label)
    if (!busy.ok) return busy

    const params: TestRunParams = {
      org: org.username,
      level: 'level' in selection ? selection.level : null,
      classNames: 'classNames' in selection ? selection.classNames : null,
      agentSessionId: actor.kind === 'agent' ? actor.sessionId : null,
    }
    const inserted = await insert(
      {
        mode: ctx.mode(),
        kind: 'test_run',
        status: 'pending',
        targetKey: targetKey(target),
        relatedKeys: org.alias ? [targetKey({ kind: 'alias', alias: org.alias })] : [],
        targetLabel: label,
        params,
        actor: actor.kind,
      },
      label,
    )
    if (!inserted.ok) return inserted
    const id = inserted.value.id

    // R9.4: start without waiting and store the test run id; the monitor polls it (R9.5).
    let testRunId: string
    try {
      const testInput: TestRunInput = { org: org.username, ...selection }
      testRunId = (await (await ctx.gateway()).startTests(testInput)).testRunId
    } catch (error) {
      await ctx.storage().orgOperations.update(id, { status: 'failed', errorMessage: errorMessage(error) })
      const failure = gatewayFailure<OrgOperation>(error)
      if (!failure.ok) failure.error.operationId = id
      return failure
    }
    return ok(await ctx.storage().orgOperations.update(id, { status: 'running', jobRef: testRunId }))
  }

  return {
    push: (input, actor) => runPushOrPull('push', input, actor),
    pull: (input, actor = { kind: 'user' }) => runPushOrPull('pull', input, actor),
    startTests,
  }
}

// ---------------------------------------------------------------------------
// Sandboxes (R10, R11)

/** One listed Sandbox with its local authorization and Environment. */
export type SandboxView = SandboxRow & {
  /** The sandbox's username when it is authorized in the Salesforce_CLI, else null (R11.7). */
  username: string | null
  /** The active Environment saved for the sandbox, if any. */
  environmentId: string | null
}

export type CreateSandboxInput = {
  /** Username or alias of the Production_Org. */
  productionOrg: string
  name: string
  licenseType: SandboxLicenseType
  description?: string | null
  /** Org_Alias for the sandbox once it is authorized. */
  alias?: string | null
  /** An existing Sandbox of the same Production_Org to clone. */
  sourceSandboxName?: string | null
  /** Save the sandbox as an Environment with this label when it is ready (R10.9). */
  saveAsEnvironment?: { label: string } | null
  /** The Local_User confirmed the Production_Org, name, and license type (R10.5). */
  confirmed: boolean
}

export type SandboxActionInput = {
  /** Username or alias of the Production_Org. */
  productionOrg: string
  name: string
  /** The Sandbox_Name as the Local_User typed it; must equal `name` exactly (R11.1, R11.5, R11.9). */
  typedName: string
}

/** The `params` stored on a `sandbox_create` Org_Operation; the monitor reads them. Never secrets. */
export type SandboxCreateParams = {
  productionOrg: string
  productionOrgId: string
  name: string
  licenseType: SandboxLicenseType
  description: string | null
  alias: string | null
  sourceSandboxName: string | null
  saveAsLabel: string | null
}

/** The `params` stored on a `sandbox_refresh` or `sandbox_delete` Org_Operation. */
export type SandboxActionParams = {
  productionOrg: string
  productionOrgId: string
  name: string
  /** The sandbox's authorized username when known. */
  username: string | null
}

export type SandboxOperations = {
  /** With `options.detail`, records the Sandbox_List envelope and returns a Stored_Copy on failure (R3.8). */
  listSandboxes(productionOrg: string, options?: ReadOptions): Promise<Result<SandboxView[]>>
  createSandbox(input: CreateSandboxInput): Promise<Result<OrgOperation>>
  refreshSandbox(input: SandboxActionInput): Promise<Result<OrgOperation>>
  deleteSandbox(input: SandboxActionInput): Promise<Result<OrgOperation>>
  /**
   * Marks the stored Sandbox_List of a Production_Org username stale, after a
   * sandbox creation, refresh, or deletion (org-metadata-cache R9.4). Runs in
   * the background; a store failure is ignored.
   */
  invalidateSandboxList(productionOrg: string): void
}

function sandboxOperations(ctx: ServiceContext): SandboxOperations {
  /** A connected Production_Org from `sf org list` (R10.1, R10.6). */
  async function requireProductionOrg(value: unknown): Promise<Result<AuthorizedOrg>> {
    const found = await findAuthorizedOrg(ctx, value)
    if (!found.ok) return found
    const org = found.value
    const label = org.alias ?? org.username
    if (classifyOrg(org) !== 'production') {
      return fail('not_production_org', `${label} is not a production org. Sandboxes are created and managed from a production org.`)
    }
    if (org.connectedStatus !== CONNECTED) {
      const env = (await ctx.activeEnvironments()).find((e) => lower(e.username) === lower(org.username)) ?? null
      return fail(
        'org_unavailable',
        `${label} is not connected (status: ${org.connectedStatus}). Reconnect it to manage its sandboxes.`,
        {
          reconnect: reconnectPlan({
            alias: org.alias ?? env?.alias ?? null,
            username: org.username,
            orgType: 'production',
            instanceUrl: org.instanceUrl ?? env?.instanceUrl ?? null,
          }),
        },
      )
    }
    return ok(org)
  }

  const productionKey = (prod: AuthorizedOrg) => prod.orgId ?? prod.username

  /** Marks the Production_Org's Sandbox_List stale (R9.4). Never throws. */
  async function forgetSandboxes(productionUsername: string): Promise<void> {
    try {
      await ctx.invalidateDetail(detailKeys.sandboxList(productionUsername))
    } catch {
      // An empty username cannot be keyed; nothing was stored for it.
    }
  }

  /** The Sandbox_List of a Production_Org through the OrgDetailService. */
  async function readSandboxes(prod: AuthorizedOrg, options: DetailOptions = {}): Promise<Result<SandboxRow[]>> {
    try {
      const { infos, processes } = (
        await ctx.detail(
          detailKeys.sandboxList(prod.username),
          async () => (await ctx.gateway()).listSandboxes(prod.username),
          options,
        )
      ).value
      return ok(joinSandboxes(infos, processes))
    } catch (error) {
      return gatewayFailure(error)
    }
  }

  /** The authorized username of sandbox `name`, reading `sf org list` again when the cached list lacks it. */
  async function sandboxUsername(prod: AuthorizedOrg, name: string): Promise<Result<string | null>> {
    try {
      const cached = findSandboxUsername((await ctx.registry().listOrgs()).orgs, name, prod.username)
      if (cached) return ok(cached)
      return ok(findSandboxUsername((await ctx.registry().listOrgs({ refresh: true })).orgs, name, prod.username))
    } catch (error) {
      return gatewayFailure(error)
    }
  }

  /** R11.10: an Active_Org_Operation on the sandbox, or a deployment or operation on its org. */
  async function sandboxBlocker(target: OrgTarget, username: string | null): Promise<Blocker | null> {
    const active = await ctx.storage().orgOperations.listActive(ctx.mode())
    const blocker = findBlocker(target, active, [])
    if (blocker || username === null) return blocker
    return findBlocker({ kind: 'org', username }, active, await runningDeploymentsOf(ctx))
  }

  /** Format and typed-confirmation checks; pure, so a mismatch starts nothing (R11.9). */
  function checkAction(input: SandboxActionInput): Result<string> {
    const name = typeof input?.name === 'string' ? input.name : ''
    const format = validateSandboxName(name, [])
    if (!format.ok) return fail('invalid_sandbox_name', format.message, { rule: format.rule })
    const typed = typeof input.typedName === 'string' ? input.typedName : ''
    const confirmation = checkTypedConfirmation(typed, name)
    if (!confirmation.ok) return fail('confirmation_mismatch', confirmation.message, { rule: confirmation.rule })
    return ok(name)
  }

  async function listSandboxes(productionOrg: string, options: ReadOptions = {}): Promise<Result<SandboxView[]>> {
    const prod = await requireProductionOrg(productionOrg)
    if (!prod.ok) return prod
    const rows = await readSandboxes(prod.value, { refresh: options.refresh === true, detail: options.detail })
    if (!rows.ok) return rows
    let orgs: AuthorizedOrg[]
    try {
      orgs = (await ctx.registry().listOrgs()).orgs
    } catch (error) {
      return gatewayFailure(error)
    }
    const environments = await ctx.activeEnvironments()
    return ok(
      rows.value.map((row) => {
        const username = findSandboxUsername(orgs, row.name, prod.value.username)
        const env = username ? environments.find((e) => lower(e.username) === lower(username)) : undefined
        return { ...row, username, environmentId: env?.id ?? null }
      }),
    )
  }

  async function createSandbox(input: CreateSandboxInput): Promise<Result<OrgOperation>> {
    const prodResult = await requireProductionOrg(input?.productionOrg)
    if (!prodResult.ok) return prodResult
    const prod = prodResult.value

    if (!(SANDBOX_LICENSE_TYPES as readonly unknown[]).includes(input.licenseType)) {
      return fail('invalid_license_type', 'The license type must be DEVELOPER, DEVELOPER_PRO, PARTIAL, or FULL.', {
        rule: 'license_type',
      })
    }
    const description = validateSandboxDescription(input.description ?? null)
    if (!description.ok) return fail('invalid_description', description.message, { rule: description.rule })

    let orgs: AuthorizedOrg[]
    try {
      orgs = (await ctx.registry().listOrgs()).orgs
    } catch (error) {
      return gatewayFailure(error)
    }
    let alias: string | null = null
    if (input.alias !== null && input.alias !== undefined && input.alias !== '') {
      const checked = validateOrgAlias(
        String(input.alias),
        orgs.flatMap((org) => (org.alias ? [org.alias] : [])),
      )
      if (!checked.ok) return fail('invalid_alias', checked.message, { rule: checked.rule })
      alias = checked.value
    }

    let saveAsLabel: string | null = null
    if (input.saveAsEnvironment) {
      const labels = (await ctx.activeEnvironments()).map((env) => env.label)
      const label = validateLabel(String(input.saveAsEnvironment.label ?? ''), labels)
      if (!label.ok) return fail('invalid_label', label.message, { rule: label.rule })
      saveAsLabel = label.label
    }

    // R10.4: the name rules, and unique within the Production_Org ignoring case.
    // A creation follows, so the names are read from the org, not a stored copy (R5).
    const existing = await readSandboxes(prod, { refresh: true })
    if (!existing.ok) return existing
    const existingNames = existing.value.map((row) => row.name)
    const name = validateSandboxName(typeof input.name === 'string' ? input.name : '', existingNames)
    if (!name.ok) return fail('invalid_sandbox_name', name.message, { rule: name.rule })

    let sourceSandboxName: string | null = null
    if (input.sourceSandboxName !== null && input.sourceSandboxName !== undefined && input.sourceSandboxName !== '') {
      const wanted = String(input.sourceSandboxName).toLowerCase()
      const source = existingNames.find((n) => n.toLowerCase() === wanted)
      if (!source) {
        return fail('invalid_sandbox_name', `No sandbox named ${input.sourceSandboxName} exists in ${prod.alias ?? prod.username} to clone.`, {
          rule: 'source_not_found',
        })
      }
      sourceSandboxName = source
    }

    // R10.5: the screen asks for confirmation; the API requires it too.
    if (input.confirmed !== true) {
      return fail(
        'confirmation_required',
        `Confirm the creation of the ${input.licenseType} sandbox ${name.value} from ${prod.alias ?? prod.username}.`,
      )
    }

    const target: OrgTarget = { kind: 'sandbox', productionOrgId: productionKey(prod), name: name.value }
    const blocker = findBlocker(target, await ctx.storage().orgOperations.listActive(ctx.mode()), [])
    if (blocker) return fail('org_busy', describeBlocker(name.value, blocker), { blocker })

    const params: SandboxCreateParams = {
      productionOrg: prod.username,
      productionOrgId: productionKey(prod),
      name: name.value,
      licenseType: input.licenseType,
      description: description.value,
      alias,
      sourceSandboxName,
      saveAsLabel,
    }
    const expectedUsername = sandboxUsernameFor(prod.username, name.value)
    const inserted = await insertOperation(
      ctx,
      {
        mode: ctx.mode(),
        kind: 'sandbox_create',
        status: 'pending',
        targetKey: targetKey(target),
        // A Test_Run or push on the new sandbox waits for the copy to finish.
        relatedKeys: [targetKey({ kind: 'org', username: expectedUsername })],
        targetLabel: name.value,
        parentOrg: prod.username,
        jobRef: name.value,
        params,
        actor: 'user',
      },
      name.value,
    )
    if (!inserted.ok) return inserted
    const id = inserted.value.id

    // R10.6: `sf org create sandbox --async --no-prompt`; the monitor polls `SandboxProcess` (R10.7).
    try {
      await (await ctx.gateway()).startSandboxCreate({
        productionOrg: prod.username,
        name: name.value,
        licenseType: input.licenseType,
        description: description.value,
        alias,
        sourceSandboxName,
      })
    } catch (error) {
      // R10.10: the operation fails with the message Salesforce reported.
      await ctx.storage().orgOperations.update(id, { status: 'failed', errorMessage: errorMessage(error) })
      const failure = gatewayFailure<OrgOperation>(error)
      if (!failure.ok) failure.error.operationId = id
      return failure
    }
    // The new copy shows in `SandboxProcess` now; the monitor marks the list stale again when it finishes.
    await forgetSandboxes(prod.username)
    return ok(await ctx.storage().orgOperations.update(id, { status: 'running' }))
  }

  async function refreshSandbox(input: SandboxActionInput): Promise<Result<OrgOperation>> {
    // R11.1, R11.9: nothing runs before the typed name matches.
    const checked = checkAction(input)
    if (!checked.ok) return checked
    const name = checked.value

    const prodResult = await requireProductionOrg(input.productionOrg)
    if (!prodResult.ok) return prodResult
    const prod = prodResult.value
    const username = await sandboxUsername(prod, name)
    if (!username.ok) return username

    const target: OrgTarget = { kind: 'sandbox', productionOrgId: productionKey(prod), name }
    const blocker = await sandboxBlocker(target, username.value)
    if (blocker) return fail('org_busy', describeBlocker(name, blocker), { blocker })

    const params: SandboxActionParams = {
      productionOrg: prod.username,
      productionOrgId: productionKey(prod),
      name,
      username: username.value,
    }
    const inserted = await insertOperation(
      ctx,
      {
        mode: ctx.mode(),
        kind: 'sandbox_refresh',
        status: 'pending',
        targetKey: targetKey(target),
        relatedKeys: username.value ? [targetKey({ kind: 'org', username: username.value })] : [],
        targetLabel: name,
        parentOrg: prod.username,
        jobRef: name,
        params,
        actor: 'user',
      },
      name,
    )
    if (!inserted.ok) return inserted
    const id = inserted.value.id

    // R11.2: `sf org refresh sandbox --async --no-prompt`; the monitor polls and resumes it (R11.3, R11.4).
    try {
      await (await ctx.gateway()).startSandboxRefresh({ productionOrg: prod.username, name })
    } catch (error) {
      // R11.11: show the message Salesforce reported.
      await ctx.storage().orgOperations.update(id, { status: 'failed', errorMessage: errorMessage(error) })
      const failure = gatewayFailure<OrgOperation>(error)
      if (!failure.ok) failure.error.operationId = id
      return failure
    }
    await forgetSandboxes(prod.username)
    return ok(await ctx.storage().orgOperations.update(id, { status: 'running' }))
  }

  async function deleteSandbox(input: SandboxActionInput): Promise<Result<OrgOperation>> {
    // R11.5, R11.9: nothing runs before the typed name matches.
    const checked = checkAction(input)
    if (!checked.ok) return checked
    const name = checked.value

    const prodResult = await requireProductionOrg(input.productionOrg)
    if (!prodResult.ok) return prodResult
    const prod = prodResult.value
    const found = await sandboxUsername(prod, name)
    if (!found.ok) return found

    if (found.value === null) {
      // R11.7: the sandbox must be connected before it can be deleted.
      const expected = sandboxUsernameFor(prod.username, name)
      const env = (await ctx.activeEnvironments()).find((e) => lower(e.username) === lower(expected)) ?? null
      return fail(
        'sandbox_not_authorized',
        `The sandbox ${name} is not authorized in the Salesforce CLI. Connect it before deleting it.`,
        {
          reconnect: reconnectPlan({
            alias: env?.alias ?? null,
            username: expected,
            orgType: 'sandbox',
            instanceUrl: env?.instanceUrl ?? null,
          }),
        },
      )
    }
    const username = found.value

    const target: OrgTarget = { kind: 'sandbox', productionOrgId: productionKey(prod), name }
    const blocker = await sandboxBlocker(target, username)
    if (blocker) return fail('org_busy', describeBlocker(name, blocker), { blocker })

    const params: SandboxActionParams = {
      productionOrg: prod.username,
      productionOrgId: productionKey(prod),
      name,
      username,
    }
    const inserted = await insertOperation(
      ctx,
      {
        mode: ctx.mode(),
        kind: 'sandbox_delete',
        status: 'running',
        targetKey: targetKey(target),
        relatedKeys: [targetKey({ kind: 'org', username })],
        targetLabel: name,
        parentOrg: prod.username,
        jobRef: name,
        params,
        actor: 'user',
        // Non-resumable: the startup sweep skips rows whose owner is still live (R12.8).
        ownerId: ctx.ownerId(),
      },
      name,
    )
    if (!inserted.ok) return inserted
    const id = inserted.value.id

    // R11.6: `sf org delete sandbox --no-prompt`, in the background (up to 300 s).
    const task = (async () => {
      try {
        await (await ctx.gateway()).deleteSandbox(username)
      } catch (error) {
        // R11.11: the operation keeps the message Salesforce reported; the Environment stays.
        await ctx.storage()
          .orgOperations.update(id, { status: 'failed', errorMessage: errorMessage(error) })
          .catch(() => undefined)
        return
      }
      // The sandbox is gone, so the operation succeeds even if the cleanup below fails.
      let environmentId: string | null = null
      try {
        // R11.8: remove the saved Environment; storage keeps it for existing deployments.
        const env = (await ctx.activeEnvironments()).find((e) => lower(e.username) === lower(username)) ?? null
        if (env && (await ctx.registry().remove(env.id)).ok) environmentId = env.id
      } catch {
        // Leave the Environment; the screen shows it as unavailable.
      }
      await ctx.storage()
        .orgOperations.update(id, { status: 'succeeded', result: { environmentId } })
        .catch(() => undefined)
      // R9.4: the sandbox is gone from the Production_Org's list.
      await forgetSandboxes(prod.username)
      await ctx.registry().listOrgs({ refresh: true }).catch(() => undefined)
    })()
    ctx.background(task)
    return inserted
  }

  return {
    listSandboxes,
    createSandbox,
    refreshSandbox,
    deleteSandbox,
    invalidateSandboxList(productionOrg) {
      void forgetSandboxes(productionOrg)
    },
  }
}

// ---------------------------------------------------------------------------
// Service

/** Every entry point of the Org_Lifecycle_Manager. Later groups extend this type. */
export type OrgLifecycleService = DevHubOperations & ScratchOrgOperations & SourceOperations & SandboxOperations

export function createOrgLifecycleService(deps: OrgLifecycleServiceDeps = {}): OrgLifecycleService {
  const ctx = createContext(deps)
  return {
    ...devHubOperations(ctx),
    ...scratchOrgOperations(ctx),
    ...sourceOperations(ctx),
    ...sandboxOperations(ctx),
  }
}

/** Stored on globalThis so Next.js dev reloads and separate route bundles share one service. */
const SERVICE_KEY = Symbol.for('opendeploy.orgLifecycleService')
type ServiceHolder = { [SERVICE_KEY]?: OrgLifecycleService }
const holder = globalThis as ServiceHolder

/** The process-wide service, using the process-wide gateway, storage, and Org_Registry. */
export function getOrgLifecycleService(): OrgLifecycleService {
  holder[SERVICE_KEY] ??= createOrgLifecycleService()
  return holder[SERVICE_KEY]
}

/** Test hook: forget the process-wide service. */
export function resetOrgLifecycleServiceForTests(): void {
  delete holder[SERVICE_KEY]
}
