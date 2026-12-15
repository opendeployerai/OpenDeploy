/**
 * Property 7: At most one waiting Login_Request.
 *
 * For all sequences of `start`, `cancel`, success, failure, and timeout events
 * applied to a LoginManager with a controllable fake gateway, at most one
 * Login_Request is in the `waiting` state at any time. A `start` while one is
 * waiting returns `login_in_progress` naming the waiting alias, and leaves the
 * waiting request unchanged.
 *
 * **Validates: Requirements 1.10**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { OrgGatewayError } from '../salesforce/gateway'
import type { LoginInput, LoginResult } from './gateway'
import { LOGIN_TIMEOUT_MS, createLoginManager, type LoginState } from './login'

type Call = {
  input: LoginInput
  live: boolean
  resolve: (r: LoginResult) => void
  reject: (e: unknown) => void
}

/** Logins stay pending until settled; aborting rejects with a 'canceled' CliError like runSf. */
function fakeGateway() {
  const calls: Call[] = []
  return {
    calls,
    gateway: {
      login(input: LoginInput): Promise<LoginResult> {
        return new Promise<LoginResult>((resolve, reject) => {
          const call: Call = {
            input,
            live: true,
            resolve: (r) => {
              call.live = false
              resolve(r)
            },
            reject: (e) => {
              call.live = false
              reject(e)
            },
          }
          calls.push(call)
          input.signal?.addEventListener('abort', () =>
            call.reject(new OrgGatewayError({ kind: 'canceled', name: 'Canceled', message: 'Command canceled.' })),
          )
        })
      },
    },
  }
}

function setup() {
  const fake = fakeGateway()
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  let n = 0
  const manager = createLoginManager({
    gateway: async () => fake.gateway,
    registry: () => ({
      listOrgsWithStatus: async () => ({ orgs: [], environments: [], fetchedAt: new Date(0).toISOString() }),
    }),
    now: () => Date.parse('2026-12-11T10:00:00.000Z'),
    setTimer: (callback, ms) => {
      expect(ms).toBe(LOGIN_TIMEOUT_MS)
      const id = nextTimer++
      timers.set(id, callback)
      return id
    },
    clearTimer: (id) => void timers.delete(id as number),
    newId: () => `login-${++n}`,
  })
  return { manager, fake, timers }
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

type Event =
  | { kind: 'start'; alias: string }
  | { kind: 'startPair'; a: string; b: string }
  | { kind: 'cancel'; right: boolean }
  | { kind: 'complete' }
  | { kind: 'fail' }
  | { kind: 'runnerTimeout' }
  | { kind: 'timeout' }

const aliasArb = fc.constantFrom('dev', 'uat', 'hub', 'qa', 'prod_1', 'scratch-2')

const eventArb: fc.Arbitrary<Event> = fc.oneof(
  { weight: 4, arbitrary: aliasArb.map((alias) => ({ kind: 'start' as const, alias })) },
  { weight: 1, arbitrary: fc.tuple(aliasArb, aliasArb).map(([a, b]) => ({ kind: 'startPair' as const, a, b })) },
  { weight: 2, arbitrary: fc.boolean().map((right) => ({ kind: 'cancel' as const, right })) },
  { weight: 2, arbitrary: fc.constant({ kind: 'complete' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'fail' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'runnerTimeout' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'timeout' as const }) },
)

function liveCalls(calls: Call[]) {
  return calls.filter((call) => call.live)
}

describe('Property 7: At most one waiting Login_Request', () => {
  it('never has more than one waiting request, and start while waiting is refused without side effects', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(eventArb, { minLength: 1, maxLength: 30 }), async (events) => {
        const { manager, fake, timers } = setup()

        for (const event of events) {
          const before: LoginState = manager.status()
          const waiting = before.state === 'waiting' ? before : null
          const live = liveCalls(fake.calls)[0]

          switch (event.kind) {
            case 'start': {
              const result = await manager.start({ loginType: 'production', alias: event.alias })
              if (waiting) {
                expect(result).toMatchObject({
                  ok: false,
                  error: { code: 'login_in_progress', waitingAlias: waiting.alias },
                })
                expect(manager.status()).toEqual(waiting)
              } else {
                expect(result).toMatchObject({ ok: true, value: { state: 'waiting', alias: event.alias } })
              }
              break
            }
            case 'startPair': {
              const callsBefore = fake.calls.length
              const results = await Promise.all([
                manager.start({ loginType: 'production', alias: event.a }),
                manager.start({ loginType: 'production', alias: event.b }),
              ])
              const okCount = results.filter((r) => r.ok).length
              if (waiting) {
                expect(okCount).toBe(0)
                for (const r of results) {
                  expect(r).toMatchObject({ ok: false, error: { code: 'login_in_progress', waitingAlias: waiting.alias } })
                }
                expect(manager.status()).toEqual(waiting)
              } else {
                expect(okCount).toBe(1)
                expect(results[1]).toMatchObject({ ok: false, error: { code: 'login_in_progress', waitingAlias: event.a } })
              }
              await flush()
              expect(fake.calls.length - callsBefore).toBe(waiting ? 0 : 1)
              break
            }
            case 'cancel':
              manager.cancel(event.right && waiting ? waiting.id : 'not-a-login')
              break
            case 'complete':
              live?.resolve({
                username: `${live.input.alias}@x.com`,
                orgId: '00D000000000001AAA',
                instanceUrl: 'https://acme.my.salesforce.com',
              })
              break
            case 'fail':
              live?.reject(new OrgGatewayError({ kind: 'command_failed', name: 'AuthError', message: 'Invalid grant.' }))
              break
            case 'runnerTimeout':
              live?.reject(new OrgGatewayError({ kind: 'timeout', name: 'SfTimeout', message: 'Timed out.' }))
              break
            case 'timeout':
              ;[...timers.values()].forEach((callback) => callback())
              break
          }

          await flush()

          // At most one Login_Request is waiting: one live CLI login, one timer, and status agrees.
          const after = manager.status()
          const nowLive = liveCalls(fake.calls)
          expect(nowLive.length).toBeLessThanOrEqual(1)
          expect(timers.size).toBeLessThanOrEqual(1)
          if (after.state === 'waiting') {
            expect(nowLive).toHaveLength(1)
            expect(nowLive[0].input.alias).toBe(after.alias)
            expect(timers.size).toBe(1)
          } else {
            expect(nowLive).toHaveLength(0)
            expect(timers.size).toBe(0)
          }
        }
      }),
      { numRuns: 200 },
    )
  })
})
