// Stages the Desktop_App's Electron app folder in `dist/desktop-app/` for
// electron-builder (`directories.app` in `electron-builder.yml`; design section 8).
//
//   dist/desktop-app/
//     package.json   generated: name, productName, version from the root, main,
//                    author, license, description, and no dependencies
//     main.cjs       Desktop_Shell main bundle (from dist/desktop/)
//     preload.cjs    App_Window preload (from dist/desktop/)
//
// The root package.json lists the web app's dependencies. Pointing
// electron-builder at it would make it package the repository's node_modules
// into app.asar. The main bundle already contains everything except
// `electron`, and the Server_Bundle (with its own node_modules) ships next to
// app.asar as an extraResource, so the staged app needs no dependencies.
//
// The `version` here is what `app.getVersion()` returns in the packaged app
// (About dialog) and what electron-builder writes into the installer file
// name and the executable's file properties (R14.10).
//
// Also checks that the extraResources electron-builder copies exist: the
// Server_Bundle in `dist/server/` and Bundled_Node in `build/node/node.exe`.
//
// Run with `node scripts/stage-desktop-app.mjs` after `pnpm build`,
// `pnpm build:desktop-main`, and `node scripts/fetch-node.mjs`.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Publisher shown in Windows "Installed apps" and the executable's CompanyName (R11.6). */
export const DESKTOP_PUBLISHER = 'opendeployer.dev'
/** Files copied from `dist/desktop/` into the staged app. */
export const DESKTOP_APP_FILES = ['main.cjs', 'preload.cjs']
/** Files that must exist before electron-builder runs, relative to the root. */
export const REQUIRED_RESOURCES = [
  'dist/server/server.js',
  'dist/server/desktop-entry.cjs',
  'dist/server/bin/opendeploy.mjs',
  'dist/server/node_modules/next/package.json',
  'build/node/node.exe',
]

/** @param {Record<string, unknown>} rootPkg the repository's package.json */
export function desktopAppPackageJson(rootPkg) {
  if (typeof rootPkg.version !== 'string' || rootPkg.version === '') throw new Error('The root package.json has no version.')
  return {
    name: 'opendeploy',
    productName: 'OpenDeploy',
    version: rootPkg.version,
    description: 'OpenDeployer',
    author: { name: DESKTOP_PUBLISHER },
    license: rootPkg.license,
    main: 'main.cjs',
  }
}

/**
 * @param {{ root?: string, desktopDir?: string, outDir?: string, log?: (msg: string) => void }} [options]
 */
export function stageDesktopApp({
  root = repoRoot,
  desktopDir = path.join(root, 'dist', 'desktop'),
  outDir = path.join(root, 'dist', 'desktop-app'),
  log = console.log,
} = {}) {
  const missing = [
    ...DESKTOP_APP_FILES.map((f) => path.join(desktopDir, f)),
    ...REQUIRED_RESOURCES.map((f) => path.join(root, f)),
  ].filter((f) => !existsSync(f))
  if (missing.length > 0) {
    throw new Error(
      `Missing build outputs: ${missing.map((f) => path.relative(root, f)).join(', ')}. ` +
        'Run `pnpm build`, `pnpm build:desktop-main`, and `node scripts/fetch-node.mjs` first.',
    )
  }
  const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const packageJson = desktopAppPackageJson(rootPkg)

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  for (const file of DESKTOP_APP_FILES) copyFileSync(path.join(desktopDir, file), path.join(outDir, file))
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`)
  log(`Desktop app staged in ${path.relative(root, outDir) || outDir}: OpenDeployer ${packageJson.version}.`)
  return { outDir, packageJson }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  try {
    stageDesktopApp()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
