/**
 * Org_Registry: turns the orgs authorized in the Salesforce CLI into saved
 * Environments, and reports whether each Environment can be used (Req 6).
 *
 * The pure rules (`classifyOrg`, `validateLabel`, `availability`,
 * `loginCommandFor`) are exported on their own so they can be tested without
 * storage or a gateway. `createOrgRegistry` wires them to a Storage_Interface
 * and an Org_Gateway; the module-level functions use the process-wide ones.
 */

import { getConfig } from '../config'
import { detailMeta, type DetailCollector, type DetailMeta } from '../org-details/detail-meta'
import { getOrgList } from '../org-details/org-list'
import { createOrgDetailService, getOrgDetailService, type OrgDetailService } from '../org-details/service'
import { getOrgGateway, type AuthorizedOrg, type OrgGateway } from '../salesforce'
import {
  getStorage,
  StorageConstraintError,
  StorageNotFoundError,
  type Environment,
  type OrgSourceMode,
  type OrgType,
  type Storage,
} from '../storage'

/** Longest Environment label allowed (Req 6.3). */
export const LABEL_MAX_LENGTH = 40

/** The `connectedStatus` value the CLI reports for a usable org. */
const CONNECTED = 'Connected'

const SANDBOX_LOGIN_URL = 'https://test.salesforce.com'

// --- Pure rules ------------------------------------------------------------

/**
 * The org type, from the CLI's scratch and sandbox flags only (Req 6.4).
 * Labels and aliases are never consulted.
 */
export function classifyOrg(org: { isScratch?: boolean; isSandbox?: boolean }): OrgType {
  if (org.isScratch === true) return 'scratch'
  if (org.isSandbox === true) return 'sandbox'
  return 'production'
}

export type LabelRule = 'empty' | 'too_long' | 'duplicate'

export type LabelValidation =
  | { ok: true; label: string }
  | { ok: false; rule: LabelRule; message: string }

/**
 * Trims `label` and checks it is 1–40 characters and not already used by one
 * of `existing`, ignoring case (Req 6.3). `existing` should hold the labels of
 * the other active Environments.
 */
export function validateLabel(label: string, existing: readonly string[]): LabelValidation {
  const trimmed = label.trim()
  if (trimmed.length === 0) {
    return { ok: false, rule: 'empty', message: 'Enter a label for the environment.' }
  }
  if (trimmed.length > LABEL_MAX_LENGTH) {
    return {
      ok: false,
      rule: 'too_long',
      message: `Labels can be at most ${LABEL_MAX_LENGTH} characters; this one has ${trimmed.length}.`,
    }
  }
  const lower = trimmed.toLowerCase()
  const clash = existing.find((other) => other.trim().toLowerCase() === lower)
  if (clash !== undefined) {
    return {
      ok: false,
      rule: 'duplicate',
      message: `Another environment is already labeled "${clash.trim()}". Labels must be unique, ignoring case.`,
    }
  }
  return { ok: true, label: trimmed }
}

/**
 * The command that authorizes the org again: `sf org login web --alias <alias>`,
 * using the username when there is no alias, plus the sandbox login URL for
 * sandboxes (Req 6.8).
 */
export function loginCommandFor(org: {
  alias: string | null
  username: string
  orgType: OrgType
}): string {
  const name = org.alias && org.alias.trim() !== '' ? org.alias : org.username
  const base = `sf org login web --alias ${name}`
  return org.orgType === 'sandbox' ? `${base} --instance-url ${SANDBOX_LOGIN_URL}` : base
}

export type UnavailableReason = 'removed' | 'not_authorized' | 'disconnected'

export type Availability =
  | { available: true }
  | { available: false; reason: UnavailableReason; loginCommand: string | null }

/**
 * Whether `env` can be used, given the orgs `sf org list` reported (Req 6.8).
 * A removed Environment has no login command: logging in again does not bring it back.
 */
