/**
 * Org_Detail kinds, Freshness_Limits, keys, and codecs (design: "Detail kinds
 * and freshness").
 *
 * Every Org_Detail is stored under `(mode, kind, scope, key)`. The scope is
 * always the org's username, never an alias, so an alias and its username
 * share one Stored_Copy (R1.2). Each kind has a codec: a zod schema that a
 * stored payload must pass (a row that fails it is treated as missing) and a
 * pure `sanitize` that keeps only the fields allowed in the store (R1.6).
 *
 * Pure module: no I/O, and only type imports from the gateways, so sample
 * mode never loads `child_process`.
 */

import { z } from 'zod'
import type { ActiveScratchOrgRecord, SandboxInfoRecord, SandboxProcessRecord, ScratchQuota } from '../orgs/gateway'
import { SANDBOX_LICENSE_TYPES } from '../orgs/args'
import { API_VERSION_PATTERN } from '../salesforce/args'
import type { FieldInfo, SObjectSummary } from '../data-migration/describe'
import type { AuthorizedOrg, ChangeListing, OrgChange } from '../salesforce/gateway'

/* ------------------------------------------------------------- kinds */

export const DETAIL_KINDS = [
  'org_list',
  'object_list',
  'object_describe',
  'namespace_context',
  'tracking_support',
  'change_listing',
  'dev_hub_quota',
  'scratch_org_list',
  'sandbox_list',
] as const

export type DetailKind = (typeof DETAIL_KINDS)[number]

export function isDetailKind(value: string): value is DetailKind {
  return (DETAIL_KINDS as readonly string[]).includes(value)
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** Freshness_Limits in milliseconds (R2.5). */
export const FRESHNESS_MS: Readonly<Record<DetailKind, number>> = {
  org_list: 5 * MINUTE,
  object_list: DAY,
  object_describe: DAY,
  namespace_context: DAY,
  tracking_support: 7 * DAY,
  change_listing: 5 * MINUTE,
  dev_hub_quota: 5 * MINUTE,
  scratch_org_list: 5 * MINUTE,
  sandbox_list: 15 * MINUTE,
}

/* ---------------------------------------------------------- payloads */

/** An Object_Describe: the object's flags and its Field_Describe. */
export type ObjectDescribe = { summary: SObjectSummary; fields: FieldInfo[] }

/**
 * A NamespaceContext in a JSON-safe form. The gateway turns it back into a
 * `NamespaceContext` with `createNamespaceContext(installed, own)`.
 */
export type StoredNamespaceContext = { installed: string[]; own: string | null }

/** Whether the org answers the SourceMember query (Source_Tracking). */
export type TrackingSupport = { supported: boolean }

export type SandboxList = { infos: SandboxInfoRecord[]; processes: SandboxProcessRecord[] }

/** The stored payload type of each kind. */
export type DetailValue = {
  org_list: AuthorizedOrg[]
  object_list: SObjectSummary[]
  object_describe: ObjectDescribe
  namespace_context: StoredNamespaceContext
  tracking_support: TrackingSupport
  change_listing: ChangeListing
  dev_hub_quota: ScratchQuota
  scratch_org_list: ActiveScratchOrgRecord[]
  sandbox_list: SandboxList
}

/* -------------------------------------------------------------- keys */

export type DetailKey<K extends DetailKind = DetailKind> = { kind: K; scope: string; key: string }

function orgScoped<K extends DetailKind>(kind: K, username: string, key = ''): DetailKey<K> {
  if (username === '') throw new Error(`A ${kind} detail needs an org username.`)
  return { kind, scope: username, key }
}

/** Key builders, one per kind (R1.2). `username` must be a username, not an alias. */
export const detailKeys = {
  orgList: (): DetailKey<'org_list'> => ({ kind: 'org_list', scope: '', key: '' }),
  objectList: (username: string) => orgScoped('object_list', username),
  objectDescribe: (username: string, objectName: string) => {
    if (objectName === '') throw new Error('An object_describe detail needs an object API name.')
    return orgScoped('object_describe', username, objectName)
  },
  namespaceContext: (username: string) => orgScoped('namespace_context', username),
  trackingSupport: (username: string) => orgScoped('tracking_support', username),
  changeListing: (username: string, windowDays: number) => {
    if (!Number.isInteger(windowDays) || windowDays < 0) {
      throw new Error('A change_listing detail needs a whole number of days.')
    }
    return orgScoped('change_listing', username, String(windowDays))
  },
  devHubQuota: (username: string) => orgScoped('dev_hub_quota', username),
  scratchOrgList: (username: string) => orgScoped('scratch_org_list', username),
  sandboxList: (username: string) => orgScoped('sandbox_list', username),
} as const

/* ------------------------------------------------------------ codecs */

export interface DetailCodec<T> {
  kind: DetailKind
  /** zod schema of the stored payload; a row that fails it is treated as missing. */
  schema: z.ZodType<T>
  /** Removes anything that must not be stored (R1.6). Pure; does not change its input. */
  sanitize(value: T): T
}

const nullableString = z.string().nullable()

/**
 * Exactly the fields of `AuthorizedOrg`, with `instanceApiVersion` optional.
 * Any other key (such as `accessToken`) fails (R1.6).
 */
const authorizedOrgSchema = z.strictObject({
  username: z.string().min(1),
  alias: nullableString,
  orgId: nullableString,
  instanceUrl: nullableString,
  isSandbox: z.boolean(),
  isScratch: z.boolean(),
  connectedStatus: z.string(),
  isDevHub: z.boolean(),
  isExpired: z.boolean(),
  expirationDate: nullableString,
  instanceApiVersion: z.string().regex(API_VERSION_PATTERN).optional(),
}) satisfies z.ZodType<AuthorizedOrg>

const sobjectSummarySchema = z.object({
  name: z.string().min(1),
  label: z.string(),
  // Optional: Object_Lists and Object_Describes stored before R4.1 kept it have no `custom`.
  custom: z.boolean().optional(),
  createable: z.boolean(),
  queryable: z.boolean(),
}) satisfies z.ZodType<SObjectSummary>

const fieldInfoSchema = z.object({
  name: z.string().min(1),
  type: z.string(),
  length: z.number().int().nullable(),
  createable: z.boolean(),
  updateable: z.boolean(),
  nillable: z.boolean(),
  externalId: z.boolean(),
  referenceTo: z.array(z.string()),
  relationshipOrder: z.number().int().nullable(),
}) satisfies z.ZodType<FieldInfo>

/**
 * `z.object` drops keys it does not list, so the describe's `urls`,
 * `childRelationships`, and `supportedScopes` never reach the store.
 */
const objectDescribeSchema = z.object({
  summary: sobjectSummarySchema,
  fields: z.array(fieldInfoSchema),
}) satisfies z.ZodType<ObjectDescribe>

const orgChangeSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  name: z.string(),
  modifiedBy: z.string(),
  lastModified: z.string(),
  kind: z.enum(['changed', 'deleted']),
  namespace: nullableString,
  displayName: z.string(),
  installed: z.boolean(),
}) satisfies z.ZodType<OrgChange>

