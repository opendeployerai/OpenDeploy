import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type DesktopSettings,
  defaultSettings,
  loadSettings,
  parseSettings,
  saveSettings,
  serializeSettings,
  settingsPath,
} from './settings'

const WINDOW = { x: 10, y: -20, width: 1280, height: 800, maximized: true }

describe('parseSettings', () => {
  it('has automatic update checks on by default (R12.3)', () => {
    expect(defaultSettings()).toEqual({ autoUpdate: true, skippedVersion: null, windowState: null })
  })

  it('returns defaults for corrupt or non-object JSON', () => {
    for (const text of ['', '{', 'null', '[]', '42', '"x"']) {
      expect(parseSettings(text)).toEqual(defaultSettings())
    }
  })

  it('defaults each missing or invalid field independently', () => {
    expect(parseSettings(JSON.stringify({ autoUpdate: false }))).toEqual({
      autoUpdate: false,
      skippedVersion: null,
      windowState: null,
    })
    expect(
      parseSettings(JSON.stringify({ autoUpdate: 'no', skippedVersion: 3, windowState: WINDOW })),
    ).toEqual({ autoUpdate: true, skippedVersion: null, windowState: WINDOW })
  })

  it('rejects malformed window states', () => {
    const bad = [
      { ...WINDOW, width: 0 },
      { ...WINDOW, height: -1 },
      { ...WINDOW, x: 'a' },
      { ...WINDOW, maximized: 1 },
      { x: 1, y: 2, width: 3 },
      [1, 2, 3, 4],
    ]
    for (const windowState of bad) {
      expect(parseSettings(JSON.stringify({ windowState })).windowState).toBeNull()
    }
  })

  it('round-trips through serializeSettings', () => {
    const s: DesktopSettings = { autoUpdate: false, skippedVersion: '1.2.3', windowState: WINDOW }
    expect(parseSettings(serializeSettings(s))).toEqual(s)
  })
})

describe('loadSettings / saveSettings', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-settings-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('returns defaults when the file does not exist', async () => {
    expect(await loadSettings(path.join(dir, 'missing'))).toEqual(defaultSettings())
  })

  it('returns defaults when the file is corrupt', async () => {
    await writeFile(settingsPath(dir), 'not json{', 'utf8')
    expect(await loadSettings(dir)).toEqual(defaultSettings())
  })

  it('saves (creating the directory) and loads back, leaving no temp files', async () => {
    const nested = path.join(dir, 'a', 'b')
    const s: DesktopSettings = { autoUpdate: false, skippedVersion: '2.0.0', windowState: WINDOW }
    await saveSettings(nested, s)
    expect(await loadSettings(nested)).toEqual(s)

    const next: DesktopSettings = { ...s, windowState: null }
    await saveSettings(nested, next)
    expect(await loadSettings(nested)).toEqual(next)
    expect(await readdir(nested)).toEqual(['desktop-settings.json'])
  })
})
