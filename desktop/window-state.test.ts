// App_Window placement restore and state saving (R6.8, R6.9).
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Rect } from '../lib/desktop/bounds'
import { defaultSettings, loadSettings } from '../lib/desktop/settings'
import { compensateBounds, createSettingsStore, initialWindowPlacement, trackWindowState, type TrackedWindow } from './window-state'

const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, primary: true }
const second = { workArea: { x: 1920, y: 0, width: 1280, height: 1000 } }

describe('initialWindowPlacement', () => {
  it('uses the default size when nothing was saved', () => {
    expect(initialWindowPlacement(null, [primary])).toEqual({ bounds: null, maximized: false })
  })

  it('keeps on-screen bounds and the maximized flag (R6.8)', () => {
    const saved = { x: 2000, y: 50, width: 1000, height: 700, maximized: true }
    expect(initialWindowPlacement(saved, [primary, second])).toEqual({
      bounds: { x: 2000, y: 50, width: 1000, height: 700 },
      maximized: true,
    })
  })

  it('centers off-screen bounds on the primary display (R6.9)', () => {
    const saved = { x: -50000, y: 300, width: 1000, height: 700, maximized: false }
    expect(initialWindowPlacement(saved, [second, primary])).toEqual({
      bounds: { x: 460, y: 170, width: 1000, height: 700 },
      maximized: false,
    })
  })
})

describe('compensateBounds', () => {
  it('shrinks the request by the overshoot and keeps the position', () => {
    const want = { x: 213, y: 99, width: 1288, height: 828 }
    expect(compensateBounds(want, { ...want, width: 1289, height: 829 })).toEqual({ ...want, width: 1287, height: 827 })
    expect(compensateBounds(want, want)).toEqual(want)
  })
})

describe('createSettingsStore', () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = null
  })

  it('writes updates in order so the last one wins', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-settings-'))
    const store = createSettingsStore(dir, defaultSettings())
    void store.update({ windowState: { x: 1, y: 2, width: 300, height: 400, maximized: false } })
    void store.update({ autoUpdate: false })
    void store.update({ windowState: { x: 5, y: 6, width: 900, height: 600, maximized: true } })
    await store.flush()
    expect(await loadSettings(dir)).toEqual({
      autoUpdate: false,
      skippedVersion: null,
      windowState: { x: 5, y: 6, width: 900, height: 600, maximized: true },
    })
    expect(store.get().autoUpdate).toBe(false)
  })
})

class FakeWindow extends EventEmitter implements TrackedWindow {
  bounds: Rect = { x: 10, y: 20, width: 1000, height: 700 }
  maximized = false
  minimized = false
  isDestroyed = () => false
  isMaximized = () => this.maximized
  isMinimized = () => this.minimized
  isVisible = () => this.visible
  visible = true
  getNormalBounds = () => this.bounds
}

describe('trackWindowState', () => {
  afterEach(() => vi.useRealTimers())

  it('debounces move/resize and saves immediately on close', () => {
    vi.useFakeTimers()
    const win = new FakeWindow()
    const save = vi.fn()
    trackWindowState(win, save, 500)
    win.emit('move')
    win.bounds = { x: 30, y: 40, width: 1100, height: 750 }
    win.emit('resize')
    expect(save).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    expect(save).toHaveBeenCalledOnce()
    expect(save).toHaveBeenLastCalledWith({ x: 30, y: 40, width: 1100, height: 750, maximized: false })

    win.maximized = true
    win.emit('maximize')
    win.emit('close')
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith({ x: 30, y: 40, width: 1100, height: 750, maximized: true })
    vi.advanceTimersByTime(1000)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it.each(['minimized', 'not shown yet'])('keeps the last state while %s', (kind) => {
    vi.useFakeTimers()
    const win = new FakeWindow()
    const save = vi.fn()
    trackWindowState(win, save, 500)
    if (kind === 'minimized') win.minimized = true
    else win.visible = false
    win.emit('close')
    expect(save).not.toHaveBeenCalled()
  })
})
