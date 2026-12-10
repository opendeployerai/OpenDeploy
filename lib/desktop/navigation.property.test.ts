// Feature: desktop-and-npm-distribution, Property 6: Navigation classification is total and origin-correct
// **Validates: Requirements 6.3, 6.4, 6.5**
//
// For every URL and Server_Origin: a same-origin URL is 'in-app'; an http:/https:
// URL on another origin is 'external'; any other scheme on another origin is
// 'block'. Unparseable input is blocked, and the function never throws.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyNavigation, type NavigationKind } from './navigation'

const RUNS = { numRuns: 200 }
const KINDS: NavigationKind[] = ['in-app', 'external', 'block']

const webScheme = fc.constantFrom('http', 'https')
const host = fc.constantFrom('127.0.0.1', 'localhost', 'example.com', 'login.salesforce.com', 'github.com')
// Non-default ports so origin normalization never collapses two distinct origins.
const port = fc.integer({ min: 1024, max: 65535 })
const pathPart = fc.array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/), { maxLength: 4 }).map((s) => '/' + s.join('/'))
const query = fc.option(fc.stringMatching(/^[a-z0-9=&]{1,12}$/), { nil: undefined }).map((q) => (q ? `?${q}` : ''))
const hash = fc.option(fc.stringMatching(/^[a-z0-9]{1,8}$/), { nil: undefined }).map((h) => (h ? `#${h}` : ''))
const suffix = fc.tuple(pathPart, query, hash).map(([p, q, h]) => p + q + h)

const origin = fc.record({ scheme: webScheme, host, port }).map((o) => ({ ...o, text: `${o.scheme}://${o.host}:${o.port}` }))

describe('Property 6: classifyNavigation', () => {
  it('same-origin URLs load in-app (R6.3)', () => {
    fc.assert(
      fc.property(origin, suffix, fc.boolean(), (server, rest, trailingSlash) => {
        const serverOrigin = trailingSlash ? `${server.text}/` : server.text
        expect(classifyNavigation(server.text + rest, serverOrigin)).toBe('in-app')
      }),
      RUNS,
    )
  })

  it('http/https URLs on a different origin open externally (R6.4)', () => {
    fc.assert(
      fc.property(
        fc.tuple(origin, origin).filter(([s, t]) => s.text !== t.text),
        suffix,
        ([server, target], rest) => {
          expect(classifyNavigation(target.text + rest, server.text)).toBe('external')
        },
      ),
      RUNS,
    )
  })

  it('non-http(s) schemes on a different origin are blocked (R6.5)', () => {
    const otherUrl = fc.oneof(
      fc.tuple(fc.constantFrom('file', 'ftp', 'ws', 'wss', 'myapp', 'vscode'), host, suffix).map(
        ([s, h, r]) => `${s}://${h}${r}`,
      ),
      fc.stringMatching(/^[a-z0-9]{1,10}$/).map((s) => `javascript:alert(${JSON.stringify(s)})`),
      fc.stringMatching(/^[a-z0-9]{0,10}$/).map((s) => `data:text/html,${s}`),
      fc.stringMatching(/^[a-z0-9]{1,8}$/).map((s) => `mailto:${s}@example.com`),
      suffix.map((r) => `about:blank${r.includes('#') ? r.slice(r.indexOf('#')) : ''}`),
    )
    fc.assert(
      fc.property(origin, otherUrl, (server, url) => {
        expect(classifyNavigation(url, server.text)).toBe('block')
      }),
      RUNS,
    )
  })

  it('unparseable URLs are blocked', () => {
    const garbage = fc.oneof(
      fc.constant(''),
      fc.stringMatching(/^[a-z0-9 ./]{1,20}$/).filter((s) => !/^[a-z][a-z0-9+.-]*:/i.test(s)),
      fc.constant('http://'),
      fc.constant('://no-scheme'),
    )
    fc.assert(
      fc.property(origin, garbage, (server, url) => {
        expect(classifyNavigation(url, server.text)).toBe('block')
      }),
      RUNS,
    )
  })

  it('is total: any pair of strings yields exactly one kind without throwing', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl()), fc.oneof(fc.string(), origin.map((o) => o.text)), (url, server) => {
        expect(KINDS).toContain(classifyNavigation(url, server))
      }),
      RUNS,
    )
  })
})
