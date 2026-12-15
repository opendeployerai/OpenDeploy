import { describe, expect, it, vi } from 'vitest'
import type { OrgWithStatus } from '../environments/registry'
import { OrgGatewayError } from '../salesforce/gateway'
import type { LoginInput, LoginResult } from './gateway'
import {
  LOGIN_CANCELED_MESSAGE,
  LOGIN_TIMED_OUT_MESSAGE,
  LOGIN_TIMEOUT_MS,
  createLoginManager,
  reconnectPlan,
} from './login'

function org(partial: Partial<OrgWithStatus> & { username: string }): OrgWithStatus {
  return {
    alias: null,
    instanceUrl: 'https://acme.my.salesforce.com',
    orgType: 'production',
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
    environment: null,
    ...partial,
  }
}

/** A gateway whose logins stay pending until the test settles them; aborting rejects like runSf. */
function fakeGateway() {
  const calls: { input: LoginInput; resolve: (r: LoginResult) => void; reject: (e: unknown) => void }[] = []
  return {
    calls,
    gateway: {
      login(input: LoginInput): Promise<LoginResult> {
        return new Promise<LoginResult>((resolve, reject) => {
          calls.push({ input, resolve, reject })
          input.signal?.addEventListener('abort', () =>
            reject(new OrgGatewayError({ kind: 'canceled', name: 'Canceled', message: 'Command canceled.' })),
          )
        })
      },
    },
  }
}

