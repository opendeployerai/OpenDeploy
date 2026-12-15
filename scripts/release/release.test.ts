// Example tests for the Release_Workflow pure logic. Property tests for the
// version validator, preflight, and checksum round trip live alongside.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  distTag,
  isValidReleaseVersion,
  nodeHashFor,
  npmPackageUrl,
  parseChecksums,
  releasePreflight,
  renderChecksums,
  renderReleaseNotes,
  renderSummary,
} from './release.mjs'

const H1 = 'a'.repeat(64)
const H2 = '0123456789abcdef'.repeat(4)

const base = {
  version: '1.2.3',
  prereleaseInput: false,
  dryRun: false,
  publishNpm: true,
  releaseExists: false,
  npmPublished: false,
  draftExists: false,
}

describe('isValidReleaseVersion', () => {
  it('accepts MAJOR.MINOR.PATCH with an optional prerelease', () => {
    for (const v of ['0.0.0', '1.2.3', '10.20.30', '1.0.0-beta.1', '1.0.0-rc-1.0']) {
      expect(isValidReleaseVersion(v)).toBe(true)
    }
  })
  it('rejects malformed versions', () => {
    for (const v of ['', '1.2', '01.2.3', '1.2.3-', '1.2.3-01', 'v1.2.3', '1.2.3+build', ' 1.2.3', '1.2.3\n']) {
      expect(isValidReleaseVersion(v)).toBe(false)
    }
  })
})

describe('releasePreflight', () => {
  it('proceeds for a fresh release', () => {
    expect(releasePreflight(base)).toEqual({ action: 'proceed' })
  })
  it('fails on an invalid version, naming it', () => {
    const r = releasePreflight({ ...base, version: '1.2' })
    expect(r).toMatchObject({ action: 'fail' })
    expect(r.action === 'fail' && r.reason).toContain('"1.2"')
  })
  it('fails on a prerelease version without the prerelease input', () => {
    const r = releasePreflight({ ...base, version: '1.2.3-beta.1' })
    expect(r.action === 'fail' && r.reason).toContain('prerelease')
    expect(releasePreflight({ ...base, version: '1.2.3-beta.1', prereleaseInput: true })).toEqual({ action: 'proceed' })
  })
  it('fails when a published release exists, naming the tag', () => {
    const r = releasePreflight({ ...base, releaseExists: true })
    expect(r.action === 'fail' && r.reason).toContain('v1.2.3')
  })
  it('fails when npm already has the version and there is no draft', () => {
    expect(releasePreflight({ ...base, npmPublished: true }).action).toBe('fail')
  })
  it('resumes when npm already has the version and a draft exists', () => {
    expect(releasePreflight({ ...base, npmPublished: true, draftExists: true })).toEqual({ action: 'resume' })
  })
  it('ignores existing release and npm version on a dry run', () => {
    expect(releasePreflight({ ...base, dryRun: true, releaseExists: true, npmPublished: true })).toEqual({
      action: 'proceed',
    })
  })
  it('ignores an existing npm version when publish_npm is false', () => {
    expect(releasePreflight({ ...base, publishNpm: false, npmPublished: true })).toEqual({ action: 'proceed' })
  })
})

describe('nodeHashFor', () => {
  const sums = `${H1}  node-v24.15.0-x64.msi\r\n${H2}  win-x64/node.exe\r\n`
  it('finds the listed file hash', () => {
    expect(nodeHashFor(sums, 'win-x64/node.exe')).toBe(H2)
  })
  it('returns null for an unlisted file', () => {
    expect(nodeHashFor(sums, 'node.exe')).toBeNull()
  })
})

