// Writes the MCP tool table and Error_Code table into README.md, between the
// `<!-- mcp-tools:start -->` / `<!-- mcp-tools:end -->` and
// `<!-- mcp-errors:start -->` / `<!-- mcp-errors:end -->` markers (R17.4, R28.3).
//
// The tables come from the tool catalog and `ERROR_CODE_DOCS`, rendered by
// `mcp/docs.ts`. That module is TypeScript, so it is bundled in memory with
// esbuild (same tsconfig paths as scripts/build-cli.mjs) and imported from a
// data URL. Run with `pnpm docs:mcp`; `mcp/docs.test.ts` fails when the
// committed sections are out of date.

import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readmePath = path.join(root, 'README.md')

const result = await build({
  absWorkingDir: root,
  entryPoints: ['mcp/docs.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  tsconfig: 'tsconfig.json',
  write: false,
  logLevel: 'error',
  banner: {
    // A data URL is not a valid `createRequire` base, so resolve from the repository root.
    js: `import { createRequire as __opendeployCreateRequire } from 'node:module'; const require = __opendeployCreateRequire(${JSON.stringify(path.join(root, 'package.json'))});`,
  },
})

const code = result.outputFiles[0].text
const docs = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

const before = await readFile(readmePath, 'utf8')
const after = docs.applyMcpDocSections(before)
if (after === before) {
  console.log('README.md MCP sections are up to date.')
} else {
  await writeFile(readmePath, after, 'utf8')
  console.log('Updated the MCP tool and Error_Code tables in README.md.')
}
