// Assembles the Server_Bundle in `dist/server/` after `next build` and
// `pnpm build:cli` (design, component 1).
//
// Contents:
// - `.next/standalone/*` (server.js, .next/, ...), filtered by includeInServerBundle
// - `.next/static`  -> `dist/server/.next/static`
// - `public/`       -> `dist/server/public`
// - the CLI_Bundle  -> `dist/server/dist/cli` and `dist/server/bin`
// - `desktop-entry.cjs` + `parent-watch.cjs`, the Desktop_Shell's entry that
//   exits the server when the desktop app is gone (R8.5); server.js is unchanged
// - `node_modules/` rebuilt as a plain hoisted tree with no symlinks
// - a generated `package.json` that declares every package in that tree
//
// pnpm's standalone `node_modules` is a `.pnpm` store linked together with
// symlinks (junctions with absolute targets on Windows). A plain dereferencing
// copy breaks resolution, because a package copied out of `.pnpm/<id>/node_modules`
// no longer sits next to its dependencies. So the store is re-laid out the way
// npm would: one version of each package at the top, and a nested copy under
// `<pkg>/node_modules/` only where a package needs a different version.
//
// Run with `node scripts/build-server.mjs`. Tests call `buildServer` with a
// temporary root.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import { includeInServerBundle } from './lib/bundle-filter.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Standalone entries that are replaced by fresh copies or rebuilt. */
const REPLACED_TOP_LEVEL = new Set(['node_modules', 'public', 'dist', 'bin'])

/**
 * Copies `src` into `dest`, following symlinks, keeping only files whose
 * bundle-relative path passes includeInServerBundle. Directories are created
 * lazily, so fully excluded folders leave nothing behind.
 *
 * @param {string} src absolute source path (file or directory)
 * @param {string} dest absolute destination path
 * @param {string} rel path of `dest` relative to the bundle root, `/` separated
 * @param {(rel: string) => boolean} [skip] extra exclusion for bundle-relative paths
 * @returns {number} files copied
 */
function copyFiltered(src, dest, rel, skip = () => false) {
  if (rel !== '' && (!includeInServerBundle(rel) || skip(rel))) return 0
  // statSync follows symlinks and junctions, so links are copied as their targets.
  const stat = statSync(src)
  if (stat.isFile()) {
    mkdirSync(path.dirname(dest), { recursive: true })
    copyFileSync(src, dest)
    return 1
  }
  if (!stat.isDirectory()) return 0
  let count = 0
  for (const name of readdirSync(src)) {
    count += copyFiltered(path.join(src, name), path.join(dest, name), rel === '' ? name : `${rel}/${name}`, skip)
  }
  return count
}

/** Lists package names in a node_modules folder, expanding `@scope/` folders. */
function listPackageNames(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return []
  const names = []
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith('.')) continue
    if (entry.startsWith('@')) {
      const scopeDir = path.join(nodeModulesDir, entry)
      if (!statSync(scopeDir).isDirectory()) continue
      for (const sub of readdirSync(scopeDir)) names.push(`${entry}/${sub}`)
    } else {
      names.push(entry)
    }
  }
  return names
}