describe('nodeHashFor with a realistic SHASUMS256.txt', () => {
  const hx = (c: string) => c.repeat(64)
  const realistic = [
    `${hx('1')}  node-v24.15.0-aix-ppc64.tar.gz`,
    `${hx('2')}  node-v24.15.0-win-x64.zip`,
    `${hx('3')}  node-v24.15.0-x64.msi`,
    `${hx('4')}  win-arm64/node.exe`,
    `${'ABCDEF0123456789'.repeat(4)}  win-x64/node.exe`,
    `${hx('6')}  win-x64/node.lib`,
    `${hx('7')} *node-v24.15.0.tar.xz`,
    '',
  ].join('\n')

  it('finds win-x64/node.exe by its listed path, lowercased, not the arm64 entry', () => {
    expect(nodeHashFor(realistic, 'win-x64/node.exe')).toBe('abcdef0123456789'.repeat(4))
    expect(nodeHashFor(realistic, 'win-arm64/node.exe')).toBe(hx('4'))
  })
  it('reads binary-mode (*) entries', () => {
    expect(nodeHashFor(realistic, 'node-v24.15.0.tar.xz')).toBe(hx('7'))
  })
  it('handles CRLF line endings', () => {
    const crlf = realistic.replace(/\n/g, '\r\n')
    expect(nodeHashFor(crlf, 'win-x64/node.lib')).toBe(hx('6'))
    expect(nodeHashFor(crlf, 'node-v24.15.0.tar.xz')).toBe(hx('7'))
  })
  it('returns null for a missing file and does not match by suffix or basename', () => {
    expect(nodeHashFor(realistic, 'linux-x64/node')).toBeNull()
    expect(nodeHashFor(realistic, 'node.exe')).toBeNull()
    expect(nodeHashFor(realistic, 'x64/node.exe')).toBeNull()
    expect(nodeHashFor('', 'win-x64/node.exe')).toBeNull()
  })
})

describe('cli node-hash / verify-node', () => {
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'od-release-'))
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })

  const hx64 = (c: string) => c.repeat(64)
  function setup(listedHashFor: Buffer) {
    const exe = path.join(dir, 'node.exe')
    writeFileSync(exe, Buffer.from('real node binary bytes'))
    const sums = path.join(dir, 'SHASUMS256.txt')
    const hash = createHash('sha256').update(listedHashFor).digest('hex')
    writeFileSync(sums, `${hx64('1')}  win-arm64/node.exe\r\n${hash}  win-x64/node.exe\r\n`)
    return { exe, sums, hash }
  }

  it('verify-node succeeds and prints the hash when the file matches', () => {
    const { exe, sums, hash } = setup(Buffer.from('real node binary bytes'))
    const r = run('verify-node', sums, exe, 'win-x64/node.exe')
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe(hash)
  })
  it('verify-node exits 1 with a mismatch message when the hash differs (R14.6)', () => {
    const { exe, sums } = setup(Buffer.from('tampered'))
    const r = run('verify-node', sums, exe, 'win-x64/node.exe')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('SHA-256 mismatch for win-x64/node.exe')
    expect(r.stdout).toBe('')
  })
  it('node-hash exits 1 when the file is not listed', () => {
    const { exe, sums } = setup(Buffer.from('x'))
    const r = run('node-hash', sums, exe, 'linux-x64/node')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('linux-x64/node is not listed')
  })
})

describe('distTag', () => {
  it('maps prerelease to next and stable to latest', () => {
    expect(distTag(true)).toBe('next')
    expect(distTag(false)).toBe('latest')
  })
  it('is exposed by the cli as dist-tag', () => {
    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
    const tag = (arg: string) => spawnSync(process.execPath, [cli, 'dist-tag', arg], { encoding: 'utf8' }).stdout.trim()
    expect(tag('true')).toBe('next')
    expect(tag('false')).toBe('latest')
  })
})

describe('checksums', () => {
  it('renders <hash>  <name> lines and parses them back', () => {
    const map = new Map([
      ['OpenDeploy-Setup-1.2.3.exe', H1],
      ['opendeployerai-opendeploy-1.2.3.tgz', H2],
    ])
    const text = renderChecksums(map)
    expect(text).toBe(`${H1}  OpenDeploy-Setup-1.2.3.exe\n${H2}  opendeployerai-opendeploy-1.2.3.tgz\n`)
    expect(parseChecksums(text)).toEqual(map)
  })
  it('rejects malformed lines', () => {
    expect(() => parseChecksums('nothash  file\n')).toThrow()
  })
})

