/**
 * Desktop_Shell: the Electron main process (design section 5).
 *
 * Server lifecycle (task 13.2):
 * - Single instance (R8.1): a second launch focuses the existing window and
 *   starts nothing.
 * - On start: rotate the Server_Log (R5.11), show the Splash_Window (R5.1),
 *   start the Server_Process with the Bundled_Node (R5.2-R5.4, R5.7-R5.10, see
 *   `server-lifecycle.ts`), and on Ready replace the splash with the
 *   App_Window at the Server_Origin (R5.5). The supervisor stops the server
 *   after 120 s without Ready (`DESKTOP_START_TIMEOUT_MS`, R5.6).
 * - Quitting (R8.2, R8.6): closing the last window or Quit asks for
 *   confirmation while a deployment is `queued`/`running`, then stops the
 *   Server_Process and exits.
 *
 * Startup errors (task 13.4, R7):
 * - A failed start (exit before Ready, or the 120 s timeout) closes the splash
 *   and shows the Startup_Error_Window (R7.1, R7.2, R7.6).
 * - An exit while Ready that the shell did not request replaces the App_Window
 *   content with the same page (R7.5).
 * - The page's buttons reach `handleErrorAction` over one IPC channel, checked
 *   by `acceptErrorAction`. Retry closes the error page, shows the splash, and
 *   starts a new Server_Process (R7.3); on Ready a new App_Window opens. Open
 *   Logs Folder shows the Server_Log in the file explorer (R7.4). Quit quits.
 *
 * Menu and window state (task 13.5):
 * - The application menu (`menu.ts`) has Reload, Zoom In/Out, Reset Zoom,
 *   Check for Updates, Open Logs Folder, About OpenDeployer, and Quit (R6.7),
 *   plus a toggle that saves `autoUpdate` in Desktop_Settings (R12.15).
 *
 * Updates (task 14.3, R12): `updater.ts` wraps electron-updater. Automatic
 * checks start when the first App_Window shows (not in the automation modes
 * below, and never unpackaged); Check for Updates runs a manual check.
 * Restart and Update quits through `requestQuit`, which stops the
 * Server_Process, and then runs `autoUpdater.quitAndInstall` instead of exiting.
 * - Desktop_Settings live in `app.getPath('userData')`. The App_Window opens
 *   with the saved size, position, and maximized state (R6.8), moved onto the
 *   primary display when off-screen (R6.9), and changes are saved as they
 *   happen and before quitting (`window-state.ts`).
 * - Unpackaged, the reported version is the root `package.json` version
 *   (`version.ts`), not Electron's.
 *
 * Isolation and permissions (13.3) are applied in `createAppWindow` from `isolation.ts`.
 *
 * Built by `pnpm build:desktop-main` into `dist/desktop/main.cjs`.
 * - `OPENDEPLOY_DESKTOP_SMOKE=1` prints the resolved paths as one JSON line and
 *   quits, for a quick launch check.
 * - `OPENDEPLOY_DESKTOP_QUIT_AFTER_READY=1` runs the full lifecycle, prints a
 *   JSON line when the App_Window has loaded, then quits through the normal
 *   quit path and prints a second JSON line once the server has stopped. A
 *   failed start or load exits with code 1 (unless the next variable is set).
 * - `OPENDEPLOY_DESKTOP_ERROR_ACTION=retry|open-logs|quit` is for automated
 *   checks of the error page: JSON lines are printed when an App_Window loads
 *   and when the error page is shown, and the first error page shown clicks
 *   that button (later ones click Quit, so a failing Retry cannot loop).
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell, type MessageBoxOptions } from 'electron'
import { autoUpdater } from 'electron-updater'
import { QUIT_CONFIRMATION_MESSAGE } from '../lib/desktop/quit'
import { createUpdateChecker, openUpdaterLog, type UpdateChecker } from './updater'
import { loadSettings } from '../lib/desktop/settings'
import { aboutDetail, buildMenuTemplate } from './menu'
import { openDeployVersion } from './version'
import { createSettingsStore, initialWindowPlacement, trackWindowState, type SettingsStore, type WindowStateTracker } from './window-state'
import { createServerSupervisor, nodeSupervisorDeps, type SupervisorSnapshot } from '../lib/desktop/supervisor'
import { acceptErrorAction, ERROR_ACTION_CHANNEL, isErrorAction, type ErrorAction } from './error-actions'
import { renderErrorPage } from './error-page'
import { resolveDesktopPaths, type DesktopPaths } from './paths'
import { deploymentsNeedQuitConfirmation } from './quit-check'
import { createServerLifecycle, describeFailure, DESKTOP_START_TIMEOUT_MS, type ServerLifecycle } from './server-lifecycle'
import { openServerLog, rotateServerLog, type ServerLogWriter } from './server-log'
import { createAppWindow, createSplashWindow, createStartupErrorWindow, showErrorPageIn } from './windows'

export const SMOKE_ENV = 'OPENDEPLOY_DESKTOP_SMOKE'
export const QUIT_AFTER_READY_ENV = 'OPENDEPLOY_DESKTOP_QUIT_AFTER_READY'
export const ERROR_ACTION_ENV = 'OPENDEPLOY_DESKTOP_ERROR_ACTION'

app.setName('OpenDeploy')

function resolvePaths(): DesktopPaths {
  return resolveDesktopPaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataDir: app.getPath('userData'),
    mainDir: __dirname,
    platform: process.platform,
    env: process.env,
  })
}

/** OpenDeployer's version, also when unpackaged (see `version.ts`). */
function appVersion(): string {
  return openDeployVersion({ isPackaged: app.isPackaged, appVersion: app.getVersion() })
}

