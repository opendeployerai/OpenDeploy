// Build check for the Desktop_Shell main/preload bundle (design section 5):
// both entries bundle, and `electron` is the only package left external.
// electron-updater and its dependencies are bundled in; they require Node
// builtins without the `node:` prefix (`fs`, `path`, ...), which stay external.
import { builtinModules } from 'node:module'
import { describe, expect, it } from 'vitest'
import { buildDesktopMain } from '../scripts/build-desktop-main.mjs'

const builtins = new Set(builtinModules)

describe('desktop main bundle', () => {
  it('emits main.cjs and preload.cjs with only electron (and node builtins) external', async () => {
    const result = await buildDesktopMain({ write: false, metafile: true, logLevel: 'silent' })
    const outputs = Object.keys(result.metafile!.outputs).map((p) => p.replaceAll('\\', '/'))
    expect(outputs).toEqual(expect.arrayContaining(['dist/desktop/main.cjs', 'dist/desktop/preload.cjs']))
    const inputs = Object.keys(result.metafile!.inputs).map((p) => p.replaceAll('\\', '/'))
    expect(inputs.some((p) => p.includes('node_modules/electron-updater/'))).toBe(true)
    const external = new Set(
      Object.values(result.metafile!.inputs).flatMap((input) =>
        input.imports.filter((i) => i.external).map((i) => i.path),
      ),
    )
    expect([...external].filter((p) => p !== 'electron' && !p.startsWith('node:') && !builtins.has(p))).toEqual([])
  })
})
