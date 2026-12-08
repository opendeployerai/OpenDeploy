import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  isUnmerged,
  parseStatusV2,
  renderStatusV2,
  type FileStatus,
  type StatusCode,
  type WorkingTreeStatus,
} from './status'

// Feature: local-projects-and-version-control, Property 15
// The porcelain v2 status parser round-trips.
// **Validates: Requirements 9.2, 9.5**

/**
 * Well-formed models follow the rules git itself obeys:
 * - lists are sorted by path and every path is unique across the model;
 * - a file in both `staged` and `changed` carries the same codes in both;
 * - `ahead`/`behind` are 0 when there is no upstream;
 * - unmerged code pairs appear only in `changed`, never in `staged`;
 * - `1`/`2` entries never use an unmerged pair;
 * - a staged-only file has worktree `' '`, a changed-only file has index `' '`.
 */

const byPath = (a: FileStatus, b: FileStatus): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/** Path segments: ASCII with spaces, or arbitrary unicode graphemes (no NUL, no `/`). */
const asciiSegment = fc.stringMatching(/^[A-Za-z0-9._ -]{1,12}$/)
const unicodeSegment = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 6 })
  .filter((s) => !s.includes('\0') && !s.includes('/'))
const segment = fc.oneof(asciiSegment, unicodeSegment, fc.constantFrom('my file.cls', 'naïve café', '日本語', 'emoji 🚀'))
const pathArb = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'))

const PLAIN_CODES: StatusCode[] = [' ', 'M', 'T', 'A', 'D', 'R', 'C']
const UNMERGED_XY = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'] as const

type TrackedSpec =
  | { type: 'ordinary'; index: StatusCode; worktree: StatusCode }
  | { type: 'rename'; index: 'R' | 'C'; worktree: StatusCode; origPath: string }
  | { type: 'unmerged'; xy: (typeof UNMERGED_XY)[number] }

const ordinaryArb: fc.Arbitrary<TrackedSpec> = fc
  .record({ index: fc.constantFrom(...PLAIN_CODES), worktree: fc.constantFrom(...PLAIN_CODES) })
  .filter(({ index, worktree }) => !(index === ' ' && worktree === ' ') && !isUnmerged({ index, worktree }))
  .map(({ index, worktree }) => ({ type: 'ordinary' as const, index, worktree }))

const renameArb: fc.Arbitrary<TrackedSpec> = fc
  .record({
    index: fc.constantFrom<'R' | 'C'>('R', 'C'),
    worktree: fc.constantFrom<StatusCode>(' ', 'M', 'T', 'D'),
    origPath: pathArb,
  })
  .map((r) => ({ type: 'rename' as const, ...r }))

const unmergedArb: fc.Arbitrary<TrackedSpec> = fc
  .constantFrom(...UNMERGED_XY)
  .map((xy) => ({ type: 'unmerged' as const, xy }))

const trackedSpecArb = fc.oneof(ordinaryArb, renameArb, unmergedArb)

const branchName = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}(\/[a-z0-9-]{1,8})?$/)

const modelArb: fc.Arbitrary<{ status: WorkingTreeStatus; ignored: string[] }> = fc
  .record({
    hasCommits: fc.boolean(),
    currentBranch: fc.option(branchName, { nil: null }),
    upstream: fc.option(branchName.map((b) => `origin/${b}`), { nil: null }),
    ahead: fc.nat({ max: 500 }),
    behind: fc.nat({ max: 500 }),
    paths: fc.uniqueArray(pathArb, { maxLength: 24 }),
    tracked: fc.array(trackedSpecArb, { maxLength: 16 }),
    untrackedCount: fc.nat({ max: 8 }),
    ignoredCount: fc.nat({ max: 4 }),
  })
  .map((r) => {
    const tracked = r.tracked.slice(0, r.paths.length)
    const trackedPaths = r.paths.slice(0, tracked.length)
    const rest = r.paths.slice(tracked.length)
    const untrackedPaths = rest.slice(0, r.untrackedCount)
    const ignored = rest.slice(r.untrackedCount, r.untrackedCount + r.ignoredCount)

    const staged: FileStatus[] = []
    const changed: FileStatus[] = []
    tracked.forEach((spec, i) => {
      const path = trackedPaths[i]
      if (spec.type === 'unmerged') {
        changed.push({ path, index: spec.xy[0] as StatusCode, worktree: spec.xy[1] as StatusCode, kind: 'tracked' })
        return
      }
      const file: FileStatus = { path, index: spec.index, worktree: spec.worktree, kind: 'tracked' }
      if (spec.type === 'rename') file.origPath = spec.origPath
      if (file.index !== ' ') staged.push({ ...file })
      if (file.worktree !== ' ') changed.push({ ...file })
    })

    const untracked: FileStatus[] = untrackedPaths.map((path) => ({
      path,
      index: '?',
      worktree: '?',
      kind: 'untracked',
    }))

    const status: WorkingTreeStatus = {
      currentBranch: r.currentBranch,
      upstream: r.upstream,
      ahead: r.upstream === null ? 0 : r.ahead,
      behind: r.upstream === null ? 0 : r.behind,
      hasCommits: r.hasCommits,
      staged: staged.sort(byPath),
      changed: changed.sort(byPath),
      untracked: untracked.sort(byPath),
    }
    return { status, ignored }
  })

describe('Property 15: porcelain v2 status parser round-trips', () => {
  it('parseStatusV2(renderStatusV2(model)) equals the model', () => {
    fc.assert(
      fc.property(modelArb, ({ status, ignored }) => {
        const text = renderStatusV2(status, { ignored })
        expect(parseStatusV2(text)).toEqual(status)
      }),
      { numRuns: 200 },
    )
  })

  it('round-trips an unborn, detached, or upstream-less branch with files', () => {
    const cases: WorkingTreeStatus[] = [
      {
        currentBranch: 'main',
        upstream: null,
        ahead: 0,
        behind: 0,
        hasCommits: false,
        staged: [{ path: 'force-app/new file.cls', index: 'A', worktree: ' ', kind: 'tracked' }],
        changed: [],
        untracked: [{ path: 'naïve 🚀.txt', index: '?', worktree: '?', kind: 'untracked' }],
      },
      {
        currentBranch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        hasCommits: true,
        staged: [
          { path: 'b.cls', index: 'R', worktree: 'M', kind: 'tracked', origPath: 'a old.cls' },
        ],
        changed: [
          { path: 'b.cls', index: 'R', worktree: 'M', kind: 'tracked', origPath: 'a old.cls' },
          { path: 'c.cls', index: 'U', worktree: 'U', kind: 'tracked' },
        ],
        untracked: [],
      },
    ]
    for (const status of cases) {
      expect(parseStatusV2(renderStatusV2(status, { ignored: ['node_modules/x'] }))).toEqual(status)
    }
  })
})