export function availability(env: Environment, orgs: readonly AuthorizedOrg[]): Availability {
  if (env.removedAt !== null) return { available: false, reason: 'removed', loginCommand: null }

  const org = orgs.find((candidate) => candidate.username === env.username)
  if (!org) {
    return {
      available: false,
      reason: 'not_authorized',
      loginCommand: loginCommandFor({ alias: env.alias, username: env.username, orgType: env.orgType }),
    }
  }
  if (org.connectedStatus !== CONNECTED) {
    return {
      available: false,
      reason: 'disconnected',
      loginCommand: loginCommandFor({
        alias: org.alias ?? env.alias,
        username: env.username,
        orgType: env.orgType,
      }),
    }
  }
  return { available: true }
}

// --- Registry --------------------------------------------------------------

/** One Authorized_Org on the settings screen (Req 6.1). */
export type OrgWithStatus = {
  username: string
  alias: string | null
  instanceUrl: string | null
  orgType: OrgType
  connectedStatus: string
  /** Whether the Salesforce CLI reports the org as a Dev_Hub (org-lifecycle-management R3.1). */
  isDevHub: boolean
  /** Whether the CLI reports the org (a scratch org) as expired or deleted (R5.5). */
  isExpired: boolean
  /** A scratch org's expiration date (YYYY-MM-DD), otherwise null. */
  expirationDate: string | null
  /** The active Environment saved for this org, or null when it is not saved. */
  environment: Environment | null
}

/** A saved, active Environment with its current availability. */
export type EnvironmentWithStatus = Environment & { availability: Availability }

export type OrgsWithStatus = {
  orgs: OrgWithStatus[]
  /** Active Environments in pipeline order, including ones whose org is gone. */
  environments: EnvironmentWithStatus[]
  /** When `sf org list` was last read (ISO 8601). */
  fetchedAt: string
  /** The Org_List's Read_Time and refresh state (org-metadata-cache R2.4). Always set by the registry. */
  detail?: DetailMeta
}

export type ListOrgsOptions = {
  /** Read `sf org list` regardless of the Stored_Copy's age. */
  refresh?: boolean
  /** Records the Org_List envelope and returns the Stored_Copy when a read fails (R3.8, R7.1). */
  detail?: DetailCollector
}

export type RegistryErrorCode =
  | 'invalid_label'
  | 'org_not_authorized'
  | 'org_already_saved'
  | 'not_found'
  | 'invalid_order'

export type RegistryError = { code: RegistryErrorCode; message: string; rule?: LabelRule }

export type RegistryResult<T> = { ok: true; value: T } | { ok: false; error: RegistryError }

export type OrgRegistryDeps = {
  storage?: () => Storage
  gateway?: () => Promise<OrgGateway>
  /** Which mode's Environments to use. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** Clock in milliseconds, for the Org_List's Read_Time and freshness. */
  now?: () => number
  /** Where the Org_List is stored. See `createOrgRegistry` for the default. */
  orgDetails?: () => OrgDetailService
}

export type OrgRegistry = ReturnType<typeof createOrgRegistry>

function fail(code: RegistryErrorCode, message: string, rule?: LabelRule): { ok: false; error: RegistryError } {
  return { ok: false, error: rule ? { code, message, rule } : { code, message } }
}

