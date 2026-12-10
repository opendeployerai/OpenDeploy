/**
 * App_Window size, position, and maximized state (R6.8, R6.9).
 *
 * - `initialWindowPlacement` (pure) turns the saved `windowState` into the
 *   bounds a new App_Window opens with, moved onto the primary display by
 *   `fitBounds` when it is outside every connected display.
 * - `trackWindowState` records the window's normal bounds and maximized flag
 *   on move/resize/maximize (debounced) and right away on close.
 * - `createSettingsStore` keeps Desktop_Settings in memory and writes changes
 *   one at a time, so a later write can never be overtaken by an earlier one.
 */
import { fitBounds, type DisplayInfo, type Rect } from '../lib/desktop/bounds'
import { saveSettings, type DesktopSettings, type WindowState } from '../lib/desktop/settings'

export const DEFAULT_APP_WINDOW_SIZE = { width: 1280, height: 820 } as const
export const SAVE_DEBOUNCE_MS = 500

export type WindowPlacement = {
  /** Bounds to open with; `null` means the default size, centered by the OS. */
  bounds: Rect | null
  maximized: boolean
}

export function initialWindowPlacement(saved: WindowState | null, displays: readonly DisplayInfo[]): WindowPlacement {
  if (saved === null) return { bounds: null, maximized: false }
  const { x, y, width, height } = saved
  return { bounds: fitBounds({ x, y, width, height }, displays), maximized: saved.maximized }
}

/**
 * With fractional display scaling on Windows, Electron can size a window a
 * pixel or so larger than asked (rounding when converting to device pixels),
 * so a restored size would grow on every launch. Given the size that came out,
 * returns the bounds to set so it lands on `want`.
 */
export function compensateBounds(want: Rect, actual: Rect): Rect {
  return {
    x: want.x,
    y: want.y,
    width: Math.max(1, want.width - (actual.width - want.width)),
    height: Math.max(1, want.height - (actual.height - want.height)),
  }
}

export interface SettingsStore {
  get(): DesktopSettings
  /** Applies `patch` now and queues a write. Resolves once that write is done (never rejects). */
  update(patch: Partial<DesktopSettings>): Promise<void>
  /** Resolves once every queued write has finished. */
  flush(): Promise<void>
}

export function createSettingsStore(
  dir: string,
  initial: DesktopSettings,
  onError: (error: unknown) => void = () => {},
): SettingsStore {
  let current: DesktopSettings = { ...initial }
  let queue: Promise<void> = Promise.resolve()
  return {
    get: () => current,
    update(patch) {
      current = { ...current, ...patch }
      const snapshot = current
      queue = queue.then(() => saveSettings(dir, snapshot)).catch(onError)
      return queue
    },
    flush: () => queue,
  }
}

/** The parts of a BrowserWindow the tracker uses. */
export interface TrackedWindow {
  on(event: 'move' | 'resize' | 'maximize' | 'unmaximize' | 'close', listener: () => void): unknown
  isDestroyed(): boolean
  isMaximized(): boolean
  isMinimized(): boolean
  isVisible(): boolean
  getNormalBounds(): Rect
}

export interface WindowStateTracker {
  /** Records the current state now (cancels a pending debounced save). */
  saveNow(): void
}

export function readWindowState(win: TrackedWindow): WindowState {
  const { x, y, width, height } = win.getNormalBounds()
  return { x, y, width, height, maximized: win.isMaximized() }
}

export function trackWindowState(
  win: TrackedWindow,
  save: (state: WindowState) => void,
  debounceMs = SAVE_DEBOUNCE_MS,
): WindowStateTracker {
  let timer: ReturnType<typeof setTimeout> | null = null
  const saveNow = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    // A minimized window keeps its last recorded state. A window not shown yet
    // has not had its restored maximized state applied, so it is skipped too.
    if (win.isDestroyed() || win.isMinimized() || !win.isVisible()) return
    save(readWindowState(win))
  }
  const schedule = () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(saveNow, debounceMs)
  }
  for (const event of ['move', 'resize', 'maximize', 'unmaximize'] as const) win.on(event, schedule)
  win.on('close', saveNow)
  return { saveNow }
}
