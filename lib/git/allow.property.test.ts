import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  ALLOWED_SUBCOMMANDS,
  FORBIDDEN_FLAGS,
  FORBIDDEN_SUBCOMMANDS,
  checkGitArgs,
  isForbiddenFlag,
} from './allow'

// Feature: local-projects-and-version-control, Property 12
// Forbidden git commands are always rejected.
// **Validates: Requirements 8.8**

const allowedSet: ReadonlySet<string> = new Set(ALLOWED_SUBCOMMANDS)
const forbiddenSubSet: ReadonlySet<string> = new Set(FORBIDDEN_SUBCOMMANDS)

const allowedSub = fc.constantFrom(...ALLOWED_SUBCOMMANDS)
const forbiddenSub = fc.constantFrom(...FORBIDDEN_SUBCOMMANDS)
const forbiddenFlag = fc.constantFrom(...FORBIDDEN_FLAGS)

/**
 * Other spellings git accepts for a forbidden flag: an attached value, an
 * unambiguous long-flag prefix, or a short-flag bundle holding a forbidden
 * letter. Every value is checked against `isForbiddenFlag` before use.
 */
const forbiddenSpelling = fc.oneof(
  fc
    .tuple(fc.constantFrom(...FORBIDDEN_FLAGS.filter((f) => f.startsWith('--'))), fc.stringMatching(/^[a-z/]{0,8}$/))
    .map(([flag, value]) => `${flag}=${value}`),
  fc
    .constantFrom(...FORBIDDEN_FLAGS.filter((f) => f.startsWith('--')))
    .chain((flag) => fc.integer({ min: 3, max: flag.length }).map((n) => flag.slice(0, n))),
  fc
    .tuple(fc.stringMatching(/^[a-z]{0,3}$/), fc.constantFrom('f', 'D'), fc.stringMatching(/^[a-z]{0,3}$/))
    .map(([pre, letter, post]) => `-${pre}${letter}${post}`)
    .filter((s) => s.length >= 3),
)

/**
 * Ordinary arguments OpenDeployer really passes: refs, remotes, paths, and
 * harmless flags. None is a forbidden subcommand, a forbidden flag, or a
 * subcommand-specific dangerous mode (`-C`, `-M`, `-B`, `-W`, `--worktree`).
 */
const safeFlag = fc.constantFrom(
  '--',
  '--staged',
  '-u',
  '-m',
  '--ff-only',
  '--set-upstream',
  '--porcelain=v2',
  '--format=%(refname)',
  '--no-ff',
  '--quiet',
  '-c',
  '--is-inside-work-tree',
)
const safeWord = fc
  .stringMatching(/^[a-z0-9][a-z0-9._/-]{0,11}$/)
  .filter((s) => !forbiddenSubSet.has(s))
const safeArg = fc.oneof(safeFlag, safeWord, fc.constantFrom('main', 'origin', 'feature/x', 'src/a.cls'))

/** Any token at all: interesting ones mixed with arbitrary strings. */
const anyArg = fc.oneof(
  { weight: 3, arbitrary: safeArg },
  { weight: 2, arbitrary: allowedSub },
  { weight: 2, arbitrary: forbiddenSub },
  { weight: 2, arbitrary: forbiddenFlag },
  { weight: 2, arbitrary: forbiddenSpelling },
  { weight: 2, arbitrary: fc.string({ maxLength: 12 }) },
)

/** Inserts `token` into `rest` at an arbitrary index from 0..rest.length. */
const insertAnywhere = (rest: fc.Arbitrary<string[]>, token: fc.Arbitrary<string>) =>
  fc
    .tuple(rest, token)
    .chain(([arr, t]) =>
      fc.integer({ min: 0, max: arr.length }).map((i) => [...arr.slice(0, i), t, ...arr.slice(i)]),
    )

describe('Property 12: forbidden git commands are always rejected', () => {
  it('rejects when the first element is not allowed or any element is a forbidden subcommand or flag; acceptance implies none of these', () => {
    fc.assert(
      fc.property(fc.array(anyArg, { maxLength: 8 }), (args) => {
        const result = checkGitArgs(args)
        const firstAllowed = args.length > 0 && allowedSet.has(args[0])
        const hasForbidden = args.some((a) => forbiddenSubSet.has(a) || isForbiddenFlag(a))
        if (!firstAllowed || hasForbidden) {
          expect(result.ok).toBe(false)
        }
        if (result.ok) {
          expect(firstAllowed).toBe(true)
          expect(hasForbidden).toBe(false)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('rejects an allowed subcommand followed by a forbidden subcommand at any position', () => {
    fc.assert(
      fc.property(
        fc.tuple(allowedSub, insertAnywhere(fc.array(safeArg, { maxLength: 6 }), forbiddenSub)),
        ([sub, rest]) => {
          const result = checkGitArgs([sub, ...rest])
          expect(result.ok).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('rejects a forbidden flag, in any accepted spelling, at any position', () => {
    fc.assert(
      fc.property(
        fc.tuple(
          allowedSub,
          insertAnywhere(fc.array(safeArg, { maxLength: 6 }), fc.oneof(forbiddenFlag, forbiddenSpelling)),
        ),
        ([sub, rest]) => {
          const result = checkGitArgs([sub, ...rest])
          expect(result.ok).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('rejects any array whose first element is a forbidden or unknown subcommand', () => {
    const notAllowedFirst = fc.oneof(
      forbiddenSub,
      forbiddenFlag,
      fc.string({ maxLength: 12 }).filter((s) => !allowedSet.has(s)),
    )
    fc.assert(
      fc.property(fc.tuple(notAllowedFirst, fc.array(anyArg, { maxLength: 6 })), ([first, rest]) => {
        expect(checkGitArgs([first, ...rest]).ok).toBe(false)
      }),
      { numRuns: 200 },
    )
    expect(checkGitArgs([]).ok).toBe(false)
  })

  it('accepts an allowed subcommand with only ordinary arguments', () => {
    fc.assert(
      fc.property(fc.tuple(allowedSub, fc.array(safeArg, { maxLength: 6 })), ([sub, rest]) => {
        // `restore` is only allowed in its unstaging form.
        const args = sub === 'restore' ? [sub, '--staged', ...rest] : [sub, ...rest]
        expect(checkGitArgs(args)).toEqual({ ok: true })
      }),
      { numRuns: 200 },
    )
  })

  it('rejects the named dangerous commands for every surrounding argument list', () => {
    const named: string[][] = [
      ['reset', '--hard'],
      ['rebase'],
      ['push', '--force'],
      ['push', '-f'],
      ['push', '--force-with-lease'],
      ['filter-branch'],
      ['merge', '--squash'],
      ['branch', '-D'],
      ['clean'],
    ]
    fc.assert(
      fc.property(
        fc.constantFrom(...named),
        fc.array(safeArg, { maxLength: 4 }),
        fc.array(safeArg, { maxLength: 4 }),
        (cmd, before, after) => {
          // The command stays at the front so its subcommand is the git subcommand.
          expect(checkGitArgs([...cmd, ...before, ...after]).ok).toBe(false)
          // Behind an allowed subcommand, the dangerous tokens are still caught.
          expect(checkGitArgs(['status', ...before, ...cmd, ...after]).ok).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })
})
