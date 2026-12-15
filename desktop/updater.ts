/**
 * Update_Checker (R12; design section 7).
 *
 * Wraps electron-updater's `autoUpdater` with the GitHub provider. The feed
 * (owner `opendeployerai`, repo `OpenDeployer`) comes from the `app-update.yml` that
 * electron-builder writes into packaged builds from its `publish` config, so
 * nothing here names the feed.
 *
 * - Automatic checks (R12.1, R12.2): `start()` runs once, when the App_Window
 *   first opens, and checks right away and then every 24 hours. Each check
 *   first reads `autoUpdate` from Desktop_Settings, so the menu toggle
 *   (R12.15) applies without a restart. Unpackaged builds never check.
 * - The offer (R12.4-R12.6, R12.11, R12.12) is decided by `shouldOffer`.
 *   Automatic checks honor the skipped version; manual checks ignore it and
 *   say "OpenDeployer is up to date" when there is nothing newer. With a stable
 *   installed version `allowPrerelease` is false, so the GitHub provider reads
 *   the latest published, non-draft, non-prerelease release.
 * - Download and Install (R12.7) downloads in the background and shows
 *   progress on the App_Window's taskbar button, logging every 10%.
 * - SHA-512 (R12.8, R12.9): electron-updater checks every download against the
 *   `sha512` in the release's `latest.yml` (`AppUpdater.executeDownload` passes
 *   it to the HTTP executor, which fails with `ERR_CHECKSUM_MISMATCH`) and
 *   deletes the temp file on any failure before the installer could run. That
 *   check is left on; this module only turns the failure into a "could not be
 *   verified" message.
 * - Restart and Update (R12.10) goes through the shell's normal quit path,
 *   which stops the Server_Process (R8), and only then calls `quitAndInstall`.
 * - Failures (R12.13, R12.14) are written to `desktop-updater.log` in the
 *   Server_Log folder. Automatic check failures show nothing; manual ones show
 *   a message.
 *
 * Everything Electron-specific is injected, so tests drive it with fakes.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { DesktopSettings } from '../lib/desktop/settings'
import { parseSemver, shouldOffer } from '../lib/desktop/update-decision'

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const UPDATER_LOG_FILE = 'desktop-updater.log'
export const RELEASES_URL = 'https://github.com/opendeployerai/OpenDeploy/releases'
export const UP_TO_DATE_MESSAGE = 'OpenDeployer is up to date'
/** Longest release notes text shown in the offer dialog. */
export const MAX_NOTES_CHARS = 1500

export type ReleaseNotes = string | ReadonlyArray<{ readonly version: string; readonly note: string | null }> | null

/** The parts of electron-updater's `UpdateInfo` used here. */
export interface UpdateInfoLike {
  version: string
  releaseName?: string | null
  releaseNotes?: ReleaseNotes
}

/** The parts of electron-updater's `ProgressInfo` used here. */
export interface ProgressInfoLike {
  percent: number
  transferred: number
  total: number
}

/** The subset of electron-updater's `autoUpdater` this module uses. */
export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  checkForUpdates(): Promise<{ updateInfo: UpdateInfoLike } | null>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: 'download-progress', listener: (info: ProgressInfoLike) => void): unknown
}

/** A message box; `showMessage` resolves with the index of the clicked button. */
export interface MessageSpec {
  type: 'info' | 'warning' | 'error'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

export interface UpdateUi {
  showMessage(spec: MessageSpec): Promise<number>
  openExternal(url: string): void
  /** 0..1 shows progress; -1 removes it (Electron's `setProgressBar`). */
  setProgress(fraction: number): void
}

export interface UpdateCheckerDeps {
  /** electron-updater's `autoUpdater`, or null in unpackaged builds. */
  updater: UpdaterLike | null
  currentVersion: string
  settings: {
    get(): Pick<DesktopSettings, 'autoUpdate' | 'skippedVersion'>
    update(patch: Partial<DesktopSettings>): Promise<void>
  }
  ui: UpdateUi
  /** Appends a line to `desktop-updater.log`. */
  log: (message: string) => void
  setInterval: (callback: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
  /**
   * Quits through the shell's normal quit path (stopping the Server_Process)
   * and then calls `install` instead of exiting. Resolves without calling it
   * when the user cancels the quit.
   */
  quitThen: (install: () => void) => Promise<void>
}

export type CheckOutcome =
  | 'unavailable'
  | 'disabled'
  | 'busy'
  | 'failed'
  | 'up-to-date'
  | 'later'
  | 'skipped'
  | 'download-failed'
  | 'downloaded'
  | 'installing'

export interface UpdateChecker {
  /** Call when the App_Window first opens; later calls do nothing. */
  start(): void
  /** One check. `manual` is true for the Check for Updates menu item. */
  check(options: { manual: boolean }): Promise<CheckOutcome>
  /** Stops the 24 h timer. */
  dispose(): void
}

const OFFER_BUTTONS = ['Download and Install', 'Later', 'Skip This Version', 'View Release Notes'] as const
const OFFER_DOWNLOAD = 0
const OFFER_SKIP = 2
const OFFER_NOTES = 3
const RESTART_BUTTONS = ['Restart and Update', 'Later'] as const

export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseSemver(version)
  return parsed !== null && parsed.prerelease.length > 0
}

export function releaseNotesUrl(version: string): string {
  return `${RELEASES_URL}/tag/v${version.replace(/^v/, '')}`
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/** Turns GitHub's HTML release notes into plain text for a message box. */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li\b[^>]*>/gi, '\n\u2022 ')
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|ul|ol|pre|blockquote|tr)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      const lower = name.toLowerCase()
      if (lower in ENTITIES) return ENTITIES[lower]
      if (lower.startsWith('#x')) return safeCodePoint(Number.parseInt(lower.slice(2), 16), whole)
      if (lower.startsWith('#')) return safeCodePoint(Number.parseInt(lower.slice(1), 10), whole)
      return whole
    })
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function safeCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback
}

