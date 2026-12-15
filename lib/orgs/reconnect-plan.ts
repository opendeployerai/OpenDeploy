/**
 * Pure reconnect helpers (Req 2). This module imports only the pure `args` and
 * `validate` modules, so client components may import it. `login.ts`
 * re-exports `reconnectPlan` for server code.
 */

import type { OrgType } from '../storage/types'
import { LOGIN_URLS, type LoginType } from './args'
import type { LoginState } from './login'
import { validateCustomDomain } from './validate'

export type ReconnectPlan = { alias: string; loginType: LoginType; instanceUrl: string }

/**
 * How to reconnect an Environment: its alias, or its username when it has none
 * (Req 2.2). A stored instance URL is used as a Custom domain (Req 2.5).
 * Otherwise sandboxes use the Sandbox login URL (Req 2.3) and every other org
 * type the Production one (Req 2.4). A stored URL that is not a valid custom
 * domain is ignored.
 */
export function reconnectPlan(env: {
  alias: string | null
  username: string
  orgType: OrgType
  instanceUrl: string | null
}): ReconnectPlan {
  const alias = env.alias !== null && env.alias !== '' ? env.alias : env.username
  if (env.instanceUrl !== null && validateCustomDomain(env.instanceUrl).ok) {
    return { alias, loginType: 'custom', instanceUrl: env.instanceUrl }
  }
  if (env.orgType === 'sandbox') return { alias, loginType: 'sandbox', instanceUrl: LOGIN_URLS.sandbox }
  return { alias, loginType: 'production', instanceUrl: LOGIN_URLS.production }
}

/** The body for `POST /api/orgs/login` that reconnects the org `expectUsername` with `plan`. */
export type ReconnectLoginBody = {
  loginType: LoginType
  alias: string
  customUrl: string | null
  expectUsername: string
}

export function reconnectLoginBody(plan: ReconnectPlan, expectUsername: string): ReconnectLoginBody {
  return {
    loginType: plan.loginType,
    alias: plan.alias,
    customUrl: plan.loginType === 'custom' ? plan.instanceUrl : null,
    expectUsername,
  }
}

/** The text shown when a reconnect authorized a different org than the Environment's (Req 2.6). */
export function usernameMismatchMessage(expected: string, actual: string): string {
  return `A different org was authorized: ${actual} instead of ${expected}. This environment stays unavailable until ${expected} is authorized.`
}

/** What the Reconnect button shows after reading the LoginManager's state for its request. */
export type ReconnectOutcome =
  | { kind: 'waiting' }
  | { kind: 'reconnected' }
  | { kind: 'canceled' }
  | { kind: 'mismatch'; message: string }
  | { kind: 'error'; message: string }

export const RECONNECT_LOST_MESSAGE = 'The login ended before OpenDeployer saw its result. Refresh to check the org.'

/**
 * Interprets `state` (from `GET`, `POST`, or `DELETE /api/orgs/login`) for the
 * reconnect request `id`. A success that authorized another org is a mismatch
 * (Req 2.6). A state for another request means this one's result was lost.
 */
export function reconnectOutcome(id: string, state: LoginState): ReconnectOutcome {
  if (state.state === 'idle' || state.id !== id) return { kind: 'error', message: RECONNECT_LOST_MESSAGE }
  switch (state.state) {
    case 'waiting':
      return { kind: 'waiting' }
    case 'succeeded':
      return state.usernameMismatch
        ? { kind: 'mismatch', message: usernameMismatchMessage(state.usernameMismatch.expected, state.org.username) }
        : { kind: 'reconnected' }
    case 'canceled':
      return { kind: 'canceled' }
    default:
      return { kind: 'error', message: state.message }
  }
}