export function createOrgRegistry(deps: OrgRegistryDeps = {}) {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getOrgGateway
  const mode = deps.mode ?? (() => getConfig().orgSource)
  // With injected storage, mode, or clock (tests and the sample seeding), the
  // Org_List lives in that storage under that mode and clock; otherwise it is
  // the process-wide service every consumer shares (org-metadata-cache R8.1).
  const injected = deps.storage !== undefined || deps.mode !== undefined || deps.now !== undefined
  const orgDetails =
    deps.orgDetails ??
    (injected
      ? (() => {
          const service = createOrgDetailService({
            store: () => storage().orgDetails,
            mode,
            now: deps.now ? () => new Date(deps.now!()) : undefined,
          })
          return () => service
        })()
      : getOrgDetailService)

  /**
   * The shared Org_List: the Stored_Copy while it is fresh, the stale copy
   * with a Background_Refresh, and `sf org list` when missing or on `refresh`.
   * `fetchedAt` is the copy's Read_Time in milliseconds.
   */
  async function listOrgs(options: ListOrgsOptions = {}): Promise<{ orgs: AuthorizedOrg[]; fetchedAt: number; detail: DetailMeta }> {
    const listed = await getOrgList(async () => (await gateway()).listOrgs(), {
      refresh: options.refresh,
      service: orgDetails(),
      detail: options.detail,
    })
    return { orgs: listed.value, fetchedAt: Date.parse(listed.readAt), detail: detailMeta(listed) }
  }

  /** Active Environments of the current mode, in pipeline order. */
  async function activeEnvironments(): Promise<Environment[]> {
    const current = mode()
    const all = await storage().environments.list()
    return all.filter((env) => env.mode === current && env.removedAt === null)
  }

  async function activeEnvironment(id: string): Promise<Environment | null> {
    const env = await storage().environments.get(id)
    if (!env || env.mode !== mode() || env.removedAt !== null) return null
    return env
  }

  return {
    listOrgs,

    /** Every Authorized_Org with its type, status, and saved Environment (Req 6.1). */
    async listOrgsWithStatus(options: ListOrgsOptions = {}): Promise<OrgsWithStatus> {
      const [{ orgs, fetchedAt, detail }, environments] = await Promise.all([listOrgs(options), activeEnvironments()])
      const byUsername = new Map(environments.map((env) => [env.username, env]))
      return {
        orgs: orgs.map((org) => ({
          username: org.username,
          alias: org.alias,
          instanceUrl: org.instanceUrl,
          orgType: classifyOrg(org),
          connectedStatus: org.connectedStatus,
          isDevHub: org.isDevHub,
          isExpired: org.isExpired,
          expirationDate: org.expirationDate,
          environment: byUsername.get(org.username) ?? null,
        })),
        environments: environments.map((env) => ({ ...env, availability: availability(env, orgs) })),
        fetchedAt: new Date(fetchedAt).toISOString(),
        detail,
      }
    },

    /** Active Environments in pipeline order with their availability. */
    async listEnvironments(options: ListOrgsOptions = {}): Promise<EnvironmentWithStatus[]> {
      const [{ orgs }, environments] = await Promise.all([listOrgs(options), activeEnvironments()])
      return environments.map((env) => ({ ...env, availability: availability(env, orgs) }))
    },

    /**
     * Saves an Authorized_Org as an Environment at the end of the pipeline
     * (Req 6.2). The org type comes from the CLI flags (Req 6.4).
     */
    async save(input: { username: string; label: string }): Promise<RegistryResult<Environment>> {
      const environments = await activeEnvironments()
      const checked = validateLabel(input.label, environments.map((env) => env.label))
      if (!checked.ok) return fail('invalid_label', checked.message, checked.rule)

      const existing = environments.find((env) => env.username === input.username)
      if (existing) {
        return fail('org_already_saved', `The org ${input.username} is already saved as "${existing.label}".`)
      }

      // An org authorized moments ago may not be in the cached list yet.
      let org = (await listOrgs()).orgs.find((candidate) => candidate.username === input.username)
      if (!org) org = (await listOrgs({ refresh: true })).orgs.find((candidate) => candidate.username === input.username)
      if (!org) {
        return fail(
          'org_not_authorized',
          `The org ${input.username} is not authorized in the Salesforce CLI. Run \`sf org list\` to see the authorized orgs.`,
        )
      }

      let env: Environment
      try {
        env = await storage().environments.create({
          username: org.username,
          alias: org.alias,
          label: checked.label,
          orgType: classifyOrg(org),
          instanceUrl: org.instanceUrl,
          mode: mode(),
        })
      } catch (error) {
        return storageFailure(error)
      }
      // R6.5: while Agent_Access is on, a newly saved Environment gets `full-with-approval`.
      if ((await storage().agentSettings.get()).enabled) {
        await storage().accessLevels.fillMissing('environment', [env.id])
      }
      return { ok: true, value: env }
    },

    /** Changes an Environment's label, with the same rules as saving (Req 6.3). */
    async rename(id: string, label: string): Promise<RegistryResult<Environment>> {
      const env = await activeEnvironment(id)
      if (!env) return fail('not_found', 'That environment does not exist or was removed.')
      const others = (await activeEnvironments()).filter((other) => other.id !== id).map((other) => other.label)
      const checked = validateLabel(label, others)
      if (!checked.ok) return fail('invalid_label', checked.message, checked.rule)
      try {
        return { ok: true, value: await storage().environments.update(id, { label: checked.label }) }
      } catch (error) {
        return storageFailure(error)
      }
    },

    /**
     * Saves a new pipeline order (Req 6.7). `idsInOrder` must list every active
     * Environment of the current mode exactly once.
     */
    async reorder(idsInOrder: readonly string[]): Promise<RegistryResult<Environment[]>> {
      const environments = await activeEnvironments()
      const active = new Set(environments.map((env) => env.id))
      const given = new Set(idsInOrder)
      const sameSet =
        given.size === idsInOrder.length && given.size === active.size && idsInOrder.every((id) => active.has(id))
      if (!sameSet) {
        return fail('invalid_order', 'The new order must list every saved environment exactly once.')
      }
      // Removed Environments of this mode go after the active ones so positions stay distinct.
      const current = mode()
      const removed = (await storage().environments.list())
        .filter((env) => env.mode === current && env.removedAt !== null)
        .map((env) => env.id)
      try {
        await storage().environments.reorder([...idsInOrder, ...removed])
      } catch (error) {
        return storageFailure(error)
      }
      return { ok: true, value: await activeEnvironments() }
    },

    /**
     * Removes an Environment. Storage keeps the row so existing deployments
     * still reference it and show "Removed environment" (Req 6.10).
     */
    async remove(id: string): Promise<RegistryResult<null>> {
      const env = await activeEnvironment(id)
      if (!env) return fail('not_found', 'That environment does not exist or was already removed.')
      try {
        await storage().environments.remove(id)
      } catch (error) {
        return storageFailure(error)
      }
      // Scope ids are polymorphic, so storage has no cascade: drop the level here (R6.4).
      await storage().accessLevels.remove('environment', id)
      return { ok: true, value: null }
    },
  }
}

