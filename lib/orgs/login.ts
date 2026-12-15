/**
 * LoginManager: runs one Login_Request (`sf org login web`) at a time for the
 * Orgs_Screen (design "LoginManager", Req 1 and 2).
 *
 * - `start` validates the Login_Type, custom domain, and Org_Alias, refuses
 *   while another Login_Request is waiting (Req 1.10), and runs
 *   `gateway.login` in the background with an AbortController. It returns the
 *   `waiting` state at once.
 * - `cancel` aborts the CLI process and marks the request canceled (Req 1.8).
 * - After 5 minutes the request is aborted and marked timed out (Req 1.9).
 * - On success the Org_Registry reads `sf org list` again without its cache
 *   (Req 1.11). The state carries the new org with its alias, username, and
 *   type (Req 1.12), whether it is a Dev_Hub (Req 1.13), and for a reconnect a
 *   username mismatch (Req 2.6).
 * - On failure the state carries the CLI's (already redacted) message (Req 1.14).
 *
 * Login_Requests live only in this process; nothing is stored. The state holds
 * only usernames, aliases, instance URLs, org types, and messages. Nothing from
 * the CLI's JSON besides `username`, `orgId`, and `instanceUrl` reaches the
 * gateway's result, and messages are redacted again here (Req 1.15).
 */

import { getOrgRegistry, type OrgRegistry, type OrgWithStatus } from '../environments/registry'
import { OrgGatewayError } from '../salesforce/gateway'
import { redactText } from '../salesforce/redact'
import { LOGIN_URLS, type LoginType } from './args'
import type { LoginResult, OrgLifecycleGateway } from './gateway'
import { getOrgLifecycleGateway } from './index'
import { validateCustomDomain, validateOrgAlias, type CustomDomainRule, type OrgAliasRule } from './validate'

// ---------------------------------------------------------------------------
// Types

/** A Login_Request ends unanswered after 5 minutes (Req 1.9). */
export const LOGIN_TIMEOUT_MS = 5 * 60_000

export const LOGIN_CANCELED_MESSAGE = 'The login was canceled.'
export const LOGIN_TIMED_OUT_MESSAGE = 'The login did not finish within 5 minutes, so OpenDeployer stopped it.'

export type LoginState =
  | { state: 'idle' }
  | { state: 'waiting'; id: string; alias: string; startedAt: string }
  | {
      state: 'succeeded'
      id: string
      org: OrgWithStatus
      isDevHub: boolean
      /** Set on a reconnect that authorized a different org than the Environment's (Req 2.6). */
      usernameMismatch?: { expected: string }
    }
  | { state: 'failed' | 'timed_out' | 'canceled'; id: string; message: string }

export type LoginStartInput = {
  loginType: LoginType
  alias: string
  /** Required when `loginType` is `custom`. */
  customUrl?: string | null
  /** Set by a reconnect: the username of the Environment being reconnected. */
  expectUsername?: string | null
}

export type LoginErrorCode = 'invalid_login_type' | 'invalid_url' | 'invalid_alias' | 'login_in_progress' | 'cli_error'

export type LoginError = {
  code: LoginErrorCode
  message: string
  rule?: OrgAliasRule | CustomDomainRule
  /** For `login_in_progress`: the alias of the waiting Login_Request. */
  waitingAlias?: string
}

export type LoginStartResult = { ok: true; value: LoginState } | { ok: false; error: LoginError }

export interface LoginManager {
  start(input: LoginStartInput): Promise<LoginStartResult>
  status(): LoginState
  cancel(id: string): LoginState
  /** Resolves with the state once the current Login_Request (if any) is no longer waiting. */
  settled(): Promise<LoginState>
}

type Timer = unknown

export type LoginManagerDeps = {
  /** Only `login` is used. */
  gateway?: () => Promise<Pick<OrgLifecycleGateway, 'login'>>
  /** Reads Authorized_Orgs for alias uniqueness and refreshes them after a login (Req 1.11). */
  registry?: () => Pick<OrgRegistry, 'listOrgsWithStatus'>
  /** Clock in milliseconds. */
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => Timer
  clearTimer?: (timer: Timer) => void
  newId?: () => string
}

// ---------------------------------------------------------------------------
// Reconnect plan (Req 2.2 to 2.5): pure, in its own module so client components can use it.

export { reconnectPlan, type ReconnectPlan } from './reconnect-plan'

// ---------------------------------------------------------------------------
// LoginManager

type Active = {
  id: string
  alias: string
  loginType: LoginType
  expectUsername: string | null
  controller: AbortController
  timer: Timer
  /** True once `gateway.login` has returned, so cancel and timeout no longer apply. */
  finishing: boolean
  done: Promise<void>
}

function fail(error: LoginError): LoginStartResult {
  return { ok: false, error }
}

function errorMessage(error: unknown): string {
  if (error instanceof OrgGatewayError) return redactText(error.error.message || error.message)
  if (error instanceof Error) return redactText(error.message)
  return 'The login failed.'
}

function defaultId(): string {
  return `login_${globalThis.crypto.randomUUID()}`
}