function printLine(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function showMessageBox(parent: BrowserWindow | null, options: MessageBoxOptions) {
  return parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
}

function runSmoke(): void {
  void app.whenReady().then(() => {
    printLine({ ready: true, packaged: app.isPackaged, ...resolvePaths() })
    app.quit()
  })
}

function runShell(): void {
  const quitAfterReady = process.env[QUIT_AFTER_READY_ENV] === '1'
  const autoErrorActionEnv = process.env[ERROR_ACTION_ENV]
  const autoErrorAction: ErrorAction | null = isErrorAction(autoErrorActionEnv) ? autoErrorActionEnv : null
  let errorPagesShown = 0

  // Set in `whenReady`, before any window or quit path can use them.
  let log!: ServerLogWriter
  let lifecycle!: ServerLifecycle
  let paths!: DesktopPaths
  let settings!: SettingsStore
  let updates!: UpdateChecker
  let splash: BrowserWindow | null = null
  let appWindow: BrowserWindow | null = null
  let appWindowState: WindowStateTracker | null = null
  /** Separate Startup_Error_Window (after a failed start). */
  let errorWindow: BrowserWindow | null = null
  /** The window currently showing the error page: `errorWindow` or the App_Window (R7.5). */
  let errorView: { window: BrowserWindow; contentsId: number } | null = null
  let retrying = false
  /** `approved` once the server is stopped and the app may really exit. */
  let quitState: 'running' | 'quitting' | 'approved' = 'running'

  const note = (message: string) => log.note(message)

  function focusExisting(): void {
    const win = [appWindow, errorWindow, splash, ...BrowserWindow.getAllWindows()].find((w) => w && !w.isDestroyed())
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  /** Closing a window by the user goes through the quit flow (R8.2, R8.6). */
  function guardClose(win: BrowserWindow): void {
    win.on('close', (event) => {
      if (quitState === 'approved') return
      event.preventDefault()
      void requestQuit()
    })
  }

  function closeSplash(): void {
    // `destroy` skips the 'close' guard, which would start a quit.
    if (splash && !splash.isDestroyed()) splash.destroy()
    splash = null
  }

  function showSplash(): void {
    if (splash && !splash.isDestroyed()) return
    splash = createSplashWindow()
    guardClose(splash)
  }

  function openAppWindow(origin: string): void {
    // Restore the last size, position, and maximized state (R6.8), moved onto
    // the primary display when off every display (R6.9).
    const displays = screen.getAllDisplays()
    const primaryId = screen.getPrimaryDisplay().id
    const placement = initialWindowPlacement(
      settings.get().windowState,
      displays.map((d) => ({ workArea: d.workArea, primary: d.id === primaryId })),
    )
    const win = createAppWindow({ origin, mainDir: __dirname, note, placement })
    appWindow = win
    guardClose(win)
    const tracker = trackWindowState(win, (windowState) => void settings.update({ windowState }))
    appWindowState = tracker
    win.once('ready-to-show', closeSplash)
    // First App_Window open starts the automatic update checks (R12.1, R12.2); later opens do nothing.
    if (!quitAfterReady && !autoErrorAction) win.once('ready-to-show', () => updates.start())
    win.on('closed', () => {
      if (appWindow === win) appWindow = null
      if (appWindowState === tracker) appWindowState = null
    })
    if (autoErrorAction) {
      win.webContents.once('did-finish-load', () => {
        printLine({ event: 'app-loaded', origin, pid: lifecycle.getState().pid })
      })
    }
    if (quitAfterReady) {
      // Report once the page has loaded and the window is shown (with its restored state applied).
      const loaded = new Promise<void>((resolve) => win.webContents.once('did-finish-load', () => resolve()))
      const shown = new Promise<void>((resolve) => (win.isVisible() ? resolve() : win.once('show', () => resolve())))
      void Promise.all([loaded, shown]).then(() => {
        if (win.isDestroyed()) return
        printLine({
          event: 'ready',
          origin,
          pid: lifecycle.getState().pid,
          url: win.webContents.getURL(),
          version: appVersion(),
          restored: placement,
          bounds: win.getNormalBounds(),
          maximized: win.isMaximized(),
          menu: Menu.getApplicationMenu()?.items.map((item) => item.submenu?.items.map((sub) => sub.label).filter(Boolean)) ?? null,
        })
        void requestQuit()
      })
      win.webContents.once('did-fail-load', (_event, code, description) => {
        printLine({ event: 'load-failed', origin, code, description })
        void requestQuit(1)
      })
    }
  }

  async function startServer(): Promise<void> {
    showSplash()
    const outcome = await lifecycle.start()
    if (quitState !== 'running') return
    if (outcome.ok) openAppWindow(outcome.origin)
    else if (outcome.snapshot.phase === 'failed') await onStartupFailure(outcome.snapshot, outcome.tail)
  }

  function errorPageHtml(heading: string, snapshot: SupervisorSnapshot, tail: string[]): string {
    return renderErrorPage({
      heading,
      message: describeFailure(snapshot),
      tail,
      version: appVersion(),
      logPath: log.path,
    })
  }

  /** Automation only: report the error page and click a button through the real page and IPC path. */
  function watchErrorPage(win: BrowserWindow, where: 'startup-window' | 'app-window', snapshot: SupervisorSnapshot, tail: string[]): void {
    if (!autoErrorAction) return
    win.webContents.once('did-finish-load', () => {
      errorPagesShown += 1
      const action = errorPagesShown === 1 ? autoErrorAction : 'quit'
      printLine({
        event: 'error-shown',
        where,
        count: errorPagesShown,
        failure: snapshot.failure,
        exitCode: snapshot.exitCode,
        tailLines: tail.length,
        url: win.webContents.getURL().slice(0, 15),
        clicking: action,
      })
      const click = `document.querySelector('button[data-action="${action}"]').click()`
      win.webContents.executeJavaScript(click).catch((error: unknown) => {
        printLine({ event: 'error-click-failed', message: error instanceof Error ? error.message : String(error) })
      })
    })
  }

  /** Shows the Startup_Error_Window in place of the splash (R7.1, R7.2, R7.6). */
  function showStartupErrorWindow(heading: string, snapshot: SupervisorSnapshot, tail: string[]): void {
    if (errorWindow && !errorWindow.isDestroyed()) errorWindow.destroy()
    const win = createStartupErrorWindow({ html: errorPageHtml(heading, snapshot, tail), mainDir: __dirname, note })
    errorWindow = win
    errorView = { window: win, contentsId: win.webContents.id }
    guardClose(win)
    win.once('ready-to-show', closeSplash)
    win.on('closed', () => {
      if (errorWindow === win) errorWindow = null
      if (errorView?.window === win) errorView = null
    })
    watchErrorPage(win, 'startup-window', snapshot, tail)
  }

  /** The server did not become Ready: it exited during startup, or the 120 s timeout stopped it (R7.1). */
  async function onStartupFailure(snapshot: SupervisorSnapshot, tail: string[]): Promise<void> {
    note(`Showing the Startup_Error_Window: ${describeFailure(snapshot)}`)
    if (quitAfterReady && !autoErrorAction) {
      printLine({ event: 'startup-failed', failure: snapshot.failure, exitCode: snapshot.exitCode, tail })
      return requestQuit(1)
    }
    showStartupErrorWindow('OpenDeployer could not start', snapshot, tail)
  }

  /** The server exited while Ready and the shell did not ask it to (R7.5). */
  async function onUnexpectedExit(snapshot: SupervisorSnapshot, tail: string[]): Promise<void> {
    if (quitState !== 'running') return
    note(`Server_Process exited unexpectedly: ${describeFailure(snapshot)}`)
    if (quitAfterReady && !autoErrorAction) {
      printLine({ event: 'unexpected-exit', exitCode: snapshot.exitCode, tail })
      return requestQuit(1)
    }
    const win = appWindow
    if (!win || win.isDestroyed()) {
      showStartupErrorWindow('OpenDeployer stopped', snapshot, tail)
      return
    }
    errorView = { window: win, contentsId: win.webContents.id }
    watchErrorPage(win, 'app-window', snapshot, tail)
    showErrorPageIn(win, errorPageHtml('OpenDeployer stopped', snapshot, tail))
  }

  /** Runs one accepted Startup_Error_Window action (R7.2-R7.4). */
  async function handleErrorAction(action: ErrorAction): Promise<void> {
    if (autoErrorAction) printLine({ event: 'error-action', action })
    note(`Error page action: ${action}.`)
    if (action === 'open-logs') {
      // Opens the Server_Log's folder in the file explorer with the log selected (R7.4).
      shell.showItemInFolder(log.path)
      return
    }
    if (action === 'quit') return requestQuit()
    if (retrying || quitState !== 'running') return
    retrying = true
    try {
      // Close the error page (R7.3). The splash keeps a window open meanwhile.
      const view = errorView
      errorView = null
      showSplash()
      if (view && !view.window.isDestroyed()) {
        if (view.window === appWindow) appWindow = null
        if (view.window === errorWindow) errorWindow = null
        view.window.destroy()
      }
      // A new Server_Process as in Requirement 5; on Ready a new App_Window loads the app.
      await startServer()
    } finally {
      retrying = false
    }
  }

  ipcMain.on(ERROR_ACTION_CHANNEL, (event, action: unknown) => {
    const view = errorView && !errorView.window.isDestroyed() ? errorView : null
    const frame = event.senderFrame
    const accepted = acceptErrorAction(
      {
        action,
        senderId: event.sender.id,
        isMainFrame: frame !== null && frame === event.sender.mainFrame,
        frameUrl: frame?.url ?? '',
      },
      view?.contentsId ?? null,
    )
    if (accepted === null) {
      note('Ignored an error page action from an unexpected sender or with an unknown value.')
      return
    }
    void handleErrorAction(accepted)
  })

  /**
   * Confirms when a deployment is in flight (R8.6), stops the server (R8.2-R8.4), and exits.
   * With `finalize`, that runs instead of `app.quit()` once the server has stopped (Restart and Update, R12.10).
   */
  async function requestQuit(exitCode = 0, finalize?: () => void): Promise<void> {
    if (quitState !== 'running') return
    quitState = 'quitting'
    try {
      const origin = lifecycle.origin()
      if (exitCode === 0 && !quitAfterReady && origin !== null && (await deploymentsNeedQuitConfirmation(origin))) {
        const { response } = await showMessageBox(appWindow, {
          type: 'warning',
          title: 'Quit OpenDeployer?',
          message: 'Quit OpenDeployer while a deployment is in progress?',
          detail: QUIT_CONFIRMATION_MESSAGE,
          buttons: ['Quit', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        })
        if (response !== 0) {
          quitState = 'running'
          return
        }
      }
      note('Quit requested; stopping the Server_Process.')
      // Record the App_Window state before the windows are hidden (R6.8).
      appWindowState?.saveNow()
      for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.hide()
      const final = await lifecycle.stop()
      if (quitAfterReady || autoErrorAction) printLine({ event: 'stopped', phase: final.phase, exitCode: final.exitCode, pid: final.pid })
    } catch (error) {
      note(`Error while quitting: ${error instanceof Error ? error.message : String(error)}`)
    }
    quitState = 'approved'
    updates.dispose()
    await settings.flush()
    await log.close()
    if (exitCode !== 0) {
      app.exit(exitCode)
      return
    }
    if (finalize) {
      try {
        finalize()
      } catch {
        // Logged by the Update_Checker; fall through to a normal quit.
      }
      // `quitAndInstall` quits on its own once the installer has started. If
      // it could not start one, quit anyway: the server is already stopped.
      setTimeout(() => app.quit(), 5000)
      return
    }
    app.quit()
  }

  function focusedOrAppWindow(): BrowserWindow | null {
    const win = BrowserWindow.getFocusedWindow() ?? appWindow ?? errorWindow
    return win && !win.isDestroyed() ? win : null
  }

  /** Manual update check from the menu (R12.12, R12.14). */
  function checkForUpdates(options: { manual: true }): void {
    void updates.check(options)
  }

  /** The Update_Checker with Electron's dialogs, taskbar progress, and electron-updater (packaged only). */
  function createUpdates(): UpdateChecker {
    const updaterLog = openUpdaterLog(paths.logDir)
    const updater = app.isPackaged ? autoUpdater : null
    if (updater) {
      // electron-updater's own messages (including SHA-512 results) go to desktop-updater.log too.
      const write = (level: string) => (message?: unknown) => updaterLog.note(`electron-updater ${level}: ${String(message)}`)
      updater.logger = { info: write('info'), warn: write('warn'), error: write('error') }
    }
    return createUpdateChecker({
      updater,
      currentVersion: appVersion(),
      settings,
      log: (message) => updaterLog.note(message),
      ui: {
        showMessage: (spec) =>
          showMessageBox(focusedOrAppWindow(), { ...spec, noLink: true }).then((result) => result.response),
        openExternal: (url) => {
          shell.openExternal(url).catch((error: unknown) => {
            updaterLog.note(`Could not open ${url}: ${error instanceof Error ? error.message : String(error)}`)
          })
        },
        setProgress: (fraction) => {
          if (appWindow && !appWindow.isDestroyed()) appWindow.setProgressBar(fraction)
        },
      },
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
      quitThen: (install) => requestQuit(0, install),
    })
  }

  function showAbout(): void {
    void showMessageBox(focusedOrAppWindow(), {
      type: 'info',
      title: 'About OpenDeployer',
      message: 'OpenDeployer',
      detail: aboutDetail({
        version: appVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      }),
      buttons: ['OK'],
      noLink: true,
    })
  }

  /** Application menu (R6.7) with the automatic update toggle (R12.15). */
  function installMenu(): void {
    const template = buildMenuTemplate({
      autoUpdate: settings.get().autoUpdate,
      actions: {
        checkForUpdates,
        setAutoUpdate: (autoUpdate) => {
          note(`Automatic update checks turned ${autoUpdate ? 'on' : 'off'}.`)
          void settings.update({ autoUpdate })
        },
        openLogsFolder: () => {
          void shell.openPath(paths.logDir).then((error) => {
            if (error) note(`Could not open the logs folder: ${error}`)
          })
        },
        showAbout,
        quit: () => void requestQuit(),
      },
    })
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }

  app.on('second-instance', focusExisting)

  app.on('before-quit', (event) => {
    // Before `whenReady` there is no server to stop.
    if (quitState === 'approved' || lifecycle === undefined) return
    event.preventDefault()
    void requestQuit()
  })

  // Windows are guarded, so this only fires when a window was destroyed.
  app.on('window-all-closed', () => {
    if (quitState === 'running' && !splash && !appWindow && !errorWindow) void requestQuit()
  })

  void app.whenReady().then(async () => {
    paths = resolvePaths()
    const userDataDir = app.getPath('userData')
    settings = createSettingsStore(userDataDir, await loadSettings(userDataDir), (error) => {
      log?.note(`Could not save Desktop_Settings: ${error instanceof Error ? error.message : String(error)}`)
    })
    try {
      rotateServerLog(paths.logDir)
    } catch {
      // A log that cannot be rotated must not stop the app; it is appended to.
    }
    log = openServerLog(paths.logDir)
    note(`OpenDeployer ${appVersion()} starting.`)
    updates = createUpdates()
    installMenu()
    lifecycle = createServerLifecycle({
      supervisor: createServerSupervisor(nodeSupervisorDeps({ startTimeoutMs: DESKTOP_START_TIMEOUT_MS })),
      nodePath: paths.nodePath,
      serverEntry: paths.serverEntry,
      serverDir: paths.serverDir,
      env: process.env,
      onOutput: (stream, chunk) => log.write(stream, chunk),
      note,
    })
    lifecycle.onUnexpectedExit((snapshot, tail) => void onUnexpectedExit(snapshot, tail))
    void startServer()
  })
}

if (process.env[SMOKE_ENV] === '1') {
  runSmoke()
} else if (!app.requestSingleInstanceLock()) {
  // Another Desktop_App instance owns the server; it focuses its window (R8.1).
  app.quit()
} else {
  runShell()
}
