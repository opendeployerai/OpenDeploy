/**
 * Bug condition exploration (compare-retrieve-errors, task 1.2).
 *
 * A synchronous spawn failure other than ENOENT/EACCES, such as ENAMETOOLONG
 * from an over-long command line, must be reported as a command failure, not
 * as a missing CLI with an install hint.
 *
 * Bugfix: 1.3, 2.3
 */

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

describe('Feature: compare-retrieve-errors, exploration 1.2: synchronous spawn errors', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })

  it('reports a synchronous ENAMETOOLONG as command_failed without the install hint', async () => {
    spawnMock.mockImplementation(() => {
      const error = new Error('spawn ENAMETOOLONG') as NodeJS.ErrnoException
      error.code = 'ENAMETOOLONG'
      throw error
    })

    const result = await runSf({ class: 'interactive', args: ['project', 'retrieve', 'start'], timeoutMs: 1_000 })

    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.kind).toBe('command_failed')
    expect(result.error.message).not.toContain(CLI_INSTALL_URL)
  })
})
