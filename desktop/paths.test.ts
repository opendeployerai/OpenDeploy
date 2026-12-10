import { homedir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { NODE_PATH_ENV, resolveDesktopPaths, SERVER_DIR_ENV, type DesktopPathInputs } from './paths'

const resources = path.resolve('/apps/OpenDeploy/resources')
const userData = path.resolve('/users/me/AppData/Roaming/OpenDeploy')
const mainDir = path.resolve('/repo/dist/desktop')
const defaultLogDir = path.join(homedir(), '.opendeploy', 'logs')

function inputs(overrides: Partial<DesktopPathInputs> = {}): DesktopPathInputs {
  return { isPackaged: false, resourcesPath: resources, userDataDir: userData, mainDir, platform: 'win32', env: {}, ...overrides }
}

describe('resolveDesktopPaths', () => {
  it('uses the resources folder when packaged, ignoring dev overrides', () => {
    const paths = resolveDesktopPaths(
      inputs({ isPackaged: true, env: { [SERVER_DIR_ENV]: '/elsewhere', [NODE_PATH_ENV]: '/other/node' } }),
    )
    expect(paths).toEqual({
      serverDir: path.join(resources, 'server'),
      serverEntry: path.join(resources, 'server', 'desktop-entry.cjs'),
      nodePath: path.join(resources, 'node', 'node.exe'),
      logDir: defaultLogDir,
    })
  })

  it('names the Bundled_Node without .exe off Windows', () => {
    expect(resolveDesktopPaths(inputs({ isPackaged: true, platform: 'linux' })).nodePath).toBe(
      path.join(resources, 'node', 'node'),
    )
  })

  it('defaults to the repository dist/server and node from PATH in development', () => {
    const paths = resolveDesktopPaths(inputs())
    expect(paths.serverDir).toBe(path.resolve('/repo/dist/server'))
    expect(paths.serverEntry).toBe(path.join(path.resolve('/repo/dist/server'), 'desktop-entry.cjs'))
    expect(paths.nodePath).toBe('node')
    expect(paths.logDir).toBe(defaultLogDir)
  })

  it('puts the Server_Log folder in the Data_Directory named by OPENDEPLOY_DATA_DIR', () => {
    const dataDir = path.resolve('/data/opendeploy')
    expect(resolveDesktopPaths(inputs({ env: { OPENDEPLOY_DATA_DIR: dataDir } })).logDir).toBe(path.join(dataDir, 'logs'))
  })

  it('honours the development overrides, ignoring blank values', () => {
    const custom = resolveDesktopPaths(inputs({ env: { [SERVER_DIR_ENV]: '/srv/bundle', [NODE_PATH_ENV]: '/opt/node' } }))
    expect(custom.serverDir).toBe(path.resolve('/srv/bundle'))
    expect(custom.nodePath).toBe('/opt/node')

    const blank = resolveDesktopPaths(inputs({ env: { [SERVER_DIR_ENV]: '  ', [NODE_PATH_ENV]: '' } }))
    expect(blank.serverDir).toBe(path.resolve('/repo/dist/server'))
    expect(blank.nodePath).toBe('node')
  })
})