function readPackageJson(dir) {
  const file = path.join(dir, 'package.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function isLink(p) {
  // realpath differs from the path itself for symlinks and junctions.
  return path.resolve(realpathSync(p)) !== path.resolve(realpathSync(path.dirname(p)), path.basename(p))
}

/**
 * Reads the pnpm store under `<standalone>/node_modules/.pnpm`.
 *
 * @returns {Map<string, { name: string, version: string, dir: string, deps: Map<string, string> }>}
 *   package instances keyed by the real path of their folder; `deps` maps a
 *   dependency name to the real path of the instance it links to
 */
function readPnpmStore(pnpmDir) {
  const instances = new Map()
  if (!existsSync(pnpmDir)) return instances
  for (const entry of readdirSync(pnpmDir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const nm = path.join(pnpmDir, entry, 'node_modules')
    if (!existsSync(nm)) continue
    const names = listPackageNames(nm)
    const own = names.filter((n) => !isLink(path.join(nm, n)))
    for (const name of own) {
      const dir = realpathSync(path.join(nm, name))
      const deps = new Map()
      for (const other of names) {
        if (other === name) continue
        const linkPath = path.join(nm, other)
        if (existsSync(linkPath)) deps.set(other, realpathSync(linkPath))
      }
      const pkg = readPackageJson(dir)
      instances.set(dir, { name, version: pkg?.version ?? '0.0.0', dir, deps })
    }
  }
  return instances
}

/**
 * Plans a hoisted node_modules tree for the standalone output.
 *
 * @param {string} standaloneNodeModules `<standalone>/node_modules`
 * @returns {{ top: Map<string, string>, nested: Array<{ at: string[], name: string, dir: string }> }}
 *   `top` maps a package name to the folder to copy into `node_modules/<name>`;
 *   `nested` lists copies under `node_modules/<at...>/node_modules/<name>`
 */
export function planNodeModules(standaloneNodeModules) {
  const instances = readPnpmStore(path.join(standaloneNodeModules, '.pnpm'))
  /** name -> source dir for the top level */
  const top = new Map()

  const take = (name, dir) => {
    if (!top.has(name) || !instances.has(top.get(name))) top.set(name, dir)
  }

  // 1. Packages the standalone root links directly (next, react, ...) win.
  // 2. Then pnpm's hidden hoist in `.pnpm/node_modules`.
  // 3. Then any other store package not placed yet.
  for (const base of [standaloneNodeModules, path.join(standaloneNodeModules, '.pnpm', 'node_modules')]) {
    for (const name of listPackageNames(base)) {
      const p = path.join(base, name)
      if (!existsSync(p)) continue
      const real = realpathSync(p)
      if (instances.has(real)) take(name, real)
    }
  }
  for (const inst of instances.values()) take(inst.name, inst.dir)

  // Real folders at the standalone root that are not in the store (traced
  // files Next copied directly) are kept as they are.
  for (const name of listPackageNames(standaloneNodeModules)) {
    const p = path.join(standaloneNodeModules, name)
    if (!top.has(name) && existsSync(p) && !isLink(p)) top.set(name, realpathSync(p))
  }

  // Nest a dependency wherever Node's lookup would find the wrong version.
  const nested = []
  const visit = (inst, at, scopes, depth) => {
    if (depth > 32) throw new Error(`Dependency nesting too deep at ${at.join(' > ')}`)
    const own = new Map()
    for (const [depName, depDir] of inst.deps) {
      if (!instances.has(depDir)) continue
      const resolved = [own, ...scopes].find((s) => s.has(depName))?.get(depName)
      if (resolved === depDir) continue
      own.set(depName, depDir)
      nested.push({ at, name: depName, dir: depDir })
    }
    for (const [depName, depDir] of own) {
      visit(instances.get(depDir), [...at, depName], [own, ...scopes], depth + 1)
    }
  }
  for (const [name, dir] of top) {
    const inst = instances.get(dir)
    if (inst) visit(inst, [name], [top], 0)
  }
  return { top, nested }
}

/** Desktop entry of the Server_Bundle: installs the parent watch, then runs server.js. */
export const DESKTOP_ENTRY = 'desktop-entry.cjs'
/** `lib/desktop/parent-watch.ts` compiled to CommonJS, next to server.js. */
export const PARENT_WATCH_MODULE = 'parent-watch.cjs'

const DESKTOP_ENTRY_SOURCE = `'use strict'
// Entry the Desktop_Shell starts instead of server.js (design section 6, R8.5).
// It exits the server within 5 s of losing the desktop app, then runs the
// standalone server unchanged. It sits next to server.js and bin/, so the
// Server_Bundle is detected from process.argv[1] as it is for server.js.
require('./${PARENT_WATCH_MODULE}').startParentWatch()
require('./server.js')
`

/**
 * Writes the desktop entry and the compiled parent watch into `outDir`.
 * `pnpm start` and the npm \`opendeploy start\` run server.js and never load them.
 *
 * @param {string} outDir bundle root (the folder holding server.js)
 * @param {{ sourceRoot?: string }} [options] repository holding lib/desktop/parent-watch.ts
 */
export function writeDesktopEntry(outDir, { sourceRoot = repoRoot } = {}) {
  mkdirSync(outDir, { recursive: true })
  esbuild.buildSync({
    absWorkingDir: sourceRoot,
    entryPoints: [path.join(sourceRoot, 'lib', 'desktop', 'parent-watch.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: path.join(outDir, PARENT_WATCH_MODULE),
    logLevel: 'warning',
  })
  writeFileSync(path.join(outDir, DESKTOP_ENTRY), DESKTOP_ENTRY_SOURCE)
  return 2
}

/**
 * Builds `dist/server/`.
 *
 * @param {{ root?: string, outDir?: string, log?: (msg: string) => void }} [options]
 * @returns {{ outDir: string, files: number, dependencies: Record<string, string> }}
 */
export function buildServer({ root = repoRoot, outDir = path.join(root, 'dist', 'server'), log = console.log } = {}) {
  const standalone = path.join(root, '.next', 'standalone')
  if (!existsSync(path.join(standalone, 'server.js'))) {
    throw new Error('No standalone build found at .next/standalone/server.js. Run `next build` first.')
  }
  const cliBundle = path.join(root, 'dist', 'cli')
  if (!existsSync(path.join(cliBundle, 'opendeploy.mjs'))) {
    throw new Error('No CLI_Bundle found at dist/cli/opendeploy.mjs. Run `pnpm build:cli` first.')
  }

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  let files = 0
  // Standalone output, minus what is copied fresh below. Its `.next/static`
  // is skipped too, in case `pnpm start` copied an older one in.
  files += copyFiltered(standalone, outDir, '', (rel) => {
    const first = rel.split('/')[0]
    return (REPLACED_TOP_LEVEL.has(first) && rel === first) || rel === '.next/static'
  })
  const staticDir = path.join(root, '.next', 'static')
  if (existsSync(staticDir)) files += copyFiltered(staticDir, path.join(outDir, '.next', 'static'), '.next/static')
  const publicDir = path.join(root, 'public')
  if (existsSync(publicDir)) files += copyFiltered(publicDir, path.join(outDir, 'public'), 'public')
  // CLI_Bundle, keeping the `bin/ -> ../dist/cli/` relative import working.
  files += copyFiltered(cliBundle, path.join(outDir, 'dist', 'cli'), 'dist/cli')
  files += copyFiltered(path.join(root, 'bin'), path.join(outDir, 'bin'), 'bin')
  // Desktop entry with the parent-loss watch (R8.5), next to server.js.
  files += writeDesktopEntry(outDir)

  // node_modules, hoisted and without symlinks.
  const { top, nested } = planNodeModules(path.join(standalone, 'node_modules'))
  const dependencies = {}
  for (const [name, dir] of [...top].sort(([a], [b]) => a.localeCompare(b))) {
    files += copyFiltered(dir, path.join(outDir, 'node_modules', name), `node_modules/${name}`)
    const version = readPackageJson(dir)?.version
    if (version) dependencies[name] = version
  }
  for (const { at, name, dir } of nested) {
    const rel = ['node_modules', ...at.flatMap((p) => [p, 'node_modules']), name].join('/')
    files += copyFiltered(dir, path.join(outDir, ...rel.split('/')), rel)
  }

  // package.json declaring every package the bundle ships (R1.3).
  const rootPkg = readPackageJson(root) ?? {}
  const pkg = {
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    license: rootPkg.license,
    ...(rootPkg.type ? { type: rootPkg.type } : {}),
    engines: rootPkg.engines,
    bin: rootPkg.bin,
    scripts: { start: 'node server.js' },
    dependencies,
  }
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)

  for (const file of ['server.js', DESKTOP_ENTRY, PARENT_WATCH_MODULE]) {
    if (!existsSync(path.join(outDir, file))) throw new Error(`Server_Bundle is missing ${file} in ${outDir}`)
  }
  for (const name of Object.keys(dependencies)) {
    if (!existsSync(path.join(outDir, 'node_modules', name, 'package.json'))) {
      throw new Error(`Server_Bundle declares ${name} but node_modules/${name}/package.json is missing`)
    }
  }
  log(`Server_Bundle written to ${path.relative(root, outDir) || outDir}: ${files} files, ${Object.keys(dependencies).length} packages, ${nested.length} nested.`)
  return { outDir, files, dependencies }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  try {
    buildServer()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
