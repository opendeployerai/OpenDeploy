/**
 * Desktop_Settings (R6.8, R12.3): the Desktop_App's own JSON settings file,
 * kept in Electron's userData folder (separate from the Local_Database).
 *
 * No Electron import: the caller passes the directory (`app.getPath('userData')`).
 * Parsing is per field: a missing or invalid field falls back to its default,
 * and an unreadable or corrupt file yields the full defaults.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type WindowState = {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}

export type DesktopSettings = {
  autoUpdate: boolean
  skippedVersion: string | null
  windowState: WindowState | null
}

export const SETTINGS_FILE_NAME = 'desktop-settings.json'

export function defaultSettings(): DesktopSettings {
  return { autoUpdate: true, skippedVersion: null, windowState: null }
}

export function settingsPath(dir: string): string {
  return path.join(dir, SETTINGS_FILE_NAME)
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function parseWindowState(v: unknown): WindowState | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const { x, y, width, height, maximized } = o
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null
  if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) return null
  if (typeof maximized !== 'boolean') return null
  return { x, y, width, height, maximized }
}

/** Validates an already-decoded value, defaulting each bad or missing field. */
export function normalizeSettings(value: unknown): DesktopSettings {
  const defaults = defaultSettings()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return defaults
  const o = value as Record<string, unknown>
  return {
    autoUpdate: typeof o.autoUpdate === 'boolean' ? o.autoUpdate : defaults.autoUpdate,
    skippedVersion:
      typeof o.skippedVersion === 'string' && o.skippedVersion.length > 0
        ? o.skippedVersion
        : defaults.skippedVersion,
    windowState: parseWindowState(o.windowState),
  }
}

export function parseSettings(text: string): DesktopSettings {
  try {
    return normalizeSettings(JSON.parse(text))
  } catch {
    return defaultSettings()
  }
}

export function serializeSettings(settings: DesktopSettings): string {
  const s = normalizeSettings(settings)
  return `${JSON.stringify(s, null, 2)}\n`
}

/** Reads Desktop_Settings from `dir`; any read or parse failure gives the defaults. */
export async function loadSettings(dir: string): Promise<DesktopSettings> {
  try {
    return parseSettings(await readFile(settingsPath(dir), 'utf8'))
  } catch {
    return defaultSettings()
  }
}

/** Writes Desktop_Settings to `dir` atomically (temp file, then rename). */
export async function saveSettings(dir: string, settings: DesktopSettings): Promise<void> {
  await mkdir(dir, { recursive: true })
  const target = settingsPath(dir)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(tmp, serializeSettings(settings), 'utf8')
    await rename(tmp, target)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}