const changeListingSchema = z.object({
  tracking: z.boolean(),
  changes: z.array(orgChangeSchema),
}) satisfies z.ZodType<ChangeListing>

const quotaLimitSchema = z.object({ max: z.number(), remaining: z.number() })

const scratchQuotaSchema = z.object({
  active: quotaLimitSchema,
  daily: quotaLimitSchema,
}) satisfies z.ZodType<ScratchQuota>

const activeScratchOrgSchema = z.object({
  id: z.string(),
  username: z.string(),
  orgId: z.string(),
  edition: z.string(),
  createdBy: z.string(),
  createdDate: z.string(),
  expirationDate: z.string(),
}) satisfies z.ZodType<ActiveScratchOrgRecord>

const sandboxListSchema = z.object({
  infos: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      licenseType: z.enum(SANDBOX_LICENSE_TYPES),
      description: nullableString,
    }),
  ),
  processes: z.array(
    z.object({ name: z.string(), status: z.string(), copyProgress: z.number(), createdDate: z.string() }),
  ),
}) satisfies z.ZodType<SandboxList>

/** A codec whose `sanitize` keeps only the keys `schema` lists (zod strips the rest). */
function strippingCodec<T>(kind: DetailKind, schema: z.ZodType<T>): DetailCodec<T> {
  return { kind, schema, sanitize: (value) => schema.parse(value) }
}

/** Copies only the fields `AuthorizedOrg` exposes, so tokens and unknown keys are dropped (R1.6). */
function sanitizeOrg(org: AuthorizedOrg): AuthorizedOrg {
  const version = org.instanceApiVersion
  return {
    username: org.username,
    alias: org.alias,
    orgId: org.orgId,
    instanceUrl: org.instanceUrl,
    isSandbox: org.isSandbox,
    isScratch: org.isScratch,
    connectedStatus: org.connectedStatus,
    isDevHub: org.isDevHub,
    isExpired: org.isExpired,
    expirationDate: org.expirationDate,
    // Kept only when it is a plain API version, so nothing else rides along under this key.
    ...(typeof version === 'string' && API_VERSION_PATTERN.test(version) ? { instanceApiVersion: version } : {}),
  }
}

export const CODECS: { readonly [K in DetailKind]: DetailCodec<DetailValue[K]> } = {
  org_list: {
    kind: 'org_list',
    schema: z.array(authorizedOrgSchema),
    sanitize: (orgs) => orgs.map(sanitizeOrg),
  },
  object_list: strippingCodec('object_list', z.array(sobjectSummarySchema)),
  object_describe: strippingCodec('object_describe', objectDescribeSchema),
  namespace_context: strippingCodec(
    'namespace_context',
    z.object({ installed: z.array(z.string()), own: nullableString }),
  ),
  tracking_support: strippingCodec('tracking_support', z.object({ supported: z.boolean() })),
  change_listing: strippingCodec('change_listing', changeListingSchema),
  dev_hub_quota: strippingCodec('dev_hub_quota', scratchQuotaSchema),
  scratch_org_list: strippingCodec('scratch_org_list', z.array(activeScratchOrgSchema)),
  sandbox_list: strippingCodec('sandbox_list', sandboxListSchema),
}

export function codecFor<K extends DetailKind>(kind: K): DetailCodec<DetailValue[K]> {
  return CODECS[kind]
}
