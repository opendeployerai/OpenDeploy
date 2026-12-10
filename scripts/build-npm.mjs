// Assembles the Npm_Package in `dist/pkg/` from the Server_Bundle in
// `dist/server/` (design, component 2 and Key decision 4).
//
// Layout of `dist/pkg/`:
//
//   package.json          generated: @opendeployerai/opendeploy, version from the root
//   README.md, LICENSE
//   bin/opendeploy.mjs    the `opendeploy` command; runs ../server/dist/cli
//   server/               the Server_Bundle without its node_modules
//     server.js           started by `opendeploy start` as ../server/server.js
//     bin/, dist/cli/     the CLI_Bundle the Web_App names in MCP configuration
//     .next/, public/
//   node_modules/         the Server_Bundle's runtime packages, bundled
//
// npm never packs a `node_modules` folder unless it is the package root's
// `node_modules` and the packages in it are listed in `bundleDependencies`.
// So the bundle's flattened tree moves up to `dist/pkg/node_modules`, every
// package in it is listed in `dependencies` (exact versions) and in
// `bundleDependencies`, and `server/server.js` finds them through Node's normal
// upward lookup. npm installs bundled packages from the tarball as they are:
// no registry fetch for them, no lockfile drift, and the tree is the one that
// was tested.
//
// `sharp` and its `@img/*` binaries are left out when the build has
// `images.unoptimized` set. Next.js only loads sharp lazily, inside a
// try/catch, for the image optimizer, which never runs in that mode. Shipping
// it would pin the tarball to the build machine's platform binaries.
//
// Run with `node scripts/build-npm.mjs` after `scripts/build-server.mjs`.
// Tests call `buildNpm` with a temporary root.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const PACKAGE_NAME = '@opendeployerai/opendeploy'
const DEFAULT_REPOSITORY = { type: 'git', url: 'git+https://github.com/opendeployerai/OpenDeploy.git' }

/** The `opendeploy` command of the Npm_Package. */
const LAUNCHER = `#!/usr/bin/env node
// Npm_Package launcher. The CLI_Bundle ships inside the Server_Bundle at
// ../server/, next to server.js, so one copy serves the \`opendeploy\` command
// and the MCP configuration the Web_App prints.
import { main } from '../server/dist/cli/opendeploy.mjs'
process.exitCode = await main(process.argv.slice(2))
`

function readJson(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Lists package names in a node_modules folder, expanding `@scope/` folders. */
function listPackageNames(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return []
  const names = []
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith('.')) continue
    const dir = path.join(nodeModulesDir, entry)
    if (!statSync(dir).isDirectory()) continue
    if (entry.startsWith('@')) {
      for (const sub of readdirSync(dir)) names.push(`${entry}/${sub}`)
    } else {
      names.push(entry)
    }
  }
  return names
}

/** Names a package (and every copy nested under its own node_modules) depends on. */
function dependencyNames(pkgDir) {
  const names = new Set()
  const pkg = readJson(path.join(pkgDir, 'package.json')) ?? {}
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) names.add(name)
  }
  const nested = path.join(pkgDir, 'node_modules')
  for (const name of listPackageNames(nested)) {
    for (const dep of dependencyNames(path.join(nested, name))) names.add(dep)
  }
  return names
}

/** True when the Next.js build disables the image optimizer, the only user of sharp. */
export function imagesUnoptimized(serverDir) {
  const files = readJson(path.join(serverDir, '.next', 'required-server-files.json'))
  return files?.config?.images?.unoptimized === true
}

/** Packages that exist only to serve sharp. */
const isSharpPackage = (name) => name === 'sharp' || name.startsWith('@img/')

/**
 * Chooses which top-level packages of the Server_Bundle go into the Npm_Package.
 *
 * Drops `dropRoots`, then any package that only a dropped package depends on.
 * Packages nothing depends on (next, react, and other traced roots) stay.
 *
 * @param {Map<string, Set<string>>} graph package name -> names it depends on
 * @param {Iterable<string>} dropRoots names to drop
 * @returns {{ keep: string[], dropped: string[] }} both sorted
 */
export function selectPackages(graph, dropRoots) {
  const dropped = new Set([...dropRoots].filter((name) => graph.has(name)))
  let changed = true
  while (changed) {
    changed = false
    for (const name of graph.keys()) {
      if (dropped.has(name)) continue
      const neededByDropped = [...dropped].some((d) => graph.get(d).has(name))
      const neededByKept = [...graph].some(([other, deps]) => other !== name && !dropped.has(other) && deps.has(name))
      if (neededByDropped && !neededByKept) {
        dropped.add(name)
        changed = true
      }
    }
  }
  const sort = (xs) => [...xs].sort((a, b) => a.localeCompare(b))
  return { keep: sort([...graph.keys()].filter((n) => !dropped.has(n))), dropped: sort(dropped) }
}

