// Unit tests for the Update_Checker (R12.1, R12.2, R12.6-R12.14) with a fake
// electron-updater, dialogs, settings, and timer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createUpdateChecker,
  htmlToPlainText,
  isVerificationError,
  openUpdaterLog,
  releaseNotesText,
  UP_TO_DATE_MESSAGE,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATER_LOG_FILE,
  type MessageSpec,
  type ProgressInfoLike,
  type UpdateInfoLike,
  type UpdaterLike,
} from './updater'

class FakeUpdater implements UpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  allowPrerelease = true
  latest: UpdateInfoLike | Error = { version: '1.0.0' }
  downloadError: Error | null = null
  checks = 0
  downloads = 0
  installs: Array<[boolean | undefined, boolean | undefined]> = []
  calls: string[]
  progressListener: ((info: ProgressInfoLike) => void) | null = null
  constructor(calls: string[]) {
    this.calls = calls
  }
  async checkForUpdates() {
    this.checks += 1
    if (this.latest instanceof Error) throw this.latest
    return { updateInfo: this.latest }
  }
  async downloadUpdate() {
    this.downloads += 1
    this.progressListener?.({ percent: 50, transferred: 5, total: 10 })
    if (this.downloadError) throw this.downloadError
    this.progressListener?.({ percent: 100, transferred: 10, total: 10 })
    return []
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.calls.push('quitAndInstall')
    this.installs.push([isSilent, isForceRunAfter])
  }
  on(_event: 'download-progress', listener: (info: ProgressInfoLike) => void) {
    this.progressListener = listener
    return this
  }
}