/** Plain-text release notes, shortened to `maxChars`. */
export function releaseNotesText(notes: ReleaseNotes | undefined, maxChars: number = MAX_NOTES_CHARS): string {
  if (notes === null || notes === undefined) return ''
  const text =
    typeof notes === 'string'
      ? htmlToPlainText(notes)
      : notes
          .map((entry) => {
            const body = entry.note ? htmlToPlainText(entry.note) : ''
            return body ? `${entry.version}\n${body}` : ''
          })
          .filter(Boolean)
          .join('\n\n')
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}\u2026` : text
}

export function offerMessage(input: { current: string; info: UpdateInfoLike }): MessageSpec {
  const { version } = input.info
  const notes = releaseNotesText(input.info.releaseNotes)
  const detail = [
    `You have OpenDeployer ${input.current}.`,
    ...(notes ? ['', notes] : []),
    '',
    `Release notes: ${releaseNotesUrl(version)}`,
  ].join('\n')
  return {
    type: 'info',
    title: 'Update Available',
    message: `OpenDeployer ${version} is available.`,
    detail,
    buttons: [...OFFER_BUTTONS],
    defaultId: OFFER_DOWNLOAD,
    cancelId: 1,
  }
}

export function restartMessage(version: string): MessageSpec {
  return {
    type: 'info',
    title: 'Update Ready',
    message: `OpenDeployer ${version} is ready to install.`,
    detail: 'Restart and Update stops the OpenDeployer server, installs the update, and opens OpenDeployer again.',
    buttons: [...RESTART_BUTTONS],
    defaultId: 0,
    cancelId: 1,
  }
}

function okMessage(type: MessageSpec['type'], title: string, message: string, detail: string): MessageSpec {
  return { type, title, message, detail, buttons: ['OK'], defaultId: 0, cancelId: 0 }
}

export function upToDateMessage(current: string): MessageSpec {
  return okMessage('info', 'Check for Updates', UP_TO_DATE_MESSAGE, `You have the latest version, ${current}.`)
}

export function unpackagedMessage(current: string): MessageSpec {
  return okMessage('info', 'Check for Updates', 'Updates are checked in installed builds of OpenDeployer.', `You are running OpenDeployer ${current}.`)
}

export function busyMessage(): MessageSpec {
  return okMessage('info', 'Check for Updates', 'An update is already being checked or downloaded.', 'Try again in a moment.')
}

export function checkFailedMessage(reason: string): MessageSpec {
  return okMessage('error', 'Check for Updates', 'The update check failed.', `${reason}\n\nCheck your internet connection and try again.`)
}

export function verifyFailedMessage(version: string): MessageSpec {
  return okMessage(
    'error',
    'Update Failed',
    'The update could not be verified.',
    `The downloaded installer for OpenDeployer ${version} did not match its published SHA-512 hash, so it was deleted and not run.`,
  )
}

export function downloadFailedMessage(version: string, reason: string): MessageSpec {
  return okMessage('error', 'Update Failed', `OpenDeployer ${version} could not be downloaded.`, reason)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True for electron-updater's hash (`ERR_CHECKSUM_MISMATCH`) and signature failures. */
export function isVerificationError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  if (code === 'ERR_CHECKSUM_MISMATCH' || code === 'ERR_UPDATER_INVALID_SIGNATURE') return true
  return /checksum mismatch/i.test(errorText(error))
}

export function createUpdateChecker(deps: UpdateCheckerDeps): UpdateChecker {
  const { updater, currentVersion, settings, ui, log } = deps
  let started = false
  let timer: unknown = null
  let busy = false
  /** Version downloaded and waiting for Restart and Update. */
  let downloaded: string | null = null
  let loggedStep = -1

  if (updater) {
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    // A stable install only follows stable releases (R12.5).
    updater.allowPrerelease = isPrereleaseVersion(currentVersion)
    updater.on('download-progress', (info) => {
      const percent = Math.min(100, Math.max(0, Number.isFinite(info.percent) ? info.percent : 0))
      ui.setProgress(percent / 100)
      const step = Math.floor(percent / 10)
      if (step > loggedStep) {
        loggedStep = step
        log(`Downloaded ${Math.round(percent)}% (${info.transferred} of ${info.total} bytes).`)
      }
    })
  }

  async function promptRestart(version: string): Promise<CheckOutcome> {
    const choice = await ui.showMessage(restartMessage(version))
    if (choice !== 0) {
      log(`Restart and Update postponed for ${version}.`)
      return 'downloaded'
    }
    log(`Restart and Update chosen for ${version}; stopping the server first.`)
    await deps.quitThen(() => {
      log(`Server stopped; running the installer for ${version}.`)
      updater?.quitAndInstall(false, true)
    })
    return 'installing'
  }

  async function download(u: UpdaterLike, version: string): Promise<CheckOutcome> {
    log(`Downloading OpenDeployer ${version}.`)
    loggedStep = -1
    ui.setProgress(0)
    try {
      await u.downloadUpdate()
    } catch (error) {
      ui.setProgress(-1)
      const verify = isVerificationError(error)
      log(`Download of ${version} failed${verify ? ' verification' : ''}: ${errorText(error)}`)
      await ui.showMessage(verify ? verifyFailedMessage(version) : downloadFailedMessage(version, errorText(error)))
      return 'download-failed'
    }
    ui.setProgress(-1)
    downloaded = version
    log(`Downloaded and verified OpenDeployer ${version}.`)
    return promptRestart(version)
  }

  async function offer(u: UpdaterLike, info: UpdateInfoLike): Promise<CheckOutcome> {
    const spec = offerMessage({ current: currentVersion, info })
    for (;;) {
      const choice = await ui.showMessage(spec)
      if (choice === OFFER_NOTES) {
        ui.openExternal(releaseNotesUrl(info.version))
        continue
      }
      if (choice === OFFER_DOWNLOAD) return download(u, info.version)
      if (choice === OFFER_SKIP) {
        log(`Skipping version ${info.version}.`)
        await settings.update({ skippedVersion: info.version })
        return 'skipped'
      }
      log(`Update to ${info.version} postponed.`)
      return 'later'
    }
  }

  async function check({ manual }: { manual: boolean }): Promise<CheckOutcome> {
    const kind = manual ? 'manual' : 'automatic'
    if (!updater) {
      if (manual) await ui.showMessage(unpackagedMessage(currentVersion))
      return 'unavailable'
    }
    if (downloaded !== null) {
      return manual ? promptRestart(downloaded) : 'downloaded'
    }
    if (busy) {
      if (manual) await ui.showMessage(busyMessage())
      return 'busy'
    }
    busy = true
    try {
      log(`Checking for updates (${kind}); installed version ${currentVersion}.`)
      let info: UpdateInfoLike | null
      try {
        info = (await updater.checkForUpdates())?.updateInfo ?? null
      } catch (error) {
        log(`Update check failed (${kind}): ${errorText(error)}`)
        if (manual) await ui.showMessage(checkFailedMessage(errorText(error)))
        return 'failed'
      }
      const candidate = info?.version ?? null
      const offered =
        info !== null &&
        candidate !== null &&
        shouldOffer({
          current: currentVersion,
          candidate,
          isPrerelease: isPrereleaseVersion(candidate),
          skipped: settings.get().skippedVersion,
          manual,
        })
      if (!offered || info === null) {
        log(`No update to offer (${kind}); latest is ${candidate ?? 'unknown'}.`)
        if (manual) await ui.showMessage(upToDateMessage(currentVersion))
        return 'up-to-date'
      }
      log(`Offering OpenDeployer ${info.version}.`)
      return await offer(updater, info)
    } finally {
      busy = false
    }
  }

  function automatic(): void {
    if (!settings.get().autoUpdate) {
      log('Automatic update check skipped: turned off in Desktop_Settings.')
      return
    }
    void check({ manual: false })
  }

  return {
    start() {
      if (started) return
      started = true
      if (!updater) {
        log('Automatic update checks are skipped in unpackaged builds.')
        return
      }
      timer = deps.setInterval(automatic, UPDATE_CHECK_INTERVAL_MS)
      automatic()
    },
    check,
    dispose() {
      if (timer !== null) deps.clearInterval(timer)
      timer = null
    },
  }
}

/** Appends timestamped lines to `<logDir>/desktop-updater.log` (R12.13). Never throws. */
export function openUpdaterLog(logDir: string, now: () => Date = () => new Date()): { path: string; note(message: string): void } {
  const file = path.join(logDir, UPDATER_LOG_FILE)
  return {
    path: file,
    note(message) {
      try {
        fs.mkdirSync(logDir, { recursive: true })
        fs.appendFileSync(file, `[updater ${now().toISOString()}] ${message}\n`, 'utf8')
      } catch {
        // A failing log must never take the Desktop_Shell down.
      }
    },
  }
}