/**
 * Builds the `package.json` of the Npm_Package.
 *
 * @param {Record<string, unknown>} rootPkg the repository's package.json
 * @param {Record<string, string>} dependencies exact versions of the bundled packages
 */
export function npmPackageJson(rootPkg, dependencies) {
  return {
    name: PACKAGE_NAME,
    version: rootPkg.version,
    description: 'Local Salesforce deployment workspace with an MCP server for AI agents.',
    license: rootPkg.license,
    repository: rootPkg.repository ?? DEFAULT_REPOSITORY,
    private: false,
    bin: { opendeploy: 'bin/opendeploy.mjs' },
    engines: { node: '>=24.15' },
    files: ['bin/', 'server/', 'README.md', 'LICENSE'],
    dependencies,
    bundleDependencies: Object.keys(dependencies),
    publishConfig: { access: 'public' },
  }
}

/**
 * Builds `dist/pkg/`.
 *
 * @param {{ root?: string, serverDir?: string, outDir?: string, log?: (msg: string) => void }} [options]
 * @returns {{ outDir: string, packageJson: ReturnType<typeof npmPackageJson>, dropped: string[] }}
 */
export function buildNpm({
  root = repoRoot,
  serverDir = path.join(root, 'dist', 'server'),
  outDir = path.join(root, 'dist', 'pkg'),
  log = console.log,
} = {}) {
  if (!existsSync(path.join(serverDir, 'server.js'))) {
    throw new Error(`No Server_Bundle found at ${serverDir}. Run \`node scripts/build-server.mjs\` first.`)
  }
  if (!existsSync(path.join(serverDir, 'bin', 'opendeploy.mjs')) || !existsSync(path.join(serverDir, 'dist', 'cli', 'opendeploy.mjs'))) {
    throw new Error(`The Server_Bundle at ${serverDir} has no CLI_Bundle (bin/ and dist/cli/).`)
  }
  for (const file of ['README.md', 'LICENSE']) {
    if (!existsSync(path.join(root, file))) throw new Error(`Missing ${file} at the repository root.`)
  }
  const rootPkg = readJson(path.join(root, 'package.json'))
  if (!rootPkg?.version) throw new Error('The root package.json has no version.')

  const serverModules = path.join(serverDir, 'node_modules')
  const graph = new Map(listPackageNames(serverModules).map((name) => [name, dependencyNames(path.join(serverModules, name))]))
  const dropRoots = imagesUnoptimized(serverDir) ? [...graph.keys()].filter(isSharpPackage) : []
  const { keep, dropped } = selectPackages(graph, dropRoots)

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  // server/: the Server_Bundle minus node_modules (moved up) and its private package.json.
  const skip = new Set([serverModules, path.join(serverDir, 'package.json')].map((p) => path.resolve(p)))
  cpSync(serverDir, path.join(outDir, 'server'), {
    recursive: true,
    dereference: true,
    filter: (src) => !skip.has(path.resolve(src)),
  })
  // Pins the module type of server.js and the .next chunks to CommonJS,
  // whatever the package root declares.
  writeFileSync(path.join(outDir, 'server', 'package.json'), `${JSON.stringify({ private: true, type: 'commonjs' }, null, 2)}\n`)

  const dependencies = {}
  for (const name of keep) {
    const src = path.join(serverModules, name)
    cpSync(src, path.join(outDir, 'node_modules', name), { recursive: true, dereference: true })
    const version = readJson(path.join(src, 'package.json'))?.version
    if (!version) throw new Error(`node_modules/${name} has no version in its package.json`)
    dependencies[name] = version
  }

  mkdirSync(path.join(outDir, 'bin'), { recursive: true })
  writeFileSync(path.join(outDir, 'bin', 'opendeploy.mjs'), LAUNCHER)
  for (const file of ['README.md', 'LICENSE']) cpSync(path.join(root, file), path.join(outDir, file))

  const packageJson = npmPackageJson(rootPkg, dependencies)
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`)

  if (!existsSync(path.join(outDir, 'server', 'server.js'))) throw new Error(`Npm_Package is missing server/server.js in ${outDir}`)
  if (!existsSync(path.join(outDir, 'server', 'bin', 'opendeploy.mjs'))) throw new Error(`Npm_Package is missing server/bin/opendeploy.mjs in ${outDir}`)
  if (!existsSync(path.join(outDir, 'node_modules', 'next', 'package.json')) && graph.has('next')) {
    throw new Error(`Npm_Package is missing node_modules/next in ${outDir}`)
  }

  const droppedNote = dropped.length > 0 ? `, left out ${dropped.join(', ')}` : ''
  log(`Npm_Package written to ${path.relative(root, outDir) || outDir}: ${PACKAGE_NAME}@${packageJson.version}, ${keep.length} bundled packages${droppedNote}.`)
  return { outDir, packageJson, dropped }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  try {
    buildNpm()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
