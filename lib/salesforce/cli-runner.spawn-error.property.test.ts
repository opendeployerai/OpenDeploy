/**
 * Feature: compare-retrieve-errors, Property 4: Spawn error classification
 *
 * For all error codes (the Node errno list plus random strings),
 * `classifySpawnError` returns `not_installed` if and only if the code is
 * ENOENT or EACCES. Every other result is `command_failed`, names the code,
 * and does not contain the installation URL.
 *
 * **Validates: Requirements 2.3, 3.4**
 */

import { constants } from 'node:os'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { CLI_INSTALL_URL, classifySpawnError } from './cli-runner'

const NOT_INSTALLED_CODES = new Set(['ENOENT', 'EACCES'])

/** Every errno name Node knows on this platform, plus the two too-long codes on any platform. */
const ERRNO_CODES = [...new Set([...Object.keys(constants.errno), 'ENAMETOOLONG', 'E2BIG', 'ENOENT', 'EACCES'])]

/** Code-shaped random strings, like Node's errno and system error codes (e.g. `ERR_X`, `UNKNOWN`). */
const randomCode = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,24}$/)

const codeArb = fc.oneof(fc.constantFrom(...ERRNO_CODES), randomCode)

/** Message text Node puts on spawn errors: `spawn <path> <CODE>` with an arbitrary path. */
const messageArb = fc.oneof(
  fc.constant(''),
  fc.stringMatching(/^[A-Za-z0-9 :\\/._-]{0,80}$/).map((p) => `spawn ${p}`),
)

function spawnError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  return error
}

describe('Feature: compare-retrieve-errors, Property 4: Spawn error classification', () => {
  it('returns not_installed iff the code is ENOENT or EACCES; otherwise command_failed naming the code, without the install URL', () => {
    fc.assert(
      fc.property(codeArb, messageArb, (code, message) => {
        const result = classifySpawnError(spawnError(code, message))

        expect(result.ok).toBe(false)
        if (result.ok) return

        if (NOT_INSTALLED_CODES.has(code)) {
          expect(result.error.kind).toBe('not_installed')
          expect(result.error.message).toContain(CLI_INSTALL_URL)
        } else {
          expect(result.error.kind).toBe('command_failed')
          expect(result.error.message).toContain(`(${code})`)
          expect(result.error.message).not.toContain(CLI_INSTALL_URL)
        }
      }),
      { numRuns: 300 },
    )
  })
})
