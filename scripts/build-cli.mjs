// Bundles the OpenDeployer command line (`cli/main.ts`) into one ESM file,
// `dist/cli/opendeploy.mjs`, that runs on Node 24 with no TypeScript tooling
// (design, Key decision 4). `bin/opendeploy.mjs` imports the bundle.
//
// Run with `pnpm build:cli`. Tests import `cliBuildOptions` to analyse the
// same module graph without writing files.

import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** @type {import('esbuild').BuildOptions} */
export const cliBuildOptions = {
  absWorkingDir: root,
  entryPoints: ['cli/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: 'dist/cli/opendeploy.mjs',
  // esbuild reads `paths` from this file, so `@/lib/...` imports resolve.
  tsconfig: 'tsconfig.json',
  sourcemap: 'linked',
  // Some CommonJS dependencies of the MCP SDK call `require`, which ESM lacks.
  banner: {
    js: "import { createRequire as __opendeployCreateRequire } from 'node:module'; const require = __opendeployCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
}

export async function buildCli(overrides = {}) {
  return build({ ...cliBuildOptions, ...overrides })
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (invokedDirectly) {
  try {
    await buildCli()
  } catch {
    // esbuild has already printed the errors.
    process.exitCode = 1
  }
}
