/**
 * Where the Desktop_Shell finds the Server_Bundle, the Bundled_Node runtime,
 * and its log folder (design sections 5 and 8).
 *
 * Packaged (installed) app: electron-builder's `extraResources` puts the
 * Server_Bundle in `<resources>/server` and Bundled_Node in `<resources>/node`.
 *
 * Development (`pnpm desktop:dev`): the Server_Bundle is the repository's
 * `dist/server` (next to `dist/desktop`, where the main bundle lives), or the
 * folder named by `OPENDEPLOY_DESKTOP_SERVER_DIR`. Node is `node` from PATH, or
 * the executable named by `OPENDEPLOY_DESKTOP_NODE`. Electron's own binary is
 * never used as Node (design, Key decision 3).
 *
 * Pure: the caller passes Electron's values, so tests need no Electron.
 */
import path from 'node:path'
import { dataDirFromEnv } from '../lib/config'

export const SERVER_DIR_ENV = 'OPENDEPLOY_DESKTOP_SERVER_DIR'
export const NODE_PATH_ENV = 'OPENDEPLOY_DESKTOP_NODE'

/** Entry the Desktop_Shell starts in the Server_Bundle (installs the parent watch, then runs server.js). */
export const SERVER_ENTRY_FILE = 'desktop-entry.cjs'

export type DesktopPathInputs = {
  /** `app.isPackaged`. */
  isPackaged: boolean
  /** `process.resourcesPath` (only meaningful when packaged). */
  resourcesPath: string
  /** `app.getPath('userData')`. */
  userDataDir: string
  /** Folder holding the built main bundle (`__dirname` of `dist/desktop/main.cjs`). */
  mainDir: string
  /** `process.platform`. */
  platform: NodeJS.Platform
  env: Readonly<Record<string, string | undefined>>
}

export type DesktopPaths = {
  /** Folder of the Server_Bundle (holds server.js). */
  serverDir: string
  /** Script the Server_Process runs. */
  serverEntry: string
  /** Node executable that runs the Server_Process. */
  nodePath: string
  /** `<Data_Directory>/logs`: folder for desktop-server.log and desktop-updater.log. */
  logDir: string
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined
}

export function resolveDesktopPaths(inputs: DesktopPathInputs): DesktopPaths {
  const { isPackaged, resourcesPath, mainDir, platform, env } = inputs
  const nodeExe = platform === 'win32' ? 'node.exe' : 'node'

  const serverDir = isPackaged
    ? path.join(resourcesPath, 'server')
    : path.resolve(nonEmpty(env[SERVER_DIR_ENV]) ?? path.join(mainDir, '..', 'server'))

  const nodePath = isPackaged
    ? path.join(resourcesPath, 'node', nodeExe)
    : (nonEmpty(env[NODE_PATH_ENV]) ?? 'node')

  return {
    serverDir,
    serverEntry: path.join(serverDir, SERVER_ENTRY_FILE),
    nodePath,
    // Server_Log lives in `<Data_Directory>/logs` (glossary, R5.10), the same
    // Data_Directory the Server_Process uses (R5.9).
    logDir: path.join(dataDirFromEnv(env), 'logs'),
  }
}
