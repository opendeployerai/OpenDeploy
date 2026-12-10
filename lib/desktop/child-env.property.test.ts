// Property 5: Child env preserves OPENDEPLOY_* and PATH.
// **Validates: Requirements 3.11, 5.7, 9.2, 9.3**
//
// For every parent env map, `buildChildEnv` keeps every defined `OPENDEPLOY_*`
// key and the `PATH` key (in whatever casing the parent used, e.g. Windows
// `Path`) with its value unchanged, and binds the server with
// `HOSTNAME=127.0.0.1` and `PORT=String(port)`.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { buildChildEnv, type Env } from './child-env'

const RUNS = 200

const NAME_CHARS = ['A', 'B', 'Z', '0', '9', '_']
// Values stress separators, spaces, quotes, `=`, unicode and the empty string.
const VALUE_CHARS = ['a', 'Z', '0', ' ', ':', ';', '\\', '/', '"', "'", '=', '$', '%', 'é', '日', '🚀']

const suffix = fc
  .array(fc.constantFrom(...NAME_CHARS), { minLength: 1, maxLength: 12 })
  .map((cs) => cs.join(''))

const value = fc.array(fc.constantFrom(...VALUE_CHARS), { maxLength: 30 }).map((cs) => cs.join(''))

/** A value that is sometimes undefined, as `process.env` entries can be. */
const maybeValue = fc.option(value, { nil: undefined, freq: 5 })

const opendeployKey = suffix.map((s) => `OPENDEPLOY_${s}`)
const otherKey = fc.oneof(
  suffix,
  fc.constantFrom('SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'NODE_ENV', 'ComSpec'),
)
const pathKey = fc.constantFrom('PATH', 'Path', 'path')
const overriddenKey = fc.constantFrom('HOSTNAME', 'hostname', 'HostName', 'PORT', 'Port', 'port')

/** A parent env with OPENDEPLOY_* keys, at most one PATH key, noise, and stale HOSTNAME/PORT. */
const parentEnv: fc.Arbitrary<Env> = fc
  .record({
    opendeploy: fc.array(fc.tuple(opendeployKey, maybeValue), { maxLength: 8 }),
    path: fc.option(fc.tuple(pathKey, maybeValue), { nil: undefined }),
    other: fc.array(fc.tuple(otherKey, maybeValue), { maxLength: 8 }),
    overridden: fc.array(fc.tuple(overriddenKey, maybeValue), { maxLength: 3 }),
  })
  .map(({ opendeploy, path, other, overridden }) => {
    const env: Env = {}
    for (const [k, v] of [...other, ...overridden, ...opendeploy]) env[k] = v
    if (path) env[path[0]] = path[1]
    return env
  })

const port = fc.integer({ min: 1, max: 65535 })

describe('Property 5: buildChildEnv preserves OPENDEPLOY_* and PATH', () => {
  it('keeps every defined OPENDEPLOY_* and PATH entry unchanged and sets HOSTNAME/PORT', () => {
    fc.assert(
      fc.property(parentEnv, port, (parent, p) => {
        const snapshot = { ...parent }
        const env = buildChildEnv(parent, p)

        for (const [key, val] of Object.entries(parent)) {
          if (val === undefined) continue
          if (key.startsWith('OPENDEPLOY_') || key.toLowerCase() === 'path') {
            expect(Object.prototype.hasOwnProperty.call(env, key)).toBe(true)
            expect(env[key]).toBe(val)
          }
        }

        expect(env.HOSTNAME).toBe('127.0.0.1')
        expect(env.PORT).toBe(String(p))
        // No conflicting HOSTNAME/PORT variant survives in another casing.
        const bindKeys = Object.keys(env).filter((k) => ['hostname', 'port'].includes(k.toLowerCase()))
        expect(bindKeys.sort()).toEqual(['HOSTNAME', 'PORT'])
        // The parent env is not mutated.
        expect(parent).toEqual(snapshot)
      }),
      { numRuns: RUNS },
    )
  })
})