export function createLoginManager(deps: LoginManagerDeps = {}): LoginManager {
  const gateway = deps.gateway ?? getOrgLifecycleGateway
  const registry = deps.registry ?? getOrgRegistry
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = deps.clearTimer ?? ((timer: Timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const newId = deps.newId ?? defaultId

  let state: LoginState = { state: 'idle' }
  let active: Active | null = null
  /** Alias of a `start` that passed the synchronous checks and is reading the org list. */
  let reserved: string | null = null

  function inProgress(alias: string): LoginStartResult {
    return fail({
      code: 'login_in_progress',
      message: `A login for "${alias}" is already waiting in the browser.`,
      waitingAlias: alias,
    })
  }

  /** Ends the active request with `next`, if `id` is still the active, unfinished one. */
  function end(id: string, next: LoginState): void {
    if (!active || active.id !== id) return
    clearTimer(active.timer)
    active = null
    state = next
  }

  function stop(id: string, outcome: 'canceled' | 'timed_out'): void {
    if (!active || active.id !== id || active.finishing) return
    const controller = active.controller
    end(id, {
      state: outcome,
      id,
      message: outcome === 'canceled' ? LOGIN_CANCELED_MESSAGE : LOGIN_TIMED_OUT_MESSAGE,
    })
    controller.abort()
  }

  async function succeed(request: Active, result: LoginResult): Promise<LoginState> {
    let org: OrgWithStatus | undefined
    try {
      const listed = await registry().listOrgsWithStatus({ refresh: true })
      org = listed.orgs.find((candidate) => candidate.username === result.username)
    } catch {
      // The login itself succeeded; fall back to what the login reported.
    }
    org ??= {
      username: result.username,
      alias: request.alias,
      instanceUrl: result.instanceUrl,
      orgType: request.loginType === 'sandbox' ? 'sandbox' : 'production',
      connectedStatus: 'Connected',
      isDevHub: false,
      isExpired: false,
      expirationDate: null,
      environment: null,
    }
    const next: LoginState = { state: 'succeeded', id: request.id, org, isDevHub: org.isDevHub }
    if (request.expectUsername !== null && request.expectUsername !== result.username) {
      next.usernameMismatch = { expected: request.expectUsername }
    }
    return next
  }

  async function run(request: Active, instanceUrl: string): Promise<void> {
    let result: LoginResult
    try {
      const gw = await gateway()
      result = await gw.login({ alias: request.alias, instanceUrl, signal: request.controller.signal })
    } catch (error) {
      if (!active || active.id !== request.id) return
      const kind = error instanceof OrgGatewayError ? error.error.kind : null
      if (kind === 'canceled') return end(request.id, { state: 'canceled', id: request.id, message: LOGIN_CANCELED_MESSAGE })
      if (kind === 'timeout') return end(request.id, { state: 'timed_out', id: request.id, message: LOGIN_TIMED_OUT_MESSAGE })
      return end(request.id, { state: 'failed', id: request.id, message: errorMessage(error) })
    }
    if (!active || active.id !== request.id) return
    request.finishing = true
    clearTimer(request.timer)
    end(request.id, await succeed(request, { username: result.username, orgId: result.orgId, instanceUrl: result.instanceUrl }))
  }

  return {
    async start(input) {
      if (active) return inProgress(active.alias)
      if (reserved !== null) return inProgress(reserved)

      if (input.loginType !== 'production' && input.loginType !== 'sandbox' && input.loginType !== 'custom') {
        return fail({ code: 'invalid_login_type', message: 'Choose Production, Sandbox, or Custom domain.' })
      }
      let instanceUrl: string
      if (input.loginType === 'custom') {
        const checked = validateCustomDomain(input.customUrl ?? '')
        if (!checked.ok) return fail({ code: 'invalid_url', message: checked.message, rule: checked.rule })
        instanceUrl = checked.value
      } else {
        instanceUrl = LOGIN_URLS[input.loginType]
      }
      const format = validateOrgAlias(input.alias, [])
      if (!format.ok) return fail({ code: 'invalid_alias', message: format.message, rule: format.rule })

      const expectUsername = input.expectUsername ?? null
      reserved = input.alias
      let existing: string[]
      try {
        const listed = await registry().listOrgsWithStatus()
        // A reconnect may reuse the alias of the org it reconnects.
        existing = listed.orgs
          .filter((org) => org.alias !== null && org.username !== expectUsername)
          .map((org) => org.alias as string)
      } catch (error) {
        reserved = null
        return fail({ code: 'cli_error', message: errorMessage(error) })
      }
      reserved = null

      const unique = validateOrgAlias(input.alias, existing)
      if (!unique.ok) return fail({ code: 'invalid_alias', message: unique.message, rule: unique.rule })

      const id = newId()
      const request: Active = {
        id,
        alias: input.alias,
        loginType: input.loginType,
        expectUsername,
        controller: new AbortController(),
        timer: null,
        finishing: false,
        done: Promise.resolve(),
      }
      active = request
      state = { state: 'waiting', id, alias: input.alias, startedAt: new Date(now()).toISOString() }
      request.timer = setTimer(() => stop(id, 'timed_out'), LOGIN_TIMEOUT_MS)
      request.done = run(request, instanceUrl).catch(() => {
        if (active?.id === id) end(id, { state: 'failed', id, message: 'The login failed.' })
      })
      return { ok: true, value: state }
    },

    status() {
      return state
    },

    cancel(id) {
      stop(id, 'canceled')
      return state
    },

    async settled() {
      while (active) await active.done
      return state
    },
  }
}

// ---------------------------------------------------------------------------
// Process-wide instance

/** Kept on globalThis so Next.js dev reloads and separate route bundles share one waiting request. */
const MANAGER_KEY = Symbol.for('opendeploy.loginManager')

type ManagerHolder = { [MANAGER_KEY]?: LoginManager }

const holder = globalThis as ManagerHolder

/** The Web_App's LoginManager, using the process-wide gateway and Org_Registry. */
export function getLoginManager(): LoginManager {
  holder[MANAGER_KEY] ??= createLoginManager()
  return holder[MANAGER_KEY]
}

/** Test hook: forget the process-wide LoginManager. */
export function resetLoginManagerForTests(): void {
  delete holder[MANAGER_KEY]
}
