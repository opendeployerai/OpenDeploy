// Pure logic for the Release_Workflow (design, section 9). The GitHub workflow
// calls these through `node scripts/release/cli.mjs <command>`; tests import
// them directly. Nothing here touches the network, the file system, or env.

export const NPM_PACKAGE_NAME = '@opendeployerai/opendeploy'

// SemVer 2.0.0 MAJOR.MINOR.PATCH with an optional prerelease suffix. Build
// metadata (`+...`) is not part of a Release_Version.
const PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)'
const SEMVER = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
)

/**
 * True when `v` is a valid Release_Version (R13.4).
 * @param {unknown} v
 * @returns {boolean}
 */
export function isValidReleaseVersion(v) {
  return typeof v === 'string' && SEMVER.test(v)
}

/**
 * True when a valid Release_Version has a prerelease suffix.
 * @param {string} v
 * @returns {boolean}
 */
export function isPrereleaseVersion(v) {
  const m = SEMVER.exec(v)
  return m !== null && m[4] !== undefined
}

/**
 * The Release_Tag for a Release_Version.
 * @param {string} version
 * @returns {string}
 */
export function releaseTag(version) {
  return `v${version}`
}

/**
 * @typedef {object} ReleaseState
 * @property {string} version         Release_Version read from package.json.
 * @property {boolean} [isPrerelease] Whether the version has a prerelease suffix; derived from `version` when omitted.
 * @property {boolean} prereleaseInput The `prerelease` workflow input.
 * @property {boolean} dryRun         The `dry_run` workflow input.
 * @property {boolean} publishNpm     The `publish_npm` workflow input.
 * @property {boolean} releaseExists  A published GitHub_Release for the Release_Tag exists.
 * @property {boolean} npmPublished   The npm registry already has this version.
 * @property {boolean} draftExists    A draft GitHub_Release for the Release_Tag exists from an earlier run of the same commit.
 */

/**
 * @typedef {{ action: 'proceed' } | { action: 'resume' } | { action: 'fail', reason: string }} PreflightResult
 */

/**
 * Decides whether a release run may build (R13.4–13.7, R16.8).
 * `resume` means: skip the npm publish and publish the existing draft.
 * @param {ReleaseState} state
 * @returns {PreflightResult}
 */
export function releasePreflight(state) {
  const { version, prereleaseInput, dryRun, publishNpm, releaseExists, npmPublished, draftExists } = state
  if (!isValidReleaseVersion(version)) {
    return { action: 'fail', reason: `Release version "${String(version)}" is not a valid semantic version (MAJOR.MINOR.PATCH with an optional prerelease suffix).` }
  }
  const tag = releaseTag(version)
  const hasSuffix = state.isPrerelease ?? isPrereleaseVersion(version)
  if (hasSuffix && !prereleaseInput) {
    return { action: 'fail', reason: `Release version "${version}" is a prerelease version; prerelease versions need the "prerelease" input set to true.` }
  }
  if (dryRun) return { action: 'proceed' }
  if (releaseExists) {
    return { action: 'fail', reason: `A published GitHub release for tag "${tag}" already exists.` }
  }
  if (publishNpm && npmPublished) {
    if (draftExists) return { action: 'resume' }
    return { action: 'fail', reason: `${NPM_PACKAGE_NAME}@${version} is already published on npm and no draft GitHub release for "${tag}" exists to resume.` }
  }
  return { action: 'proceed' }
}

/**
 * Parses one `sha256sum`-style line: 64 hex digits, a space, a mode char
 * (space for text, `*` for binary), then the file name verbatim.
 * @param {string} line
 * @returns {{ hash: string, name: string } | null}
 */
function parseSumLine(line) {
  if (line.length < 67) return null
  const hash = line.slice(0, 64)
  if (!/^[0-9a-fA-F]{64}$/.test(hash)) return null
  if (line[64] !== ' ' || (line[65] !== ' ' && line[65] !== '*')) return null
  return { hash: hash.toLowerCase(), name: line.slice(66) }
}

/** @param {string} text */
function splitLines(text) {
  return text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
}

/**
 * Finds the SHA-256 for `filename` in a Node.js SHASUMS256.txt (R14.5, R14.6).
 * @param {string} shasums
 * @param {string} filename
 * @returns {string | null} Lowercase hex hash, or null when the file is not listed.
 */
export function nodeHashFor(shasums, filename) {
  for (const line of splitLines(shasums)) {
    const entry = parseSumLine(line)
    if (entry !== null && entry.name === filename) return entry.hash
  }
  return null
}

/**
 * The npm dist-tag for a release (R16.4, R16.5).
 * @param {boolean} isPrerelease The `prerelease` workflow input.
 * @returns {'next' | 'latest'}
 */
export function distTag(isPrerelease) {
  return isPrerelease ? 'next' : 'latest'
}

/** @param {string} name */
function isValidAssetName(name) {
  return name.length > 0 && !/[\r\n]/.test(name)
}

/**
 * Renders SHA256SUMS.txt (R16.10): one `<hash>  <name>` line per entry, in map order.
 * @param {Map<string, string>} map File name → lowercase SHA-256 hex.
 * @returns {string}
 */
