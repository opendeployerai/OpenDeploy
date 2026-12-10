// Decides which files from `.next/standalone` go into `dist/server/`.
//
// Next's file tracing copies much of the repository into `.next/standalone`
// (sources, tests, `.env`, `.git`, `.kiro`, ...). The server only needs
// server.js, package.json, `.next/` (minus the cache), `node_modules/`,
// `public/` and the CLI files, so everything dev-only is dropped here.
// Pure function: no file system access, works with `/` and `\` separators.

/** Directories that are never needed at runtime, matched at any depth. */
const EXCLUDED_DIRS_ANYWHERE = new Set(['.git', '.github', '.kiro', '.vscode', '.idea', '.opendeploy'])

/** Directories that are dev-only when they belong to this project (outside node_modules and .next). */
const EXCLUDED_PROJECT_DIRS = new Set(['test', 'tests', '__tests__', '__snapshots__', 'coverage'])

/** Dev-only config files at the bundle root. */
const EXCLUDED_ROOT_FILES = [
  /^tsconfig(\..*)?\.json$/,
  /\.tsbuildinfo$/,
  /^eslint\.config\.[cm]?[jt]s$/,
  /^vitest(\..*)?\.config\.[cm]?[jt]s$/,
  /^postcss\.config\.[cm]?[jt]s$/,
  /^components\.json$/,
  // server.js inlines the Next.js config, so the config file is never read.
  /^next\.config\.[cm]?[jt]s$/,
  /^pnpm-(lock|workspace)\.yaml$/,
  // Desktop packaging config and build logs.
  /^electron-builder\.(ya?ml|json[5c]?|[cm]?js|ts|toml)$/,
  /\.log$/,
]
/**
 * Top-level project folders whose files are never loaded at runtime:
 * `scripts/` holds build tools; the CLI_Bundle and Desktop_Shell entry are
 * copied in separately. `desktop/` is the Electron shell's source and
 * installer script, and `build/` is the desktop build cache (Bundled_Node),
 * both packaged by electron-builder outside the Server_Bundle.
 */
const EXCLUDED_ROOT_DIRS = new Set(['scripts', 'desktop', 'build'])
/**
 * Project files left after sources are dropped that Next.js has already
 * compiled into `.next/` (stylesheets) or that only tests read (snapshots).
 */
const COMPILED_OR_TEST_DATA = /\.(css|scss|sass|less)$|\.snapshot\.json$/
/** Database files of a Data_Directory that may sit in the project folder. */
const DATA_FILE = /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/

/** Test files such as `route.test.ts`, `x.property.test.ts`, `y.spec.js`. */
const TEST_FILE = /\.(test|spec)\.[^/]+$/

/** TypeScript sources (including `.d.ts`), only dropped outside node_modules. */
const TS_SOURCE = /\.(ts|tsx|mts|cts)$/

/**
 * Returns whether a path, relative to the standalone root, belongs in the
 * Server_Bundle. Directory paths may be passed too, so a copy walk can skip
 * whole excluded folders.
 *
 * @param {string} relPath path relative to `.next/standalone`, `/` or `\` separated
 * @returns {boolean}
 */
export function includeInServerBundle(relPath) {
  const segments = String(relPath)
    .split(/[\\/]+/)
    .filter((s) => s !== '' && s !== '.')
  if (segments.length === 0) return true

  const name = segments[segments.length - 1]
  // Build output and dependencies: only the generic rules apply there, so a
  // page route named /test or a package's own `tests/` folder is kept.
  const generated = segments.findIndex((s) => s === 'node_modules' || s === '.next')
  const inNodeModules = segments.includes('node_modules')

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (seg.startsWith('.env')) return false
    if (EXCLUDED_DIRS_ANYWHERE.has(seg)) return false
    if (seg === '.next' && segments[i + 1] === 'cache') return false
    if ((generated === -1 || i < generated) && EXCLUDED_PROJECT_DIRS.has(seg)) return false
  }

  if (TEST_FILE.test(name)) return false
  if (name.endsWith('.snap')) return false

  if (!inNodeModules) {
    if (TS_SOURCE.test(name)) return false
    if (DATA_FILE.test(name)) return false
    if (segments.length === 1 && EXCLUDED_ROOT_FILES.some((re) => re.test(name))) return false
    if (EXCLUDED_ROOT_DIRS.has(segments[0])) return false
    // Project source folders only; `.next/` output and `public/` are served as they are.
    if (generated === -1 && segments[0] !== 'public' && COMPILED_OR_TEST_DATA.test(name)) return false
  }

  return true
}
