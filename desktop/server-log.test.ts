import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  openServerLog,
  ROTATED_SERVER_LOG_FILE,
  rotateServerLog,
  SERVER_LOG_FILE,
  SERVER_LOG_MAX_BYTES,
  shouldRotateServerLog,
} from './server-log'

describe('shouldRotateServerLog', () => {
  it('rotates only a log larger than 5 MB', () => {
    expect(SERVER_LOG_MAX_BYTES).toBe(5 * 1024 * 1024)
    expect(shouldRotateServerLog(null)).toBe(false)
    expect(shouldRotateServerLog(0)).toBe(false)
    expect(shouldRotateServerLog(SERVER_LOG_MAX_BYTES)).toBe(false)
    expect(shouldRotateServerLog(SERVER_LOG_MAX_BYTES + 1)).toBe(true)
  })
})

describe('rotateServerLog / openServerLog', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-server-log-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('creates the log folder and does nothing when there is no log yet', () => {
    const logDir = path.join(dir, 'logs')
    expect(rotateServerLog(logDir)).toBe(false)
    expect(fs.existsSync(logDir)).toBe(true)
    expect(fs.readdirSync(logDir)).toEqual([])
  })

  it('keeps a log at or under the limit', () => {
    fs.writeFileSync(path.join(dir, SERVER_LOG_FILE), 'x'.repeat(100))
    expect(rotateServerLog(dir, 100)).toBe(false)
    expect(fs.readFileSync(path.join(dir, SERVER_LOG_FILE), 'utf8')).toHaveLength(100)
  })

  it('renames an oversized log to desktop-server.1.log, replacing an older copy', () => {
    fs.writeFileSync(path.join(dir, ROTATED_SERVER_LOG_FILE), 'older copy')
    fs.writeFileSync(path.join(dir, SERVER_LOG_FILE), Buffer.alloc(SERVER_LOG_MAX_BYTES + 1, 'a'))
    expect(rotateServerLog(dir)).toBe(true)
    expect(fs.existsSync(path.join(dir, SERVER_LOG_FILE))).toBe(false)
    expect(fs.statSync(path.join(dir, ROTATED_SERVER_LOG_FILE)).size).toBe(SERVER_LOG_MAX_BYTES + 1)
  })

  it('appends server output and timestamped shell notes', async () => {
    fs.writeFileSync(path.join(dir, SERVER_LOG_FILE), 'earlier\n')
    const log = openServerLog(dir, () => new Date('2026-01-02T03:04:05.000Z'))
    log.note('starting')
    log.write('stdout', 'out line\n')
    log.write('stderr', 'err line\n')
    await log.close()
    log.write('stdout', 'after close\n')
    expect(fs.readFileSync(log.path, 'utf8')).toBe(
      'earlier\n[desktop 2026-01-02T03:04:05.000Z] starting\nout line\nerr line\n',
    )
  })
})
