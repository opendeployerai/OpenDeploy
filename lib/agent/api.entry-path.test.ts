// Launcher resolution for MCP client configuration (R1.7).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { webAppEntryPath, webAppRoot } from './api'

const dirs: string[] = []
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'od-entry-')))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('webAppEntryPath', () => {
  it('points into the Server_Bundle when server.js runs from another folder', () => {
    const bundle = tempDir()
    const caller = tempDir()
    mkdirSync(path.join(bundle, 'bin'))
    writeFileSync(path.join(bundle, 'server.js'), '')
    writeFileSync(path.join(bundle, 'bin', 'opendeploy.mjs'), '')

    const root = webAppRoot(path.join(bundle, 'server.js'), caller)
    expect(root).toBe(bundle)
    expect(webAppEntryPath(root)).toBe(path.join(bundle, 'bin', 'opendeploy.mjs'))
  })

  it('points into the Server_Bundle when the desktop entry runs it (R10.2)', () => {
    const bundle = tempDir()
    const caller = tempDir()
    mkdirSync(path.join(bundle, 'bin'))
    writeFileSync(path.join(bundle, 'desktop-entry.cjs'), '')
    writeFileSync(path.join(bundle, 'server.js'), '')
    writeFileSync(path.join(bundle, 'bin', 'opendeploy.mjs'), '')

    const root = webAppRoot(path.join(bundle, 'desktop-entry.cjs'), caller)
    expect(root).toBe(bundle)
    expect(webAppEntryPath(root)).toBe(path.join(bundle, 'bin', 'opendeploy.mjs'))
  })

  it('falls back to the project root in repo development', () => {
    const repo = tempDir()
    const nextBin = path.join(repo, 'node_modules', 'next', 'dist', 'bin', 'next')
    mkdirSync(path.dirname(nextBin), { recursive: true })
    writeFileSync(nextBin, '')

    expect(webAppRoot(nextBin, repo)).toBe(repo)
    expect(webAppRoot(undefined, repo)).toBe(repo)
    expect(webAppEntryPath(repo)).toBe(path.join(repo, 'bin', 'opendeploy.mjs'))
  })
})