export function renderChecksums(map) {
  let out = ''
  for (const [name, hash] of map) {
    if (!isValidAssetName(name)) throw new Error(`Invalid checksum file name: ${JSON.stringify(name)}`)
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`Invalid SHA-256 for ${name}: ${JSON.stringify(hash)}`)
    out += `${hash}  ${name}\n`
  }
  return out
}

/**
 * Parses SHA256SUMS.txt back into a map. Blank lines are ignored; malformed
 * lines and duplicate names throw.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseChecksums(text) {
  /** @type {Map<string, string>} */
  const map = new Map()
  const lines = splitLines(text)
  lines.forEach((line, i) => {
    if (line === '') return
    const entry = parseSumLine(line)
    if (entry === null) throw new Error(`Malformed checksum line ${i + 1}: ${JSON.stringify(line)}`)
    if (map.has(entry.name)) throw new Error(`Duplicate checksum entry for ${entry.name}`)
    map.set(entry.name, entry.hash)
  })
  return map
}

/**
 * Parses `git log --format=%H%x09%s` output into commits.
 * @param {string} text
 * @returns {{ sha: string, subject: string }[]}
 */
export function parseGitLog(text) {
  return splitLines(text)
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const tab = l.indexOf('\t')
      return tab === -1 ? { sha: l.trim(), subject: '' } : { sha: l.slice(0, tab), subject: l.slice(tab + 1) }
    })
}

/**
 * The npm page for a published version.
 * @param {string} version
 * @returns {string}
 */
export function npmPackageUrl(version) {
  return `https://www.npmjs.com/package/${NPM_PACKAGE_NAME}/v/${version}`
}

/**
 * The npm install command shown in the release notes. Prerelease versions
 * are published under `next`, so the command pins the exact version.
 * @param {string} version
 * @param {boolean} isPrerelease
 * @returns {string}
 */
export function npmInstallCommand(version, isPrerelease) {
  return isPrerelease ? `npm install -g ${NPM_PACKAGE_NAME}@${version}` : `npm install -g ${NPM_PACKAGE_NAME}`
}

const UNSIGNED_NOTE =
  'The Windows installer is unsigned. Windows SmartScreen may show a warning when you run it; choose "More info" and then "Run anyway" to continue.'

/**
 * @typedef {object} ReleaseNotesInput
 * @property {string} version
 * @property {string} repo                 `owner/name` on GitHub.
 * @property {string} installerName        Installer file name attached to the release.
 * @property {boolean} signed              Whether the Installer is signed.
 * @property {boolean} [isPrerelease]      Defaults to whether `version` has a prerelease suffix.
 * @property {string | null} [previousTag] Tag of the previous published release, or null for the first release.
 * @property {{ sha: string, subject: string }[]} commits Commits since `previousTag`, newest first.
 */

/**
 * Renders the GitHub_Release notes (R15.4, R16.9).
 * @param {ReleaseNotesInput} input
 * @returns {string}
 */
export function renderReleaseNotes(input) {
  const { version, repo, installerName, signed, commits } = input
  const prerelease = input.isPrerelease ?? isPrereleaseVersion(version)
  const previousTag = input.previousTag ?? null
  const installerUrl = `https://github.com/${repo}/releases/download/${releaseTag(version)}/${encodeURIComponent(installerName)}`
  const lines = [
    `# OpenDeployer ${version}`,
    '',
    '## Install',
    '',
    '### npm',
    '',
    '```sh',
    npmInstallCommand(version, prerelease),
    '```',
    '',
    'Then run `opendeploy start`.',
    '',
    '### Windows desktop app',
    '',
    `Download [${installerName}](${installerUrl}) and run it.`,
  ]
  if (!signed) lines.push('', `> **Note:** ${UNSIGNED_NOTE}`)
  lines.push(
    '',
    '## Prerequisites',
    '',
    '- [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli) (`sf`), required.',
    '- [Git](https://git-scm.com/downloads), optional, for version control features.',
    '',
    previousTag === null ? '## Changes' : `## Changes since ${previousTag}`,
    '',
  )
  if (commits.length === 0) lines.push('- No changes.')
  for (const c of commits) lines.push(`- ${c.subject} (${c.sha.slice(0, 7)})`)
  return lines.join('\n') + '\n'
}

/**
 * @typedef {object} SummaryInput
 * @property {string} version
 * @property {string | null} releaseUrl GitHub_Release link, or null when no release was published (e.g. dry run).
 * @property {string | null} npmUrl     npm package link, or null when npm was not published.
 * @property {boolean} signed
 * @property {boolean} [dryRun]
 */

/**
 * Renders the workflow run summary (R15.3, R16.11).
 * @param {SummaryInput} input
 * @returns {string}
 */
export function renderSummary(input) {
  const { version, releaseUrl, npmUrl, signed } = input
  const lines = [
    `## OpenDeployer ${version}${input.dryRun ? ' (dry run)' : ''}`,
    '',
    `- Version: ${version}`,
    `- GitHub release: ${releaseUrl ? `[${releaseTag(version)}](${releaseUrl})` : 'not published'}`,
    `- npm package: ${npmUrl ? `[${NPM_PACKAGE_NAME}@${version}](${npmUrl})` : 'not published'}`,
    `- Installer signed: ${signed ? 'yes' : 'no'}`,
  ]
  if (!signed) {
    lines.push('', '> [!WARNING]', '> The Installer is unsigned. Windows SmartScreen may warn users when they run it.')
  }
  return lines.join('\n') + '\n'
}