/** Answers each dialog by button label; unanswered dialogs click the cancel button. */
function setup(options: { current?: string; packaged?: boolean; autoUpdate?: boolean; skipped?: string | null } = {}) {
  const calls: string[] = []
  const updater = new FakeUpdater(calls)
  let stored = { autoUpdate: options.autoUpdate ?? true, skippedVersion: options.skipped ?? null }
  const shown: MessageSpec[] = []
  const answers: string[] = []
  const progress: number[] = []
  const opened: string[] = []
  const logs: string[] = []
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
  const checker = createUpdateChecker({
    updater: options.packaged === false ? null : updater,
    currentVersion: options.current ?? '0.9.0',
    settings: {
      get: () => stored,
      update: async (patch) => {
        stored = { ...stored, ...patch }
      },
    },
    ui: {
      showMessage: async (spec) => {
        shown.push(spec)
        const answer = answers.shift()
        return answer === undefined ? spec.cancelId : spec.buttons.indexOf(answer)
      },
      openExternal: (url) => opened.push(url),
      setProgress: (fraction) => progress.push(fraction),
    },
    log: (message) => logs.push(message),
    setInterval: (callback, ms) => {
      const timer = { callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearInterval: (handle) => {
      ;(handle as { cleared: boolean }).cleared = true
    },
    quitThen: async (install) => {
      calls.push('stopServer')
      install()
    },
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  return { checker, updater, calls, shown, answers, progress, opened, logs, timers, settle, settings: () => stored }
}

describe('Update_Checker configuration', () => {
  it('turns off auto download and install-on-quit, and follows prereleases only from a prerelease install', () => {
    expect(setup({ current: '1.0.0' }).updater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false })
    expect(setup({ current: '1.1.0-beta.1' }).updater.allowPrerelease).toBe(true)
  })
})

describe('automatic checks (R12.1, R12.2)', () => {
  it('checks when the App_Window first opens and every 24 hours, once per start', async () => {
    const t = setup()
    t.checker.start()
    t.checker.start()
    await t.settle()
    expect(t.updater.checks).toBe(1)
    expect(t.timers).toHaveLength(1)
    expect(t.timers[0].ms).toBe(UPDATE_CHECK_INTERVAL_MS)
    t.timers[0].callback()
    await t.settle()
    expect(t.updater.checks).toBe(2)
    t.checker.dispose()
    expect(t.timers[0].cleared).toBe(true)
  })

  it('does not check while automatic checks are off', async () => {
    const t = setup({ autoUpdate: false })
    t.checker.start()
    t.timers[0].callback()
    await t.settle()
    expect(t.updater.checks).toBe(0)
  })

  it('never checks in unpackaged builds', async () => {
    const t = setup({ packaged: false })
    t.checker.start()
    await t.settle()
    expect(t.updater.checks).toBe(0)
    expect(t.timers).toHaveLength(0)
  })

  it('shows nothing when there is no newer version, the version is skipped, or it is a prerelease', async () => {
    for (const [latest, skipped] of [['0.9.0', null], ['1.0.0', '1.0.0'], ['1.0.0-rc.1', null]] as const) {
      const t = setup({ skipped })
      t.updater.latest = { version: latest }
      expect(await t.checker.check({ manual: false })).toBe('up-to-date')
      expect(t.shown).toEqual([])
    }
  })

  it('only logs a failed automatic check (R12.13)', async () => {
    const t = setup()
    t.updater.latest = new Error('net::ERR_INTERNET_DISCONNECTED')
    expect(await t.checker.check({ manual: false })).toBe('failed')
    expect(t.shown).toEqual([])
    expect(t.logs.some((line) => line.includes('net::ERR_INTERNET_DISCONNECTED'))).toBe(true)
  })
})

describe('offer dialog (R12.6, R12.11)', () => {
  it('shows the version, plain-text notes, a release notes link, and the three actions', async () => {
    const t = setup()
    t.updater.latest = { version: '1.0.0', releaseNotes: '<h2>Fixes</h2><ul><li>Faster &amp; safer</li></ul>' }
    expect(await t.checker.check({ manual: false })).toBe('later')
    const [offer] = t.shown
    expect(offer.message).toBe('OpenDeployer 1.0.0 is available.')
    expect(offer.detail).toContain('Fixes\n\n\u2022 Faster & safer')
    expect(offer.detail).not.toMatch(/<|&amp;/)
    expect(offer.detail).toContain('https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.0.0')
    expect(offer.buttons.slice(0, 3)).toEqual(['Download and Install', 'Later', 'Skip This Version'])
    expect(offer.buttons[offer.cancelId]).toBe('Later')
  })

  it('opens the release notes and asks again', async () => {
    const t = setup()
    t.answers.push('View Release Notes', 'Later')
    expect(await t.checker.check({ manual: false })).toBe('later')
    expect(t.opened).toEqual(['https://github.com/opendeployerai/OpenDeploy/releases/tag/v1.0.0'])
    expect(t.shown).toHaveLength(2)
  })

  it('Skip This Version stores the version and hides it from automatic checks only', async () => {
    const t = setup()
    t.answers.push('Skip This Version')
    expect(await t.checker.check({ manual: false })).toBe('skipped')
    expect(t.settings().skippedVersion).toBe('1.0.0')
    expect(await t.checker.check({ manual: false })).toBe('up-to-date')
    expect(t.shown).toHaveLength(1)
    // R12.12: the menu check includes skipped versions.
    expect(await t.checker.check({ manual: true })).toBe('later')
    expect(t.shown[1].message).toBe('OpenDeployer 1.0.0 is available.')
  })
})

describe('download and install (R12.7-R12.10)', () => {
  it('downloads with progress, then Restart and Update stops the server before running the installer', async () => {
    const t = setup()
    t.answers.push('Download and Install', 'Restart and Update')
    expect(await t.checker.check({ manual: false })).toBe('installing')
    expect(t.progress).toEqual([0, 0.5, 1, -1])
    expect(t.logs.filter((line) => line.startsWith('Downloaded '))).toHaveLength(3)
    expect(t.shown[1].buttons).toEqual(['Restart and Update', 'Later'])
    expect(t.calls).toEqual(['stopServer', 'quitAndInstall'])
    expect(t.updater.installs).toEqual([[false, true]])
  })

  it('Later keeps the download; the menu check offers Restart and Update again', async () => {
    const t = setup()
    t.answers.push('Download and Install', 'Later')
    expect(await t.checker.check({ manual: false })).toBe('downloaded')
    expect(t.calls).toEqual([])
    expect(await t.checker.check({ manual: false })).toBe('downloaded')
    t.answers.push('Restart and Update')
    expect(await t.checker.check({ manual: true })).toBe('installing')
    expect(t.updater.downloads).toBe(1)
    expect(t.calls).toEqual(['stopServer', 'quitAndInstall'])
  })

  it('reports a failed hash check as an update that could not be verified (R12.9)', async () => {
    const t = setup()
    t.updater.downloadError = Object.assign(new Error('sha512 checksum mismatch, expected abc'), { code: 'ERR_CHECKSUM_MISMATCH' })
    t.answers.push('Download and Install')
    expect(await t.checker.check({ manual: false })).toBe('download-failed')
    expect(t.shown[1].message).toBe('The update could not be verified.')
    expect(t.progress.at(-1)).toBe(-1)
    expect(t.calls).toEqual([])
  })

  it('reports other download failures', async () => {
    const t = setup()
    t.updater.downloadError = new Error('socket hang up')
    t.answers.push('Download and Install')
    expect(await t.checker.check({ manual: false })).toBe('download-failed')
    expect(t.shown[1].message).toBe('OpenDeployer 1.0.0 could not be downloaded.')
    expect(t.shown[1].detail).toBe('socket hang up')
  })
})

describe('manual checks (R12.12, R12.14)', () => {
  it('says OpenDeployer is up to date when nothing is newer', async () => {
    const t = setup({ current: '1.0.0' })
    expect(await t.checker.check({ manual: true })).toBe('up-to-date')
    expect(t.shown[0].message).toBe(UP_TO_DATE_MESSAGE)
  })

  it('shows a failed check', async () => {
    const t = setup()
    t.updater.latest = new Error('HttpError: 503')
    expect(await t.checker.check({ manual: true })).toBe('failed')
    expect(t.shown[0].message).toBe('The update check failed.')
    expect(t.shown[0].detail).toContain('HttpError: 503')
  })

  it('explains that unpackaged builds do not check', async () => {
    const t = setup({ packaged: false })
    expect(await t.checker.check({ manual: true })).toBe('unavailable')
    expect(t.shown[0].message).toBe('Updates are checked in installed builds of OpenDeployer.')
    expect(t.shown[0].detail).toBe('You are running OpenDeployer 0.9.0.')
  })

  it('does not start a second check while one is open', async () => {
    const t = setup()
    const first = t.checker.check({ manual: false })
    expect(await t.checker.check({ manual: true })).toBe('busy')
    expect(t.shown.map((s) => s.message)).toContain('An update is already being checked or downloaded.')
    await first
    expect(t.updater.checks).toBe(1)
  })
})

describe('helpers', () => {
  it('converts HTML release notes to plain text', () => {
    expect(htmlToPlainText('<p>Line one<br>line &lt;two&gt;</p><script>x()</script><p>&#8212; end</p>')).toBe(
      'Line one\nline <two>\n\u2014 end',
    )
  })

  it('joins per-version notes and shortens long notes', () => {
    expect(releaseNotesText([{ version: '1.0.0', note: '<p>A</p>' }, { version: '0.9.1', note: null }])).toBe('1.0.0\nA')
    expect(releaseNotesText('x'.repeat(50), 10)).toBe(`${'x'.repeat(9)}\u2026`)
    expect(releaseNotesText(null)).toBe('')
  })

  it('recognizes verification errors', () => {
    expect(isVerificationError(Object.assign(new Error('x'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' }))).toBe(true)
    expect(isVerificationError(new Error('sha512 checksum mismatch'))).toBe(true)
    expect(isVerificationError(new Error('ENOTFOUND'))).toBe(false)
  })

  it('appends to desktop-updater.log in the log folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-updater-log-'))
    try {
      const log = openUpdaterLog(path.join(dir, 'logs'), () => new Date('2026-01-02T03:04:05.000Z'))
      log.note('first')
      log.note('second')
      expect(log.path).toBe(path.join(dir, 'logs', UPDATER_LOG_FILE))
      expect(fs.readFileSync(log.path, 'utf8')).toBe(
        '[updater 2026-01-02T03:04:05.000Z] first\n[updater 2026-01-02T03:04:05.000Z] second\n',
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
