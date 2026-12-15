// Packaging config for the Desktop_App (task 15.1; R10.3, R11, R14.10):
// electron-builder.yml fields, the staged app folder, and Bundled_Node
// download verification (R14.5, R14.6) with a fake fetch.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { BUNDLED_NODE_VERSION, fetchNode, NODE_OVERRIDE_ENV, nodeDistUrls, verifyNodeExe } from './fetch-node.mjs'
import { desktopAppPackageJson, REQUIRED_RESOURCES, stageDesktopApp } from './stage-desktop-app.mjs'

const root = path.resolve(__dirname, '..')
const config = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))
const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-pack-'))
  temps.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('electron-builder.yml', () => {
  it('builds a per-user assisted NSIS installer for Windows x64', () => {
    expect(config.productName).toBe('OpenDeploy')
    expect(config.win.target).toEqual([{ target: 'nsis', arch: ['x64'] }])
    expect(config.nsis).toMatchObject({
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: false,
      createStartMenuShortcut: true,
      shortcutName: 'OpenDeployer',
      runAfterFinish: true,
      deleteAppDataOnUninstall: false,
      include: 'desktop/installer.nsh',
    })
    expect(config.nsis.artifactName).toBe('OpenDeploy-Setup-${version}.${ext}')
    expect(config.win.signAndEditExecutable).toBe(true)
  })

  it('packages only the staged app and ships server/ and node/node.exe as resources', () => {
    expect(config.directories.app).toBe('dist/desktop-app')
    expect(config.asar).toBe(true)
    // The exclusion keeps the workspace root's node_modules out of app.asar.
    expect(config.files).toEqual(['main.cjs', 'preload.cjs', 'package.json', '!**/node_modules{,/**/*}'])
    expect(config.extraResources).toEqual([
      { from: 'dist/server', to: 'server', filter: ['**/*'] },
      { from: 'dist/server/node_modules', to: 'server/node_modules', filter: ['**/*'] },
      { from: 'build/node/node.exe', to: 'node/node.exe' },
    ])
  })

  it('build:desktop bundles main, fetches node, stages, then runs electron-builder without publishing', () => {
    const steps = String(rootPkg.scripts['build:desktop']).split('&&').map((s) => s.trim())
    expect(steps).toEqual([
      'pnpm build:desktop-main',
      'node scripts/fetch-node.mjs',
      'node scripts/stage-desktop-app.mjs',
      'electron-builder --config electron-builder.yml --win --x64 --publish never',
    ])
  })

  it('publishes to the GitHub repository the Update_Checker reads', () => {
    expect(config.publish).toMatchObject({ provider: 'github', owner: 'opendeployerai', repo: 'OpenDeploy' })
  })

  it('has an NSIS include that forces per-user installs and adds the desktop shortcut option', () => {
    const nsh = readFileSync(path.join(root, config.nsis.include), 'utf8')
    expect(nsh).toContain('StrCpy $isForceCurrentInstall "1"')
    expect(nsh).toContain('MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcut"')
    expect(nsh).toContain('MUI_FINISHPAGE_RUN_FUNCTION "StartApp"')
    expect(nsh).toMatch(/!macro customUnInstall[\s\S]*Delete "\$DESKTOP\\\$\{SHORTCUT_NAME\}\.lnk"/)
  })
})

