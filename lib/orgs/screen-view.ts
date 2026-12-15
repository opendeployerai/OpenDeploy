/**
 * Browser-safe helpers for the Orgs_Screen (task 12.1). Pure functions and
 * constants only, so they can be tested without a DOM and imported by client
 * components. Nothing here imports CLI or server modules.
 */

import type { OrgWithStatus } from '../environments/registry'
import { LOGIN_URLS, type LoginType } from './args'
import type { LoginState } from './login'
import { validateCustomDomain, validateOrgAlias } from './validate'

export const ORGS_ENDPOINT = '/api/orgs'
export const LOGIN_ENDPOINT = '/api/orgs/login'
export const DEV_HUB_ENDPOINT = '/api/orgs/dev-hub'
export const ENVIRONMENTS_ENDPOINT = '/api/environments'

/** How often the screen reads the Login_Request state while it is waiting. */
export const LOGIN_POLL_MS = 2_000

/** `connectedStatus` the CLI reports for a usable org. */
export const CONNECTED_STATUS = 'Connected'

export function openOrgEndpoint(username: string): string {
  return `${ORGS_ENDPOINT}/${encodeURIComponent(username)}/open`
}

export function cancelLoginEndpoint(id: string): string {
  return `${LOGIN_ENDPOINT}?id=${encodeURIComponent(id)}`
}

export const LOGIN_TYPE_OPTIONS: readonly { value: LoginType; label: string; hint: string }[] = [
  { value: 'production', label: 'Production', hint: LOGIN_URLS.production },
  { value: 'sandbox', label: 'Sandbox', hint: LOGIN_URLS.sandbox },
  { value: 'custom', label: 'Custom domain', hint: 'Your My Domain URL' },
]

export type LoginFormValues = { loginType: LoginType; alias: string; customUrl: string }

export type LoginFormErrors = { alias?: string; customUrl?: string }

/**
 * Checks the login dialog's fields with the same rules the server applies
 * (R1.5, R1.6). Returns an empty object when the form can be sent. The custom
 * URL is checked only for the Custom domain Login_Type.
 */
export function validateLoginForm(values: LoginFormValues, existingAliases: readonly string[]): LoginFormErrors {
  const errors: LoginFormErrors = {}
  const alias = validateOrgAlias(values.alias, existingAliases)
  if (!alias.ok) errors.alias = alias.message
  if (values.loginType === 'custom') {
    const url = validateCustomDomain(values.customUrl)
    if (!url.ok) errors.customUrl = url.message
  }
  return errors
}

/** Aliases already used by Authorized_Orgs; a new login may not reuse them (R1.5). */
export function existingAliases(orgs: readonly Pick<OrgWithStatus, 'alias'>[]): string[] {
  return orgs.flatMap((org) => (org.alias ? [org.alias] : []))
}

/** The body for `POST /api/orgs/login`. */
export type LoginRequestBody = {
  loginType: LoginType
  alias: string
  customUrl?: string
  expectUsername?: string
}

export function loginRequestBody(values: LoginFormValues): LoginRequestBody {
  return values.loginType === 'custom'
    ? { loginType: 'custom', alias: values.alias, customUrl: values.customUrl }
    : { loginType: values.loginType, alias: values.alias }
}

/**
 * The Login_Request that reconnects an Authorized_Org: its alias or username,
 * its instance URL as a Custom domain when that URL is one, otherwise the
 * Sandbox or Production login URL by org type. Mirrors `reconnectPlan` in
 * `login.ts`, which is server-only.
 */
export function reconnectRequestBody(
  org: Pick<OrgWithStatus, 'alias' | 'username' | 'orgType' | 'instanceUrl'>,
): LoginRequestBody {
  const alias = org.alias ? org.alias : org.username
  const base = { alias, expectUsername: org.username }
  if (org.instanceUrl !== null) {
    const url = validateCustomDomain(org.instanceUrl)
    if (url.ok) return { ...base, loginType: 'custom', customUrl: url.value }
  }
  return { ...base, loginType: org.orgType === 'sandbox' ? 'sandbox' : 'production' }
}

export function isConnected(org: Pick<OrgWithStatus, 'connectedStatus'>): boolean {
  return org.connectedStatus === CONNECTED_STATUS
}

/** Whether "Use as Dev Hub" applies to `org` (R3.2): it is a Dev_Hub and not already designated. */
export function canUseAsDevHub(org: Pick<OrgWithStatus, 'isDevHub' | 'username'>, designated: string | null): boolean {
  return org.isDevHub && org.username !== designated
}

/** A short title for a Login_Request that ended without success (R1.14). */
export function loginEndTitle(state: Extract<LoginState, { message: string }>['state']): string {
  switch (state) {
    case 'canceled':
      return 'Login canceled'
    case 'timed_out':
      return 'Login timed out'
    case 'failed':
      return 'Login failed'
  }
}
