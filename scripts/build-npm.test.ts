import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildNpm, selectPackages } from './build-npm.mjs'

function write(file: string, text = '') {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function pkg(dir: string, name: string, version: string, deps: Record<string, Record<string, string>> = {}) {
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version, ...deps }))
  write(path.join(dir, 'index.js'), `module.exports = ${JSON.stringify(`${name}@${version}`)}`)
}

describe('buildNpm', () => {
  let root: string
  const server = () => path.join(root, 'dist', 'server')
  const setUnoptimized = (unoptimized: boolean) =>
    write(path.join(server(), '.next', 'required-server-files.json'), JSON.stringify({ config: { images: { unoptimized } } }))

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'od-build-npm-'))
    write(path.join(root, 'package.json'), JSON.stringify({ name: 'my-project', version: '1.2.3', private: true, license: 'MIT' }))
    write(path.join(root, 'README.md'), '# OpenDeployer')
    write(path.join(root, 'LICENSE'), 'MIT License')

    const s = server()
    write(path.join(s, 'server.js'), 'require("next")')
    write(path.join(s, 'package.json'), JSON.stringify({ name: 'my-project', private: true }))
    write(path.join(s, '.next', 'BUILD_ID'), 'abc')
    write(path.join(s, 'public', 'logo.svg'), '<svg/>')
    write(path.join(s, 'dist', 'cli', 'opendeploy.mjs'), 'export const main = () => 0')
    write(path.join(s, 'bin', 'opendeploy.mjs'), "import '../dist/cli/opendeploy.mjs'")
    setUnoptimized(true)

    const nm = path.join(s, 'node_modules')
    pkg(path.join(nm, 'next'), 'next', '16.0.0', { dependencies: { 'styled-jsx': '5' }, optionalDependencies: { sharp: '^0.35' } })
    pkg(path.join(nm, 'styled-jsx'), 'styled-jsx', '5.1.6')
    pkg(path.join(nm, 'react'), 'react', '19.0.0')
    pkg(path.join(nm, 'sharp'), 'sharp', '0.35.5', { dependencies: { 'detect-libc': '2' }, optionalDependencies: { '@img/sharp-win32-x64': '0.35.5' } })
    pkg(path.join(nm, 'sharp', 'node_modules', 'semver'), 'semver', '7.0.0')
    pkg(path.join(nm, 'detect-libc'), 'detect-libc', '2.1.2')
    pkg(path.join(nm, '@img', 'sharp-win32-x64'), '@img/sharp-win32-x64', '0.35.5')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('assembles dist/pkg with the Server_Bundle under server/ and its packages bundled at the root', () => {
    const { outDir, packageJson, dropped } = buildNpm({ root, log: () => {} })
    const out = (...p: string[]) => path.join(outDir, ...p)

    expect(existsSync(out('server', 'server.js'))).toBe(true)
    expect(existsSync(out('server', '.next', 'BUILD_ID'))).toBe(true)
    expect(existsSync(out('server', 'public', 'logo.svg'))).toBe(true)
    expect(existsSync(out('server', 'bin', 'opendeploy.mjs'))).toBe(true)
    expect(existsSync(out('server', 'dist', 'cli', 'opendeploy.mjs'))).toBe(true)
    expect(existsSync(out('server', 'node_modules'))).toBe(false)
    expect(JSON.parse(readFileSync(out('server', 'package.json'), 'utf8'))).toEqual({ private: true, type: 'commonjs' })

    expect(readFileSync(out('bin', 'opendeploy.mjs'), 'utf8')).toContain("from '../server/dist/cli/opendeploy.mjs'")
    expect(readFileSync(out('README.md'), 'utf8')).toBe('# OpenDeployer')
    expect(readFileSync(out('LICENSE'), 'utf8')).toBe('MIT License')

    expect(readFileSync(out('node_modules', 'next', 'index.js'), 'utf8')).toContain('next@16.0.0')
    expect(existsSync(out('node_modules', 'sharp'))).toBe(false)
    expect(existsSync(out('node_modules', '@img'))).toBe(false)
    expect(existsSync(out('node_modules', 'detect-libc'))).toBe(false)
    expect(dropped).toEqual(['@img/sharp-win32-x64', 'detect-libc', 'sharp'])

    const dependencies = { next: '16.0.0', react: '19.0.0', 'styled-jsx': '5.1.6' }
    expect(packageJson).toMatchObject({
      name: '@opendeployerai/opendeploy',
      version: '1.2.3',
      private: false,
      bin: { opendeploy: 'bin/opendeploy.mjs' },
      engines: { node: '>=24.15' },
      files: ['bin/', 'server/', 'README.md', 'LICENSE'],
      dependencies,
      bundleDependencies: Object.keys(dependencies),
    })
    expect(packageJson).not.toHaveProperty('scripts')
    expect(JSON.parse(readFileSync(out('package.json'), 'utf8'))).toEqual(packageJson)
  })

  it('keeps sharp when the image optimizer is enabled', () => {
    setUnoptimized(false)
    const { outDir, packageJson, dropped } = buildNpm({ root, log: () => {} })
    expect(dropped).toEqual([])
    expect(packageJson.dependencies).toHaveProperty('sharp', '0.35.5')
    expect(existsSync(path.join(outDir, 'node_modules', 'sharp', 'node_modules', 'semver', 'index.js'))).toBe(true)
  })

  it('fails when the Server_Bundle is missing', () => {
    rmSync(server(), { recursive: true })
    expect(() => buildNpm({ root, log: () => {} })).toThrow(/build-server/)
  })
})

describe('selectPackages', () => {
  it('keeps a dependency that a kept package still needs', () => {
    const graph = new Map([
      ['next', new Set(['sharp', 'shared'])],
      ['sharp', new Set(['shared', 'only-sharp'])],
      ['shared', new Set<string>()],
      ['only-sharp', new Set<string>()],
    ])
    expect(selectPackages(graph, ['sharp'])).toEqual({ keep: ['next', 'shared'], dropped: ['only-sharp', 'sharp'] })
  })
})
