import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { getSfLocation, locateSf, resetSfLocationForTests, type LocateOptions } from './cli-locate'

const NODE = '/usr/bin/node-test'

function options(files: string[], overrides: Partial<LocateOptions> = {}): LocateOptions {
  const set = new Set(files.map((f) => path.resolve(f)))
  return {
    sfPath: null,
    pathEnv: '',
    platform: 'win32',
    nodePath: NODE,
    isFile: (file) => set.has(path.resolve(file)),
    ...overrides,
  }
}

describe('locateSf', () => {
  const npmDir = path.resolve('/fake/npm')
  const installerBin = path.resolve('/fake/sf/bin')

  it('resolves an npm .cmd shim to @salesforce/cli/bin/run.js', () => {
    const runJs = path.join(npmDir, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js')
    const location = locateSf(options([path.join(npmDir, 'sf.cmd'), runJs], { pathEnv: `C:\\nowhere;${npmDir}` }))
    expect(location).toEqual({ executable: NODE, prefixArgs: [runJs] })
  })

  it('resolves an installer shim to ../client/bin/run.js', () => {
    const runJs = path.resolve(installerBin, '..', 'client', 'bin', 'run.js')
    const location = locateSf(options([path.join(installerBin, 'sf.cmd'), runJs], { pathEnv: installerBin }))
    expect(location).toEqual({ executable: NODE, prefixArgs: [runJs] })
  })

  it('resolves a .ps1 shim', () => {
    const runJs = path.join(npmDir, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js')
    const location = locateSf(options([path.join(npmDir, 'sf.ps1'), runJs], { pathEnv: npmDir }))
    expect(location).toEqual({ executable: NODE, prefixArgs: [runJs] })
  })

  it('skips a Windows shim without an entry point and returns null when nothing else matches', () => {
    expect(locateSf(options([path.join(npmDir, 'sf.cmd')], { pathEnv: npmDir }))).toBeNull()
  })

  it('returns null when PATH has no sf', () => {
    expect(locateSf(options([], { pathEnv: `${npmDir};${installerBin}` }))).toBeNull()
    expect(locateSf(options([], { pathEnv: undefined }))).toBeNull()
  })

  it('spawns sf directly on Unix', () => {
    const sf = path.resolve('/usr/local/bin/sf')
    const location = locateSf(options([sf], { platform: 'linux', pathEnv: '/opt/none:/usr/local/bin' }))
    expect(location).toEqual({ executable: sf, prefixArgs: [] })
  })

  it('uses OPENDEPLOY_SF_PATH ahead of PATH, running .js files with node', () => {
    const override = path.resolve('/custom/run.mjs')
    const runJs = path.join(npmDir, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js')
    const location = locateSf(
      options([override, path.join(npmDir, 'sf.cmd'), runJs], { sfPath: override, pathEnv: npmDir }),
    )
    expect(location).toEqual({ executable: NODE, prefixArgs: [override] })
  })

  it('returns null when OPENDEPLOY_SF_PATH points at a missing file', () => {
    const runJs = path.join(npmDir, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js')
    expect(
      locateSf(options([path.join(npmDir, 'sf.cmd'), runJs], { sfPath: '/missing/sf.cmd', pathEnv: npmDir })),
    ).toBeNull()
  })
})

describe('getSfLocation', () => {
  const saved = process.env.OPENDEPLOY_SF_PATH

  afterEach(() => {
    if (saved === undefined) delete process.env.OPENDEPLOY_SF_PATH
    else process.env.OPENDEPLOY_SF_PATH = saved
    resetConfigForTests()
    resetSfLocationForTests()
  })

  it('caches the location until reset', () => {
    const fake = path.resolve(__dirname, '../../test/fixtures/fake-sf.mjs')
    process.env.OPENDEPLOY_SF_PATH = fake
    resetConfigForTests()
    resetSfLocationForTests()
    expect(getSfLocation()).toEqual({ executable: process.execPath, prefixArgs: [fake] })

    process.env.OPENDEPLOY_SF_PATH = path.resolve('/missing/sf.cmd')
    resetConfigForTests()
    expect(getSfLocation()?.prefixArgs).toEqual([fake])

    resetSfLocationForTests()
    expect(getSfLocation()).toBeNull()
  })
})
