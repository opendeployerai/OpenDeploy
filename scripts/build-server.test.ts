import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from './build-server.mjs'

function write(file: string, text = '') {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function pkg(dir: string, name: string, version: string) {
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
  write(path.join(dir, 'index.js'), `module.exports = ${JSON.stringify(`${name}@${version}`)}`)
}

/** Directory link that works on Windows without admin rights. */
function link(target: string, at: string) {
  mkdirSync(path.dirname(at), { recursive: true })
  symlinkSync(target, at, 'junction')
}

/** Every path under dir, so the test can assert nothing is a link. */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name)
    return lstatSync(p).isDirectory() ? [p, ...walk(p)] : [p]
  })
}

describe('buildServer', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'od-build-server-'))
    const sa = path.join(root, '.next', 'standalone')
    write(path.join(sa, 'server.js'), 'require("next")')
    write(path.join(sa, 'package.json'), '{}')
    write(path.join(sa, '.env'), 'SECRET=1')
    write(path.join(sa, '.next', 'BUILD_ID'), 'abc')
    write(path.join(sa, '.next', 'cache', 'x'), 'cache')
    write(path.join(sa, 'lib', 'thing.ts'), 'export {}')
    write(path.join(root, '.next', 'static', 'chunks', 'a.js'), 'static')
    write(path.join(root, 'public', 'logo.svg'), '<svg/>')
    write(path.join(root, 'dist', 'cli', 'opendeploy.mjs'), 'export const main = () => 0')
    write(path.join(root, 'bin', 'opendeploy.mjs'), "import '../dist/cli/opendeploy.mjs'")
    write(path.join(root, 'package.json'), JSON.stringify({ name: 'od', version: '1.2.3', engines: { node: '>=24.15' } }))

    // pnpm layout: next@1 depends on helper@2, while the root hoist has helper@1.
    const store = path.join(sa, 'node_modules', '.pnpm')
    const next = path.join(store, 'next@1.0.0', 'node_modules', 'next')
    const helper1 = path.join(store, 'helper@1.0.0', 'node_modules', 'helper')
    const helper2 = path.join(store, 'helper@2.0.0', 'node_modules', 'helper')
    pkg(next, 'next', '1.0.0')
    write(path.join(next, 'dist', 'thing.test.js'), 'test')
    pkg(helper1, 'helper', '1.0.0')
    pkg(helper2, 'helper', '2.0.0')
    link(helper2, path.join(store, 'next@1.0.0', 'node_modules', 'helper'))
    link(next, path.join(sa, 'node_modules', 'next'))
    link(helper1, path.join(store, 'node_modules', 'helper'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('assembles a self-contained bundle with a hoisted, link-free node_modules', () => {
    const { outDir, dependencies } = buildServer({ root, log: () => {} })
    const out = (...p: string[]) => path.join(outDir, ...p)

    expect(existsSync(out('server.js'))).toBe(true)
    expect(existsSync(out('.next', 'BUILD_ID'))).toBe(true)
    expect(existsSync(out('.next', 'static', 'chunks', 'a.js'))).toBe(true)
    expect(existsSync(out('public', 'logo.svg'))).toBe(true)
    expect(existsSync(out('dist', 'cli', 'opendeploy.mjs'))).toBe(true)
    expect(existsSync(out('bin', 'opendeploy.mjs'))).toBe(true)
    // Desktop entry next to server.js and bin/, so webAppRoot still finds the bundle.
    expect(readFileSync(out('desktop-entry.cjs'), 'utf8')).toMatch(/require\('\.\/parent-watch\.cjs'\)\.startParentWatch\(\)[\s\S]*require\('\.\/server\.js'\)/)
    expect(readFileSync(out('parent-watch.cjs'), 'utf8')).toContain('OPENDEPLOY_WATCH_PARENT')
    expect(readFileSync(out('server.js'), 'utf8')).toBe('require("next")')

    expect(existsSync(out('.env'))).toBe(false)
    expect(existsSync(out('.next', 'cache'))).toBe(false)
    expect(existsSync(out('lib'))).toBe(false)
    expect(existsSync(out('node_modules', '.pnpm'))).toBe(false)
    expect(existsSync(out('node_modules', 'next', 'dist', 'thing.test.js'))).toBe(false)

    expect(readFileSync(out('node_modules', 'next', 'index.js'), 'utf8')).toContain('next@1.0.0')
    expect(readFileSync(out('node_modules', 'helper', 'index.js'), 'utf8')).toContain('helper@1.0.0')
    expect(readFileSync(out('node_modules', 'next', 'node_modules', 'helper', 'index.js'), 'utf8')).toContain('helper@2.0.0')
    expect(walk(outDir).filter((p) => lstatSync(p).isSymbolicLink())).toEqual([])

    const written = JSON.parse(readFileSync(out('package.json'), 'utf8'))
    expect(dependencies).toEqual({ helper: '1.0.0', next: '1.0.0' })
    expect(written).toMatchObject({ name: 'od', version: '1.2.3', dependencies, engines: { node: '>=24.15' } })
  })

  it('fails when the standalone build is missing', () => {
    rmSync(path.join(root, '.next', 'standalone', 'server.js'))
    expect(() => buildServer({ root, log: () => {} })).toThrow(/next build/)
  })

  it('fails when the CLI_Bundle is missing', () => {
    rmSync(path.join(root, 'dist', 'cli'), { recursive: true })
    expect(() => buildServer({ root, log: () => {} })).toThrow(/build:cli/)
  })
})
