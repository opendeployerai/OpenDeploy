import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import fc from 'fast-check'
import { afterAll, describe, expect, it } from 'vitest'
import {
  RESERVED_BRANCH_PREFIXES,
  featureBranchName,
  hasReservedPrefix,
  isValidBranchName,
  isValidRemoteName,
  promotionBranchName,
} from './refs'

// Feature: local-projects-and-version-control, Property 14
// Branch and remote names are valid and non-flaglike.
// **Validates: Requirements 8.3, 8.4, 13.4**

/**
 * Independent model of the `git check-ref-format --branch` rules plus the
 * no-leading-hyphen rule (R8.3). Written separately from `refs.ts` so the
 * property compares two implementations rather than one against itself.
 */
function branchRulesAllow(s: string): boolean {
  if (s.length === 0) return false
  if (s[0] === '-') return false
  if (s === '@' || s === 'HEAD') return false
  for (const ch of s) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return false
    if (' ~^:?*[\\'.includes(ch)) return false
  }
  if (s.includes('..') || s.includes('@{') || s.includes('//')) return false
  if (s[0] === '/' || s[s.length - 1] === '/' || s[s.length - 1] === '.') return false
  return s.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
}

function remoteRulesAllow(s: string): boolean {
  if (s.length === 0 || s[0] === '-') return false
  for (const ch of s) {
    if (!/[A-Za-z0-9_.-]/.test(ch)) return false
  }
  return true
}

/** Tokens chosen to hit every rule boundary: hyphens, dots, `.lock`, `@{`, slashes, forbidden chars. */
const PRINTABLE_TOKENS = [
  'a', 'Z', '0', '9', '_', 'main', 'uat', 'US-0001',
  '-', '.', '..', '.lock', 'lock', '/', '//', '@', '@{', '{', '}',
  ' ', '~', '^', ':', '?', '*', '[', ']', '\\', '"', "'", '#', '!', '+', '=', ',',
  'feature/', 'promotion/', 'HEAD',
]
const CONTROL_TOKENS = ['\t', '\n', '\x01', '\x1f', '\x7f', '\x00']
const UNICODE_TOKENS = ['é', '分支', '\u00a0']

const tokenArb = fc.constantFrom(...PRINTABLE_TOKENS, ...CONTROL_TOKENS, ...UNICODE_TOKENS)
const adversarialArb = fc.oneof(
  fc.array(tokenArb, { minLength: 0, maxLength: 8 }).map((t) => t.join('')),
  fc.string({ maxLength: 12 }),
)
const printableArb = fc
  .array(fc.constantFrom(...PRINTABLE_TOKENS), { minLength: 1, maxLength: 6 })
  .map((t) => t.join(''))

const remoteArb = fc.oneof(
  fc.array(fc.constantFrom('a', 'Z', '0', '_', '.', '-', '/', ' ', '@', ':', 'é', '\t', '\x00'), {
    minLength: 0,
    maxLength: 8,
  }).map((t) => t.join('')),
  fc.string({ maxLength: 10 }),
)

const idArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,11}$/)

describe('Property 14: branch and remote names are valid and non-flaglike', () => {
  it('isValidBranchName accepts exactly the names the branch rules allow, and never a leading "-"', () => {
    fc.assert(
      fc.property(adversarialArb, (name) => {
        const result = isValidBranchName(name)
        expect(result.ok).toBe(branchRulesAllow(name))
        if (result.ok) expect(name.startsWith('-')).toBe(false)
        else expect(result.reason.length).toBeGreaterThan(0)
      }),
      { numRuns: 500 },
    )
  })

  it('isValidRemoteName accepts exactly non-empty [A-Za-z0-9_.-] names not starting with "-"', () => {
    fc.assert(
      fc.property(remoteArb, (name) => {
        const result = isValidRemoteName(name)
        expect(result.ok).toBe(remoteRulesAllow(name))
        if (result.ok) expect(name.startsWith('-')).toBe(false)
      }),
      { numRuns: 300 },
    )
  })

  it('hasReservedPrefix is true for every string starting with feature/ or promotion/', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RESERVED_BRANCH_PREFIXES), fc.string({ maxLength: 12 }), (prefix, rest) => {
        expect(hasReservedPrefix(prefix + rest)).toBe(true)
      }),
      { numRuns: 200 },
    )
    fc.assert(
      fc.property(adversarialArb, (name) => {
        const expected = name.startsWith('feature/') || name.startsWith('promotion/')
        expect(hasReservedPrefix(name)).toBe(expected)
      }),
      { numRuns: 200 },
    )
  })

  it('feature and promotion branch names are valid, reserved, and non-flaglike for valid ids', () => {
    fc.assert(
      fc.property(idArb, idArb, (storyOrPromotionId, envBranch) => {
        const feature = featureBranchName(storyOrPromotionId)
        const promotion = promotionBranchName(storyOrPromotionId, envBranch)
        for (const name of [feature, promotion]) {
          expect(isValidBranchName(name).ok).toBe(true)
          expect(hasReservedPrefix(name)).toBe(true)
          expect(name.startsWith('-')).toBe(false)
        }
      }),
      { numRuns: 100 },
    )
  })

  describe('cross-check against real git check-ref-format --branch', () => {
    const probe = spawnSync('git', ['--version'], { shell: false, encoding: 'utf8' })
    const gitAvailable = probe.status === 0
    let workDir: string | undefined

    afterAll(() => {
      if (workDir) rmSync(workDir, { recursive: true, force: true })
    })

    it.skipIf(!gitAvailable)('agrees with git on a sample of printable names', () => {
      // Run outside any repository: a fresh temp dir with discovery stopped at its parent.
      workDir = mkdtempSync(join(tmpdir(), 'opendeploy-refs-'))
      const env = {
        ...process.env,
        GIT_CEILING_DIRECTORIES: dirname(workDir),
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      }
      const gitAccepts = (name: string): boolean => {
        const r = spawnSync('git', ['check-ref-format', '--branch', name], {
          cwd: workDir,
          env,
          shell: false,
          encoding: 'utf8',
          timeout: 10_000,
        })
        return r.status === 0
      }

      fc.assert(
        fc.property(printableArb, (name) => {
          // Known difference: git expands a literal `@` to the current branch;
          // isValidBranchName rejects it because it is never a usable argument.
          fc.pre(name !== '@')
          expect({ name, ok: isValidBranchName(name).ok }).toEqual({ name, ok: gitAccepts(name) })
        }),
        { numRuns: 100 },
      )
    }, 120_000)
  })
})
