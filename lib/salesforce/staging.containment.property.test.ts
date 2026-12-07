import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StagingPathError, isStagingName, resolveStagingPath, stagingRoot } from './staging'
// Feature: salesforce-cli-integration, Property 16
// Staging paths never leave the staging root.
// **Validates: Requirements 15.1, 15.2, 15.3**

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Data folders the staging root is derived from, relative and absolute. */
const dataDirArb = fc.constantFrom(
  path.join(os.tmpdir(), 'opendeploy-data'),
  './data',
  'data/../data',
  path.resolve('.opendeploy'),
)

/** Pieces an attacker might put in a folder name. */
const fragmentArb = fc.oneof(
  fc.constantFrom(
    '..',
    '.',
    '/',
    '\\',
    '../',
    '..\\',
    'C:',
    'C:\\',
    'D:/',
    '\\\\server\\share\\',
    '/etc/passwd',
    '%2e%2e',
    '\u0000',
    '\u2025',
    '\uff0e\uff0e',
    '~',
    ' ',
    '\n',
  ),
  fc.uuid(),
  fc.string({ maxLength: 8 }),
  fc.string({ unit: 'grapheme', maxLength: 4 }),
)

/** Names built from adversarial fragments, plus UUIDs wrapped in traversal. */
const adversarialNameArb = fc.oneof(
  fc.array(fragmentArb, { minLength: 1, maxLength: 6 }).map((parts) => parts.join('')),
  fc
    .tuple(fc.uuid(), fc.constantFrom('../', '..\\', '/', '\\', 'C:\\', './', '../../'), fc.boolean())
    .map(([id, traversal, before]) => (before ? `${traversal}${id}` : `${id}${traversal === './' ? '/..' : `/${traversal}`}`)),
  fc.tuple(fc.uuid(), fc.uuid()).map(([a, b]) => `${a}/../${b}`),
  fc.uuid().map((id) => path.resolve('/', id)),
  fc.uuid().map((id) => ` ${id}`),
  fc.uuid().map((id) => `${id}\n`),
  fc.uuid(),
  fc.uuid().map((id) => id.toUpperCase()),
)

function assertContained(root: string, name: string): void {
  let result: string
  try {
    result = resolveStagingPath(root, name)
  } catch (error) {
    expect(error).toBeInstanceOf(StagingPathError)
    return
  }
  const resolvedRoot = path.resolve(root)
  const relative = path.relative(resolvedRoot, result)
  expect(relative).not.toBe('')
  expect(path.isAbsolute(relative)).toBe(false)
  expect(relative.split(/[\\/]/)).not.toContain('..')
  // Exactly one level below the root, and the folder name is a UUID.
  expect(path.dirname(result)).toBe(resolvedRoot)
  expect(UUID_PATTERN.test(path.basename(result))).toBe(true)
  expect(path.basename(result)).toBe(name)
}

describe('Property 16: staging paths never leave the staging root', () => {
  it('throws StagingPathError or returns a UUID folder directly inside the root', () => {
    fc.assert(
      fc.property(dataDirArb, adversarialNameArb, (dataDir, name) => {
        assertContained(stagingRoot(dataDir), name)
      }),
      { numRuns: 500 },
    )
  })

  it('accepts every valid UUID and places it directly inside the root', () => {
    fc.assert(
      fc.property(dataDirArb, fc.uuid(), (dataDir, id) => {
        const root = stagingRoot(dataDir)
        expect(isStagingName(id)).toBe(true)
        expect(resolveStagingPath(root, id)).toBe(path.join(path.resolve(root), id))
      }),
      { numRuns: 100 },
    )
  })

  it('rejects any name that is not exactly a UUID', () => {
    fc.assert(
      fc.property(
        dataDirArb,
        adversarialNameArb.filter((name) => !UUID_PATTERN.test(name)),
        (dataDir, name) => {
          expect(() => resolveStagingPath(stagingRoot(dataDir), name)).toThrow(StagingPathError)
        },
      ),
      { numRuns: 300 },
    )
  })
})
