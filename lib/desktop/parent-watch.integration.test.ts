// Parent-loss self-exit across real processes (task 10; R8.5, R8.7).
// Runs with `pnpm test:integration`, outside the default `vitest run`.
//
// The test builds the real desktop entry (desktop-entry.cjs + parent-watch.cjs)
// next to a stand-in server.js, starts a Node parent that spawns it the way the
// Desktop_Shell does, kills the parent, and checks the server exits within 5 s
// through process.exit (its `exit` hook runs).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DESKTOP_ENTRY, writeDesktopEntry } from '../../scripts/build-server.mjs'

const EXIT_BUDGET_MS = 5_000

let dir = ''
const leftovers: number[] = []

const FAKE_SERVER = `'use strict'
const fs = require('node:fs')
const path = require('node:path')
process.on('exit', () => fs.writeFileSync(path.join(__dirname, 'exited-' + process.pid), 'exit'))
setInterval(() => {}, 1000)
`

const PARENT = `'use strict'
const { spawn } = require('node:child_process')
const [mode, entry] = process.argv.slice(2)
const env = { ...process.env }
delete env.OPENDEPLOY_WATCH_PARENT
if (mode === 'env') env.OPENDEPLOY_WATCH_PARENT = '1'
const stdio = mode === 'ipc' ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore'
// detached: on Windows, libuv puts non-detached children in a kill-on-close job
// object, so they would die with the parent and the watch would not be tested.
const child = spawn(process.execPath, [entry], { env, stdio, windowsHide: true, detached: true })
process.stdout.write(child.pid + '\\n')
setInterval(() => {}, 1000)
`

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Starts the parent and resolves with it and the pid of the server it spawned. */
function startParent(mode: 'ipc' | 'env' | 'none'): Promise<{ parent: ChildProcess; serverPid: number }> {
  return new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, [path.join(dir, 'parent.cjs'), mode, path.join(dir, DESKTOP_ENTRY)], {
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    })
    let out = ''
    parent.stdout!.on('data', (chunk) => {
      out += String(chunk)
      const line = out.split('\n')[0]
      if (out.includes('\n')) {
        const serverPid = Number(line.trim())
        leftovers.push(serverPid)
        resolve({ parent, serverPid })
      }
    })
    parent.on('error', reject)
    parent.on('exit', (code) => reject(new Error(`parent exited early with ${code}`)))
  })
}

async function waitForExit(pid: number, budgetMs: number): Promise<number | null> {
  const start = Date.now()
  while (Date.now() - start <= budgetMs) {
    if (!alive(pid)) return Date.now() - start
    await sleep(100)
  }
  return null
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'od-parent-watch-'))
  writeFileSync(path.join(dir, 'server.js'), FAKE_SERVER)
  writeFileSync(path.join(dir, 'parent.cjs'), PARENT)
  writeDesktopEntry(dir)
})

afterAll(() => {
  for (const pid of leftovers) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('desktop entry parent watch', () => {
  for (const mode of ['ipc', 'env'] as const) {
    it(`exits within 5 s after the parent dies (${mode})`, async () => {
      const { parent, serverPid } = await startParent(mode)
      // Let the server load the entry and start watching.
      await sleep(1_500)
      expect(alive(serverPid)).toBe(true)

      parent.removeAllListeners('exit')
      parent.kill('SIGKILL')
      const elapsed = await waitForExit(serverPid, EXIT_BUDGET_MS)

      expect(elapsed, 'server still running 5 s after its parent died').not.toBeNull()
      // process.exit ran, so the server-children exit hook would too (R8.7).
      expect(existsSync(path.join(dir, `exited-${serverPid}`))).toBe(true)
    })
  }

  it('keeps running after the parent dies when the watch is not enabled', async () => {
    const { parent, serverPid } = await startParent('none')
    await sleep(1_000)
    parent.removeAllListeners('exit')
    parent.kill('SIGKILL')
    await sleep(3_000)
    expect(alive(serverPid)).toBe(true)
    process.kill(serverPid, 'SIGKILL')
  })
})