function storageFailure(error: unknown): { ok: false; error: RegistryError } {
  if (error instanceof StorageNotFoundError) return fail('not_found', 'That environment does not exist.')
  if (error instanceof StorageConstraintError) {
    switch (error.constraint) {
      case 'environment_label_taken':
        return fail('invalid_label', error.message, 'duplicate')
      case 'environment_username_taken':
        return fail('org_already_saved', error.message)
      case 'reorder_invalid':
        return fail('invalid_order', error.message)
      default:
        break
    }
  }
  throw error
}

// --- Process-wide registry -------------------------------------------------

const REGISTRY_KEY = Symbol.for('opendeploy.orgRegistry')
type RegistryHolder = { [REGISTRY_KEY]?: OrgRegistry }
const holder = globalThis as RegistryHolder

/** The process-wide Org_Registry, using `getStorage()` and `getOrgGateway()`. Kept on globalThis so dev reloads share the cache. */
export function getOrgRegistry(): OrgRegistry {
  holder[REGISTRY_KEY] ??= createOrgRegistry()
  return holder[REGISTRY_KEY]
}

/** Test hook: forget the process-wide registry and its cache. */
export function resetOrgRegistryForTests(): void {
  delete holder[REGISTRY_KEY]
}

export function listOrgsWithStatus(options: ListOrgsOptions = {}): Promise<OrgsWithStatus> {
  return getOrgRegistry().listOrgsWithStatus(options)
}

export function saveEnvironment(input: { username: string; label: string }): Promise<RegistryResult<Environment>> {
  return getOrgRegistry().save(input)
}

export function renameEnvironment(id: string, label: string): Promise<RegistryResult<Environment>> {
  return getOrgRegistry().rename(id, label)
}

export function reorderEnvironments(idsInOrder: readonly string[]): Promise<RegistryResult<Environment[]>> {
  return getOrgRegistry().reorder(idsInOrder)
}

export function removeEnvironment(id: string): Promise<RegistryResult<null>> {
  return getOrgRegistry().remove(id)
}
