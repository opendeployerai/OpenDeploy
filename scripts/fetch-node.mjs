// Puts the Bundled_Node runtime (Windows x64 `node.exe`) at `build/node/node.exe`,
// where `electron-builder.yml` picks it up as `resources/node/node.exe`
// (design section 8; R14.5, R14.6).
//
// - Default: downloads `node.exe` for BUNDLED_NODE_VERSION from nodejs.org and
//   checks it against the SHA-256 listed for `win-x64/node.exe` in that
//   version's SHASUMS256.txt. A mismatch, or a SHASUMS256.txt without the
//   entry, fails the build and leaves no file behind. A cached `node.exe` that
//   already matches the published hash is reused without downloading again.
// - `OPENDEPLOY_BUNDLED_NODE=<path to node.exe>`: copies that file instead and
//   downloads nothing. For CI, which downloads and verifies Node in its own
//   step, and for offline builds.
//
// Run with `node scripts/fetch-node.mjs`. Tests call `fetchNode` with a fake fetch.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nodeHashFor } from './release/release.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Node.js version shipped as Bundled_Node. Must satisfy `engines.node` (>=24.15). */
export const BUNDLED_NODE_VERSION = '24.15.0'
/** Path to an already-downloaded node.exe to use instead of downloading. */
export const NODE_OVERRIDE_ENV = 'OPENDEPLOY_BUNDLED_NODE'
/** Name of the Windows x64 binary in SHASUMS256.txt. */
export const SHASUMS_ENTRY = 'win-x64/node.exe'

/** @param {string} version */
export function nodeDistUrls(version) {
  const base = `https://nodejs.org/dist/v${version}`
  return { exe: `${base}/${SHASUMS_ENTRY}`, shasums: `${base}/SHASUMS256.txt` }
}

/** @param {Uint8Array} bytes */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Checks `bytes` against the `win-x64/node.exe` hash in `shasums`.
 * @param {Uint8Array} bytes
 * @param {string} shasums SHASUMS256.txt contents
 * @returns {string} the verified hash
 */
export function verifyNodeExe(bytes, shasums) {
  const expected = nodeHashFor(shasums, SHASUMS_ENTRY)
  if (expected === null) throw new Error(`SHASUMS256.txt has no entry for ${SHASUMS_ENTRY}.`)
  const actual = sha256Hex(bytes)
  if (actual !== expected) {
    throw new Error(`Bundled_Node hash mismatch for ${SHASUMS_ENTRY}: expected ${expected}, got ${actual}.`)
  }
  return actual
}

/** @param {typeof fetch} fetchImpl @param {string} url */
async function download(fetchImpl, url) {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`Download failed: ${url} returned HTTP ${response.status}.`)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * Writes `<outDir>/node.exe`.
 *
 * @param {{
 *   root?: string,
 *   outDir?: string,
 *   version?: string,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   log?: (msg: string) => void,
 * }} [options]
 * @returns {Promise<{ nodePath: string, source: 'override' | 'cache' | 'download', sha256: string }>}
 */
export async function fetchNode({
  root = repoRoot,
  outDir = path.join(root, 'build', 'node'),
  version = BUNDLED_NODE_VERSION,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const nodePath = path.join(outDir, 'node.exe')
  mkdirSync(outDir, { recursive: true })

  const override = env[NODE_OVERRIDE_ENV]?.trim()
  if (override) {
    if (!existsSync(override)) throw new Error(`${NODE_OVERRIDE_ENV} points at ${override}, which does not exist.`)
    copyFileSync(override, nodePath)
    const sha256 = sha256Hex(readFileSync(nodePath))
    log(`Bundled_Node copied from ${NODE_OVERRIDE_ENV} (${override}), sha256 ${sha256}.`)
    return { nodePath, source: 'override', sha256 }
  }

  const urls = nodeDistUrls(version)
  const shasums = new TextDecoder().decode(await download(fetchImpl, urls.shasums))

  if (existsSync(nodePath)) {
    try {
      const sha256 = verifyNodeExe(readFileSync(nodePath), shasums)
      log(`Bundled_Node v${version} already at ${path.relative(root, nodePath)}, sha256 ${sha256} verified.`)
      return { nodePath, source: 'cache', sha256 }
    } catch {
      // A different version or a damaged file: remove it and download again.
      rmSync(nodePath, { force: true })
    }
  }

  const bytes = await download(fetchImpl, urls.exe)
  const sha256 = verifyNodeExe(bytes, shasums)
  const partial = `${nodePath}.partial`
  writeFileSync(partial, bytes)
  rmSync(nodePath, { force: true })
  renameSync(partial, nodePath)
  log(`Bundled_Node v${version} downloaded to ${path.relative(root, nodePath)}, sha256 ${sha256} verified.`)
  return { nodePath, source: 'download', sha256 }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  try {
    await fetchNode()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
