/**
 * Update offer decision (R12.4, R12.5, R12.11, R12.12). Pure: no Electron.
 *
 * Offer an update iff:
 *   - `candidate` is a newer SemVer than `current` (SemVer 2.0.0 precedence,
 *     prerelease rules included, build metadata ignored);
 *   - when `current` is stable (no prerelease suffix), the candidate is not a
 *     prerelease, either by its GitHub release flag or by its version suffix
 *     (R12.5);
 *   - the check is manual, or `candidate` is not the skipped version
 *     (R12.11, R12.12).
 *
 * R12.4 (published, non-draft releases only) is enforced upstream by the
 * GitHub provider, which never returns drafts. Unparseable versions are never
 * offered.
 */

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: ReadonlyArray<string>
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/** Parses a SemVer 2.0.0 string (an optional leading `v` is allowed). */
export function parseSemver(version: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(version.trim())
  if (!m) return null
  const nums = [m[1], m[2], m[3]].map(Number)
  if (!nums.every(Number.isSafeInteger)) return null
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

const NUMERIC_ID = /^\d+$/

function compareIdentifiers(a: string, b: string): number {
  const aNum = NUMERIC_ID.test(a)
  const bNum = NUMERIC_ID.test(b)
  if (aNum && bNum) {
    // Identifiers may exceed safe integer range; compare by length then lexically.
    if (a.length !== b.length) return a.length < b.length ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/** SemVer precedence: negative if a < b, 0 if equal, positive if a > b. */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  const ap = a.prerelease
  const bp = b.prerelease
  if (ap.length === 0 || bp.length === 0) {
    // A version without prerelease has higher precedence than one with.
    if (ap.length === bp.length) return 0
    return ap.length === 0 ? 1 : -1
  }
  const n = Math.min(ap.length, bp.length)
  for (let i = 0; i < n; i++) {
    const c = compareIdentifiers(ap[i], bp[i])
    if (c !== 0) return c
  }
  return ap.length === bp.length ? 0 : ap.length < bp.length ? -1 : 1
}

export interface OfferInput {
  /** Installed Desktop_App version. */
  current: string
  /** Latest version reported by the GitHub provider. */
  candidate: string
  /** Whether the GitHub_Release for `candidate` is marked prerelease. */
  isPrerelease: boolean
  /** Version stored by Skip This Version, if any. */
  skipped: string | null
  /** True when started from the Check for Updates menu item. */
  manual: boolean
}

export function shouldOffer({ current, candidate, isPrerelease, skipped, manual }: OfferInput): boolean {
  const cur = parseSemver(current)
  const cand = parseSemver(candidate)
  if (!cur || !cand) return false
  if (compareSemver(cand, cur) <= 0) return false
  const candidateIsPrerelease = isPrerelease || cand.prerelease.length > 0
  if (cur.prerelease.length === 0 && candidateIsPrerelease) return false
  if (!manual && skipped !== null && candidate === skipped) return false
  return true
}
