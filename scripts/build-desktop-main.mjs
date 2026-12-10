// Bundles the Desktop_Shell's Electron main process (`desktop/main.ts`) and the
// App_Window preload (`desktop/preload.ts`) into CommonJS files in
// `dist/desktop/` (design section 5):
//
//   dist/desktop/main.cjs     Electron main entry
//   dist/desktop/preload.cjs  sandboxed preload
//
// `electron` is provided by the Electron runtime and stays external. Everything
// else (electron-updater, lib/desktop/* helpers) is bundled in, so the packaged
// app needs no node_modules for the shell itself.
//
// Run with `pnpm build:desktop-main`. Tests import `desktopMainBuildOptions`.
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Unpackaged, `app.getVersion()` is Electron's version; `desktop/version.ts`
// reads this instead (see there).
const packageVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version

/** @type {import('esbuild').BuildOptions} */
export const desktopMainBuildOptions = {
  absWorkingDir: root,
  entryPoints: { main: 'desktop/main.ts', preload: 'desktop/preload.ts' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outdir: 'dist/desktop',
  outExtension: { '.js': '.cjs' },
  external: ['electron'],
  define: { __OPENDEPLOY_VERSION__: JSON.stringify(packageVersion) },
  // esbuild reads `paths` from this file, so `@/lib/...` imports resolve.
  tsconfig: 'tsconfig.json',
  sourcemap: 'linked',
  logLevel: 'info',
}

export async function buildDesktopMain(overrides = {}) {
  return build({ ...desktopMainBuildOptions, ...overrides })
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (invokedDirectly) {
  try {
    await buildDesktopMain()
  } catch {
    // esbuild has already printed the errors.
    process.exitCode = 1
  }
}