describe('staged desktop app', () => {
  it('package.json carries the root version and no dependencies', () => {
    const pkg = desktopAppPackageJson(rootPkg)
    expect(pkg).toMatchObject({ productName: 'OpenDeploy', version: rootPkg.version, main: 'main.cjs' })
    expect(pkg.author.name).not.toBe('')
    expect(Object.keys(pkg)).not.toContain('dependencies')
    expect(Object.keys(pkg)).not.toContain('devDependencies')
  })

  it('copies main.cjs and preload.cjs and writes package.json', () => {
    const fake = tempDir()
    writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ version: '1.2.3', license: 'MIT', dependencies: { next: '1' } }))
    mkdirSync(path.join(fake, 'dist', 'desktop'), { recursive: true })
    for (const f of ['main.cjs', 'preload.cjs']) writeFileSync(path.join(fake, 'dist', 'desktop', f), `// ${f}`)
    for (const rel of REQUIRED_RESOURCES) {
      mkdirSync(path.dirname(path.join(fake, rel)), { recursive: true })
      writeFileSync(path.join(fake, rel), '')
    }
    const { outDir } = stageDesktopApp({ root: fake, log: () => {} })
    const staged = JSON.parse(readFileSync(path.join(outDir, 'package.json'), 'utf8'))
    expect(staged.version).toBe('1.2.3')
    expect(staged.dependencies).toBeUndefined()
    expect(readFileSync(path.join(outDir, 'main.cjs'), 'utf8')).toBe('// main.cjs')
    expect(existsSync(path.join(outDir, 'preload.cjs'))).toBe(true)
  })

  it('fails naming missing build outputs', () => {
    const fake = tempDir()
    writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    expect(() => stageDesktopApp({ root: fake, log: () => {} })).toThrow(/build[\\/]node[\\/]node\.exe/)
  })
})

describe('fetch-node', () => {
  const exe = new TextEncoder().encode('fake node.exe')
  const hash = createHash('sha256').update(exe).digest('hex')
  const shasums = (h: string) => `${'0'.repeat(64)}  node-v${BUNDLED_NODE_VERSION}-x64.msi\n${h}  win-x64/node.exe\n`

  function fakeFetch(files: Record<string, Uint8Array | string>, calls: string[] = []): typeof fetch {
    return (async (url: string) => {
      calls.push(url)
      const body = files[url]
      if (body === undefined) return new Response('not found', { status: 404 })
      return new Response(typeof body === 'string' ? body : Buffer.from(body))
    }) as unknown as typeof fetch
  }

  it('pins a version that satisfies engines >=24.15', () => {
    const [major, minor] = BUNDLED_NODE_VERSION.split('.').map(Number)
    expect(major > 24 || (major === 24 && minor >= 15)).toBe(true)
  })

  it('verifyNodeExe accepts the listed hash and rejects a mismatch or a missing entry', () => {
    expect(verifyNodeExe(exe, shasums(hash))).toBe(hash)
    expect(() => verifyNodeExe(exe, shasums('a'.repeat(64)))).toThrow(/hash mismatch/)
    expect(() => verifyNodeExe(exe, `${hash}  win-x86/node.exe\n`)).toThrow(/no entry/)
  })

  it('downloads and verifies node.exe, then reuses the verified cache', async () => {
    const outDir = tempDir()
    const urls = nodeDistUrls(BUNDLED_NODE_VERSION)
    const calls: string[] = []
    const fetchImpl = fakeFetch({ [urls.shasums]: shasums(hash), [urls.exe]: exe }, calls)
    const first = await fetchNode({ outDir, env: {}, fetchImpl, log: () => {} })
    expect(first).toMatchObject({ source: 'download', sha256: hash })
    expect(readFileSync(path.join(outDir, 'node.exe'))).toEqual(Buffer.from(exe))
    const second = await fetchNode({ outDir, env: {}, fetchImpl, log: () => {} })
    expect(second.source).toBe('cache')
    expect(calls.filter((u) => u === urls.exe)).toHaveLength(1)
  })

  it('fails on a hash mismatch and leaves no node.exe', async () => {
    const outDir = tempDir()
    const urls = nodeDistUrls(BUNDLED_NODE_VERSION)
    const fetchImpl = fakeFetch({ [urls.shasums]: shasums('b'.repeat(64)), [urls.exe]: exe })
    await expect(fetchNode({ outDir, env: {}, fetchImpl, log: () => {} })).rejects.toThrow(/hash mismatch/)
    expect(existsSync(path.join(outDir, 'node.exe'))).toBe(false)
  })

  it('copies the override file without downloading', async () => {
    const dir = tempDir()
    const source = path.join(dir, 'my-node.exe')
    writeFileSync(source, exe)
    const outDir = path.join(dir, 'out')
    const calls: string[] = []
    const result = await fetchNode({ outDir, env: { [NODE_OVERRIDE_ENV]: source }, fetchImpl: fakeFetch({}, calls), log: () => {} })
    expect(result).toMatchObject({ source: 'override', sha256: hash })
    expect(calls).toEqual([])
  })
})
