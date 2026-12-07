import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkRequest } from './request-guard'
// Feature: salesforce-cli-integration, Property 1
// Request guard admits only local, same-origin requests.
// **Validates: Requirements 1.5, 1.6**

const portArb = fc.oneof(fc.constantFrom(3000, 3001, 80, 8080), fc.integer({ min: 1, max: 65535 }))

const otherPortArb = (port: number) =>
  fc.oneof(
    fc.constantFrom(port + 1, port - 1, 0, 65536),
    fc.integer({ min: 1, max: 65535 }),
  )

/** Host header variants: allowed, wrong port, rebinding names, IPv6, casing, missing. */
const hostArb = (port: number) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(`127.0.0.1:${port}`, `localhost:${port}`) },
    { weight: 1, arbitrary: otherPortArb(port).map((p) => `127.0.0.1:${p}`) },
    { weight: 1, arbitrary: otherPortArb(port).map((p) => `localhost:${p}`) },
    {
      weight: 2,
      arbitrary: fc.constantFrom(
        '127.0.0.1',
        'localhost',
        `LOCALHOST:${port}`,
        `Localhost:${port}`,
        `localhost.evil.com:${port}`,
        `127.0.0.1.nip.io:${port}`,
        `evil.com:${port}`,
        `[::1]:${port}`,
        `::1:${port}`,
        `0.0.0.0:${port}`,
        `127.0.0.2:${port}`,
        ` localhost:${port}`,
        `localhost:${port} `,
        `localhost:${port}.`,
        `localhost:0${port}`,
        '',
      ),
    },
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.string() },
  )

/** Origin header variants relative to the generated host. */
const originArb = (host: string | null, port: number) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constant(host === null ? null : `http://${host}`) },
    {
      weight: 3,
      arbitrary: fc.constantFrom(
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `https://127.0.0.1:${port}`,
        `https://localhost:${port}`,
        `http://localhost:${port + 1}`,
        `http://LOCALHOST:${port}`,
        `http://localhost:${port}/`,
        'null',
        'https://evil.com',
        `http://localhost.evil.com:${port}`,
        '',
      ),
    },
    { weight: 2, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.webUrl() },
  )

/** Methods in mixed case, including safe ones. */
const methodArb = fc
  .tuple(
    fc.constantFrom('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT', 'GETX', ''),
    fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
  )
  .map(([m, flips]) =>
    m
      .split('')
      .map((c, i) => (flips[i % flips.length] ? c.toLowerCase() : c))
      .join(''),
  )

const inputArb = portArb.chain((port) =>
  hostArb(port).chain((host) =>
    fc.record({
      port: fc.constant(port),
      host: fc.constant(host),
      origin: originArb(host, port),
      method: methodArb,
    }),
  ),
)

/** Independent oracle written from the property text. */
function oracle(input: { method: string; host: string | null; origin: string | null; port: number }): boolean {
  const hostOk = input.host === '127.0.0.1:' + String(input.port) || input.host === 'localhost:' + String(input.port)
  if (!hostOk) return false
  const upper = input.method.toUpperCase()
  if (upper === 'GET' || upper === 'HEAD') return true
  return input.origin === 'http://' + input.host
}

describe('Property 1: request guard admits only local, same-origin requests', () => {
  it('returns ok exactly when the oracle admits the request, and 403 otherwise', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const result = checkRequest(input)
        const expected = oracle(input)
        expect(result.ok).toBe(expected)
        if (!result.ok) {
          expect(result.status).toBe(403)
          expect(result.reason.length).toBeGreaterThan(0)
        }
      }),
      { numRuns: 500 },
    )
  })
})