function fakeTimers() {
  const timers = new Map<number, () => void>()
  let next = 1
  return {
    timers,
    setTimer: (callback: () => void, ms: number) => {
      expect(ms).toBe(LOGIN_TIMEOUT_MS)
      const id = next++
      timers.set(id, callback)
      return id
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    fireAll: () => [...timers.values()].forEach((callback) => callback()),
  }
}

function setup(orgs: OrgWithStatus[] = []) {
  const fake = fakeGateway()
  const timers = fakeTimers()
  const refreshes: (boolean | undefined)[] = []
  let current = orgs
  let n = 0
  const manager = createLoginManager({
    gateway: async () => fake.gateway,
    registry: () => ({
      listOrgsWithStatus: async (options?: { refresh?: boolean }) => {
        refreshes.push(options?.refresh)
        return { orgs: current, environments: [], fetchedAt: new Date(0).toISOString() }
      },
    }),
    now: () => Date.parse('2026-12-11T10:00:00.000Z'),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    newId: () => `login-${++n}`,
  })
  return { manager, fake, timers, refreshes, setOrgs: (next: OrgWithStatus[]) => (current = next) }
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('LoginManager.start', () => {
  it('starts a login with the Login_Type URL and returns the waiting state at once', async () => {
    const { manager, fake } = setup()
    const started = await manager.start({ loginType: 'sandbox', alias: 'uat' })
    expect(started).toEqual({
      ok: true,
      value: { state: 'waiting', id: 'login-1', alias: 'uat', startedAt: '2026-12-11T10:00:00.000Z' },
    })
    await flush()
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].input).toMatchObject({ alias: 'uat', instanceUrl: 'https://test.salesforce.com' })
    expect(manager.status()).toMatchObject({ state: 'waiting', alias: 'uat' })
  })

  it('rejects invalid aliases, duplicate aliases, and bad custom domains', async () => {
    const { manager, fake } = setup([org({ username: 'a@x.com', alias: 'dev' })])
    expect(await manager.start({ loginType: 'production', alias: 'bad alias' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_alias', rule: 'characters' },
    })
    expect(await manager.start({ loginType: 'production', alias: 'dev' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_alias', rule: 'duplicate' },
    })
    expect(
      await manager.start({ loginType: 'custom', alias: 'new', customUrl: 'http://acme.my.salesforce.com' }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_url', rule: 'https' } })
    expect(fake.calls).toHaveLength(0)
    expect(manager.status()).toEqual({ state: 'idle' })
  })

  it('lets a reconnect reuse the alias of the org it reconnects', async () => {
    const { manager } = setup([org({ username: 'a@x.com', alias: 'dev', connectedStatus: 'RefreshTokenAuthError' })])
    const started = await manager.start({ loginType: 'production', alias: 'dev', expectUsername: 'a@x.com' })
    expect(started.ok).toBe(true)
  })

  it('refuses a second login while one is waiting and names the waiting alias', async () => {
    const { manager } = setup()
    await manager.start({ loginType: 'production', alias: 'first' })
    const second = await manager.start({ loginType: 'production', alias: 'second' })
    expect(second).toEqual({
      ok: false,
      error: {
        code: 'login_in_progress',
        message: 'A login for "first" is already waiting in the browser.',
        waitingAlias: 'first',
      },
    })
    expect(manager.status()).toMatchObject({ state: 'waiting', alias: 'first', id: 'login-1' })
  })

  it('refuses a concurrent start that races the first one', async () => {
    const { manager } = setup()
    const [a, b] = await Promise.all([
      manager.start({ loginType: 'production', alias: 'first' }),
      manager.start({ loginType: 'production', alias: 'second' }),
    ])
    expect(a.ok).toBe(true)
    expect(b).toMatchObject({ ok: false, error: { code: 'login_in_progress', waitingAlias: 'first' } })
  })
})

describe('LoginManager outcomes', () => {
  it('refreshes the org list after success and reports the org and Dev Hub flag', async () => {
    const { manager, fake, refreshes, setOrgs, timers } = setup()
    await manager.start({ loginType: 'production', alias: 'hub' })
    await flush()
    setOrgs([org({ username: 'hub@x.com', alias: 'hub', isDevHub: true })])
    fake.calls[0].resolve({ username: 'hub@x.com', orgId: '00D000000000001AAA', instanceUrl: 'https://hub.my.salesforce.com' })
    const final = await manager.settled()
    expect(refreshes.at(-1)).toBe(true)
    expect(final).toMatchObject({ state: 'succeeded', id: 'login-1', isDevHub: true, org: { username: 'hub@x.com', alias: 'hub' } })
    expect(final).not.toHaveProperty('usernameMismatch')
    expect(timers.timers.size).toBe(0)
  })

  it('flags a reconnect that authorized a different username', async () => {
    const { manager, fake, setOrgs } = setup()
    await manager.start({ loginType: 'production', alias: 'qa', expectUsername: 'qa@x.com' })
    await flush()
    setOrgs([org({ username: 'other@x.com', alias: 'qa' })])
    fake.calls[0].resolve({ username: 'other@x.com', orgId: '00D000000000002AAA', instanceUrl: 'https://o.my.salesforce.com' })
    expect(await manager.settled()).toMatchObject({ state: 'succeeded', usernameMismatch: { expected: 'qa@x.com' } })
  })

  it('reports the CLI error message on failure', async () => {
    const { manager, fake } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    fake.calls[0].reject(new OrgGatewayError({ kind: 'command_failed', name: 'AuthError', message: 'Invalid grant.' }))
    expect(await manager.settled()).toEqual({ state: 'failed', id: 'login-1', message: 'Invalid grant.' })
  })

  it('cancel aborts the CLI process and marks the request canceled', async () => {
    const { manager, fake } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    expect(manager.cancel('wrong-id')).toMatchObject({ state: 'waiting' })
    expect(manager.cancel('login-1')).toEqual({ state: 'canceled', id: 'login-1', message: LOGIN_CANCELED_MESSAGE })
    expect(fake.calls[0].input.signal?.aborted).toBe(true)
    expect(await manager.settled()).toMatchObject({ state: 'canceled' })
    // A new login can start afterwards.
    expect((await manager.start({ loginType: 'production', alias: 'dev' })).ok).toBe(true)
  })

  it('times out after 5 minutes and stops the CLI process', async () => {
    const { manager, fake, timers } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    timers.fireAll()
    expect(manager.status()).toEqual({ state: 'timed_out', id: 'login-1', message: LOGIN_TIMED_OUT_MESSAGE })
    expect(fake.calls[0].input.signal?.aborted).toBe(true)
  })

  it('maps a runner timeout to timed_out', async () => {
    const { manager, fake } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    fake.calls[0].reject(new OrgGatewayError({ kind: 'timeout', name: 'SfTimeout', message: 'Timed out.' }))
    expect(await manager.settled()).toMatchObject({ state: 'timed_out', message: LOGIN_TIMED_OUT_MESSAGE })
  })
})

describe('LoginManager example scenarios (Req 1.8, 1.9, 1.11, 1.14, 2.6)', () => {
  it('cancel after the login finished does not change the outcome (Req 1.8)', async () => {
    const { manager, fake } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    fake.calls[0].resolve({ username: 'dev@x.com', orgId: '00D000000000003AAA', instanceUrl: 'https://d.my.salesforce.com' })
    await manager.settled()
    expect(manager.cancel('login-1')).toMatchObject({ state: 'succeeded', id: 'login-1' })
    expect(fake.calls[0].input.signal?.aborted).toBe(false)
  })

  it('times out at exactly 5 minutes with the default timer (Req 1.9)', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeGateway()
      const manager = createLoginManager({
        gateway: async () => fake.gateway,
        registry: () => ({
          listOrgsWithStatus: async () => ({ orgs: [], environments: [], fetchedAt: new Date(0).toISOString() }),
        }),
        newId: () => 'login-t',
      })
      await manager.start({ loginType: 'production', alias: 'dev' })
      await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS - 1)
      expect(manager.status()).toMatchObject({ state: 'waiting', id: 'login-t' })
      expect(fake.calls[0].input.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(manager.status()).toEqual({ state: 'timed_out', id: 'login-t', message: LOGIN_TIMED_OUT_MESSAGE })
      expect(fake.calls[0].input.signal?.aborted).toBe(true)
      expect(await manager.settled()).toMatchObject({ state: 'timed_out' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a login that succeeds before 5 minutes is not timed out later (Req 1.9)', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeGateway()
      const manager = createLoginManager({
        gateway: async () => fake.gateway,
        registry: () => ({
          listOrgsWithStatus: async () => ({ orgs: [], environments: [], fetchedAt: new Date(0).toISOString() }),
        }),
      })
      await manager.start({ loginType: 'production', alias: 'dev' })
      await vi.advanceTimersByTimeAsync(60_000)
      fake.calls[0].resolve({ username: 'dev@x.com', orgId: '00D000000000004AAA', instanceUrl: 'https://d.my.salesforce.com' })
      await manager.settled()
      await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS)
      expect(manager.status()).toMatchObject({ state: 'succeeded' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the CLI message of a plain Error, with secrets redacted (Req 1.14)', async () => {
    const { manager, fake } = setup()
    await manager.start({ loginType: 'production', alias: 'dev' })
    await flush()
    const sessionId = `00D000000000001!${'A'.repeat(48)}`
    fake.calls[0].reject(new Error(`OAuth failed for session ${sessionId}`))
    const final = await manager.settled()
    expect(final).toMatchObject({ state: 'failed', id: 'login-1' })
    const message = (final as { message: string }).message
    expect(message).toContain('OAuth failed for session')
    expect(message).not.toContain(sessionId)
  })

  it('reads sf org list without the cache only after the login succeeds (Req 1.11)', async () => {
    const { manager, fake, refreshes, setOrgs } = setup()
    await manager.start({ loginType: 'sandbox', alias: 'uat' })
    await flush()
    // Only the uncached alias check ran before the login finished.
    expect(refreshes).toEqual([undefined])
    setOrgs([org({ username: 'uat@x.com', alias: 'uat', orgType: 'sandbox' })])
    fake.calls[0].resolve({ username: 'uat@x.com', orgId: '00D000000000005AAA', instanceUrl: 'https://u.sandbox.my.salesforce.com' })
    const final = await manager.settled()
    expect(refreshes).toEqual([undefined, true])
    expect(final).toMatchObject({
      state: 'succeeded',
      isDevHub: false,
      org: { username: 'uat@x.com', alias: 'uat', orgType: 'sandbox' },
    })
  })

  it('flags a username mismatch when reconnecting an aliased Environment (Req 2.6)', async () => {
    const env = { alias: 'qa', username: 'qa@x.com', orgType: 'sandbox' as const, instanceUrl: null }
    const { manager, fake, setOrgs } = setup([org({ username: 'qa@x.com', alias: 'qa', connectedStatus: 'RefreshTokenAuthError' })])
    const plan = reconnectPlan(env)
    const started = await manager.start({ loginType: plan.loginType, alias: plan.alias, expectUsername: env.username })
    expect(started.ok).toBe(true)
    await flush()
    expect(fake.calls[0].input).toMatchObject({ alias: 'qa', instanceUrl: 'https://test.salesforce.com' })
    setOrgs([org({ username: 'someone-else@x.com', alias: 'qa', orgType: 'sandbox' })])
    fake.calls[0].resolve({ username: 'someone-else@x.com', orgId: '00D000000000006AAA', instanceUrl: 'https://o.my.salesforce.com' })
    expect(await manager.settled()).toMatchObject({
      state: 'succeeded',
      org: { username: 'someone-else@x.com' },
      usernameMismatch: { expected: 'qa@x.com' },
    })
  })

  it('reports no mismatch when the reconnect authorizes the same username (Req 2.6)', async () => {
    const env = { alias: 'qa', username: 'qa@x.com', orgType: 'production' as const, instanceUrl: null }
    const { manager, fake, setOrgs } = setup([org({ username: 'qa@x.com', alias: 'qa', connectedStatus: 'RefreshTokenAuthError' })])
    const plan = reconnectPlan(env)
    await manager.start({ loginType: plan.loginType, alias: plan.alias, expectUsername: env.username })
    await flush()
    setOrgs([org({ username: 'qa@x.com', alias: 'qa' })])
    fake.calls[0].resolve({ username: 'qa@x.com', orgId: '00D000000000007AAA', instanceUrl: 'https://acme.my.salesforce.com' })
    const final = await manager.settled()
    expect(final).toMatchObject({ state: 'succeeded', org: { username: 'qa@x.com', connectedStatus: 'Connected' } })
    expect(final).not.toHaveProperty('usernameMismatch')
  })
})

describe('reconnectPlan', () => {
  it('uses the alias, or the username when there is no alias', () => {
    expect(reconnectPlan({ alias: 'qa', username: 'qa@x.com', orgType: 'production', instanceUrl: null }).alias).toBe('qa')
    expect(reconnectPlan({ alias: null, username: 'qa@x.com', orgType: 'production', instanceUrl: null }).alias).toBe('qa@x.com')
    expect(reconnectPlan({ alias: '', username: 'qa@x.com', orgType: 'production', instanceUrl: null }).alias).toBe('qa@x.com')
  })

  it('uses a stored instance URL as a custom domain, otherwise the org type URL', () => {
    expect(
      reconnectPlan({ alias: 'a', username: 'u', orgType: 'sandbox', instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com' }),
    ).toEqual({ alias: 'a', loginType: 'custom', instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com' })
    expect(reconnectPlan({ alias: 'a', username: 'u', orgType: 'sandbox', instanceUrl: null })).toEqual({
      alias: 'a',
      loginType: 'sandbox',
      instanceUrl: 'https://test.salesforce.com',
    })
    expect(reconnectPlan({ alias: 'a', username: 'u', orgType: 'production', instanceUrl: null })).toEqual({
      alias: 'a',
      loginType: 'production',
      instanceUrl: 'https://login.salesforce.com',
    })
    expect(reconnectPlan({ alias: 'a', username: 'u', orgType: 'scratch', instanceUrl: null }).loginType).toBe('production')
  })
})