describe('renderReleaseNotes', () => {
  const input = {
    version: '1.2.3',
    repo: 'opendeployerai/OpenDeploy',
    installerName: 'OpenDeploy-Setup-1.2.3.exe',
    previousTag: 'v1.2.2',
    commits: [{ sha: 'abcdef1234567890', subject: 'Add start command' }],
  }
  it('lists version, install command, installer, prerequisites, and commits', () => {
    const notes = renderReleaseNotes({ ...input, signed: true })
    expect(notes).toContain('1.2.3')
    expect(notes).toContain('npm install -g @opendeployerai/opendeploy')
    expect(notes).toContain(
      'https://github.com/opendeployerai/OpenDeploy/releases/download/v1.2.3/OpenDeploy-Setup-1.2.3.exe',
    )
    expect(notes).toContain('Salesforce CLI')
    expect(notes).toContain('Git')
    expect(notes).toContain('Changes since v1.2.2')
    expect(notes).toContain('- Add start command (abcdef1)')
    expect(notes).not.toContain('SmartScreen')
  })
  it('adds the unsigned SmartScreen note when unsigned', () => {
    expect(renderReleaseNotes({ ...input, signed: false })).toMatch(/unsigned[\s\S]*SmartScreen/)
  })
  it('lists every commit in order and marks Git as optional, Salesforce CLI as required', () => {
    const notes = renderReleaseNotes({
      ...input,
      signed: true,
      commits: [
        { sha: '1111111aaaaaaa', subject: 'Newest change' },
        { sha: '2222222bbbbbbb', subject: 'Older change' },
      ],
    })
    expect(notes.indexOf('- Newest change (1111111)')).toBeGreaterThan(-1)
    expect(notes.indexOf('- Newest change (1111111)')).toBeLessThan(notes.indexOf('- Older change (2222222)'))
    expect(notes).toMatch(/Salesforce CLI.*required/)
    expect(notes).toMatch(/Git.*optional/)
  })
  it('pins the exact version in the npm command for a prerelease', () => {
    const notes = renderReleaseNotes({
      ...input,
      version: '1.3.0-beta.1',
      installerName: 'OpenDeploy-Setup-1.3.0-beta.1.exe',
      signed: true,
    })
    expect(notes).toContain('# OpenDeployer 1.3.0-beta.1')
    expect(notes).toContain('npm install -g @opendeployerai/opendeploy@1.3.0-beta.1')
    expect(notes).toContain('/releases/download/v1.3.0-beta.1/OpenDeploy-Setup-1.3.0-beta.1.exe')
  })
  it('handles a first release with no previous tag and no commits', () => {
    const notes = renderReleaseNotes({ ...input, previousTag: null, commits: [], signed: true })
    expect(notes).toContain('## Changes\n')
    expect(notes).not.toContain('Changes since')
    expect(notes).toContain('- No changes.')
  })
})

describe('renderSummary', () => {
  it('includes version, links, and signed status', () => {
    const s = renderSummary({
      version: '1.2.3',
      releaseUrl: 'https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.2.3',
      npmUrl: 'https://www.npmjs.com/package/@opendeployerai/opendeploy/v/1.2.3',
      signed: true,
    })
    expect(s).toContain('1.2.3')
    expect(s).toContain('https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.2.3')
    expect(s).toContain('https://www.npmjs.com/package/@opendeployerai/opendeploy/v/1.2.3')
    expect(s).toContain('Installer signed: yes')
    expect(s).not.toContain('WARNING')
  })
  it('warns when the installer is unsigned', () => {
    const s = renderSummary({ version: '1.2.3', releaseUrl: null, npmUrl: null, signed: false })
    expect(s).toContain('Installer signed: no')
    expect(s).toContain('unsigned')
  })
  it('links the release tag and npm package by name, and the warning with links present', () => {
    const s = renderSummary({
      version: '1.2.3',
      releaseUrl: 'https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.2.3',
      npmUrl: npmPackageUrl('1.2.3'),
      signed: false,
    })
    expect(s).toContain('- Version: 1.2.3')
    expect(s).toContain('[v1.2.3](https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.2.3)')
    expect(s).toContain('[@opendeployerai/opendeploy@1.2.3](https://www.npmjs.com/package/@opendeployerai/opendeploy/v/1.2.3)')
    expect(s).toContain('> [!WARNING]')
    expect(s).toMatch(/unsigned[\s\S]*SmartScreen/)
  })
  it('marks a dry run and unpublished targets', () => {
    const s = renderSummary({ version: '1.2.3', releaseUrl: null, npmUrl: null, signed: true, dryRun: true })
    expect(s).toContain('(dry run)')
    expect(s).toContain('- GitHub release: not published')
    expect(s).toContain('- npm package: not published')
    expect(s).not.toContain('WARNING')
  })
})
