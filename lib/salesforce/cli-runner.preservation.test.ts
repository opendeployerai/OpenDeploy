/**
 * Preservation (compare-retrieve-errors, task 2.4).
 *
 * A missing or non-executable CLI (ENOENT or EACCES) must keep being reported
 * as "not installed" with the install link, whether `spawn` throws
 * synchronously or the child emits an 'error' event.
 *
 * Bugfix: 3.4
 */

import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: spawnMock }
})

vi.mock('./cli-locate', () => ({
  getSfLocation: () => ({ executable: 'node', prefixArgs: ['run.js'] }),
}))

import { CLI_INSTALL_URL, runSf } from './cli-runner'

function spawnError(code: string): NodeJS.ErrnoException {
  const error = new Error(`spawn node ${code}`) as NodeJS.ErrnoException
  error.code = code
  return error
}

/** A child that never starts (no pid) and emits 'error' on the next tick, as Node does. */
function failingChild(code: string) {
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: stream(),
    stderr: stream(),
    kill: () => true,
  })
  setImmediate(() => child.emit('error', spawnError(code)))
  return child
}

const CODES = ['ENOENT', 'EACCES'] as const

describe('Feature: compare-retrieve-errors, preservation 3.4: missing CLI stays "not installed"', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })

  it.each(CODES)('reports a synchronous %s from spawn as not_installed with the install link', async (code) => {
    spawnMock.mockImplementation(() => {
      throw spawnError(code)
    })

    const result = await runSf({ class: 'interactive', args: ['org', 'list'], timeoutMs: 1_000 })

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.kind).toBe('not_installed')
    expect(result.error.message).toContain(CLI_INSTALL_URL)
  })

  it.each(CODES)('reports a child "error" event with %s as not_installed with the install link', async (code) => {
    spawnMock.mockImplementation(() => failingChild(code))

    const result = await runSf({ class: 'interactive', args: ['org', 'list'], timeoutMs: 1_000 })

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.kind).toBe('not_installed')
    expect(result.error.message).toContain(CLI_INSTALL_URL)
  })
})
