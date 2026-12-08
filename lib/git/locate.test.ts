import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { getGitLocation, locateGit, resetGitLocationForTests, type GitLocateOptions } from './locate'

function options(files: string[], overrides: Partial<GitLocateOptions> = {}): GitLocateOptions {
  const set = new Set(files.map((f) => path.resolve(f)))
  return {
    gitPath: null,
    pathEnv: '',
    platform: 'win32',
    isFile: (file) => set.has(path.resolve(file)),
    ...overrides,
  }
}

describe('locateGit', () => {
  const gitDir = path.resolve('/fake/Git/cmd')

  it('finds git.exe on a Windows PATH and spawns it directly', () => {
    const gitExe = path.join(gitDir, 'git.exe')
    const location = locateGit(options([gitExe], { pathEnv: `C:\\nowhere;"${gitDir}"` }))
    expect(location).toEqual({ executable: gitExe, prefixArgs: [] })
  })

  it('finds git on a Unix PATH', () => {
    const git = path.resolve('/usr/bin/git')
    const location = locateGit(options([git], { platform: 'linux', pathEnv: '/opt/none:/usr/bin' }))
    expect(location).toEqual({ executable: git, prefixArgs: [] })
  })

  it('returns the first match in PATH order', () => {
    const first = path.resolve('/a/git')
    const second = path.resolve('/b/git')
    const location = locateGit(options([first, second], { platform: 'linux', pathEnv: '/a:/b' }))
    expect(location?.executable).toBe(first)
  })

  it('returns null when Git is absent', () => {
    expect(locateGit(options([], { pathEnv: gitDir }))).toBeNull()
    expect(locateGit(options([], { pathEnv: undefined }))).toBeNull()
  })

  it('uses OPENDEPLOY_GIT_PATH ahead of PATH', () => {
    const override = path.resolve('/custom/git.exe')
    const location = locateGit(options([override, path.join(gitDir, 'git.exe')], { gitPath: override, pathEnv: gitDir }))
    expect(location).toEqual({ executable: override, prefixArgs: [] })
  })

  it('returns null when OPENDEPLOY_GIT_PATH points at a missing file, without falling back to PATH', () => {
    expect(
      locateGit(options([path.join(gitDir, 'git.exe')], { gitPath: '/missing/git.exe', pathEnv: gitDir })),
    ).toBeNull()
  })
})

describe('getGitLocation', () => {
  const saved = process.env.OPENDEPLOY_GIT_PATH

  afterEach(() => {
    if (saved === undefined) delete process.env.OPENDEPLOY_GIT_PATH
    else process.env.OPENDEPLOY_GIT_PATH = saved
    resetConfigForTests()
    resetGitLocationForTests()
  })

  it('caches the location until reset', () => {
    // Any existing regular file works as an override; this test file is one.
    const existing = path.resolve(__filename)
    process.env.OPENDEPLOY_GIT_PATH = existing
    resetConfigForTests()
    resetGitLocationForTests()
    expect(getGitLocation()).toEqual({ executable: existing, prefixArgs: [] })

    process.env.OPENDEPLOY_GIT_PATH = path.resolve('/missing/git.exe')
    resetConfigForTests()
    expect(getGitLocation()?.executable).toBe(existing)

    resetGitLocationForTests()
    expect(getGitLocation()).toBeNull()
  })
})
