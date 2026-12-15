/**
 * Desktop_Shell windows (design section 5).
 *
 * - Splash_Window (R5.1): a small frameless window shown while the
 *   Server_Process starts. Its content is a static `data:` page.
 * - App_Window (R5.5, R6.1, R6.2): shows the Web_App at the Server_Origin.
 *   Navigation isolation and the deny-all permission handler (R6.3-R6.6) come
 *   from `isolation.ts`. It opens with the restored placement from
 *   `window-state.ts` (R6.8, R6.9) and shows the application menu (R6.7).
 *
 * Every window runs web content with Node.js integration off, context
 * isolation on, and the renderer sandbox on.
 */
import path from 'node:path'
import { BrowserWindow, shell, type WebPreferences } from 'electron'
import { denyAllPermissions, isolateNavigation, lockNavigation } from './isolation'
import { compensateBounds, DEFAULT_APP_WINDOW_SIZE, type WindowPlacement } from './window-state'

export const APP_TITLE = 'OpenDeployer'

export function secureWebPreferences(preload?: string): WebPreferences {
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    ...(preload ? { preload } : {}),
  }
}

/**
 * The white rocket mark from `brand/rocket-mark-white.svg`, inlined so the
 * splash page loads nothing (its CSP is `default-src 'none'`).
 */
export const SPLASH_MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 512 512" aria-hidden="true">' +
  '<g transform="translate(21.41 21.41) scale(19.5491)" fill="none" stroke="#ffffff" stroke-width="1.23" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M6.53 14.96Q6.24 14.67 6.53 14.39L7.99 12.93Q8.27 12.64 8.56 12.93L11.07 15.44Q11.36 15.73 11.07 16.01L9.61 17.47Q9.33 17.76 9.04 17.47Z"/>' +
  '<path d="M8.27 12.64C9.13 7.92 14.79 2.53 21.51 1.63Q22.47 1.53 22.37 2.49C21.47 9.21 16.08 14.87 11.36 15.73"/>' +
  '<path d="M10.46 7.53L6.14 7.97Q5.23 8.06 4.75 8.84L3.15 11.46Q2.68 12.24 3.59 12.28L7.95 12.48"/>' +
  '<path d="M16.47 13.54L16.03 17.86Q15.94 18.77 15.16 19.25L12.54 20.85Q11.76 21.32 11.72 20.41L11.52 16.05"/>' +
  '<path d="M5.6 16.46C3.84 16.53 2.16 18.55 1.63 21.82Q1.54 22.46 2.18 22.37C5.45 21.84 7.47 20.16 7.54 18.4"/>' +
  '<circle cx="16.39" cy="7.61" r="1.55"/></g></svg>'

/** Static Splash_Window page. No scripts. */
export function splashHtml(): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<title>${APP_TITLE}</title>`,
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    '<style>',
    'html,body{margin:0;height:100%;font-family:"Segoe UI",system-ui,sans-serif;background:#0f172a;color:#e2e8f0;}',
    'body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;-webkit-app-region:drag;user-select:none;}',
    'h1{margin:0;font-size:22px;font-weight:600;letter-spacing:.2px;}',
    'p{margin:0;font-size:13px;color:#94a3b8;}',
    '.bar{width:160px;height:3px;border-radius:2px;background:#1e293b;overflow:hidden;}',
    '.bar i{display:block;width:40%;height:100%;background:#38bdf8;animation:s 1.2s ease-in-out infinite;}',
    '@keyframes s{0%{transform:translateX(-100%)}100%{transform:translateX(250%)}}',
    '</style></head><body>',
    `${SPLASH_MARK_SVG}<h1>${APP_TITLE}</h1><div class="bar"><i></i></div><p>Starting OpenDeployer\u2026</p>`,
    '</body></html>',
  ].join('')
}

export function dataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

export function createSplashWindow(): BrowserWindow {
  const win = new BrowserWindow({
    title: APP_TITLE,
    width: 360,
    height: 200,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: false,
    backgroundColor: '#0f172a',
    webPreferences: secureWebPreferences(),
  })
  win.once('ready-to-show', () => win.show())
  void win.loadURL(dataUrl(splashHtml()))
  return win
}

export interface AppWindowOptions {
  /** Server_Origin the Web_App is served from. */
  origin: string
  /** Folder holding `preload.cjs` (the built main bundle's folder). */
  mainDir: string
  /** Optional diagnostic sink (the Server_Log) for blocked navigations. */
  note?: (message: string) => void
  /** Restored size, position, and maximized state (R6.8, R6.9); see `initialWindowPlacement`. */
  placement?: WindowPlacement
}

/**
 * The App_Window keeps the OS title bar, window controls, and the application
 * menu bar (R6.7); Electron windows have no address bar or other browser
 * chrome, which is what R6.1 asks for.
 */
export function createAppWindow({ origin, mainDir, note, placement }: AppWindowOptions): BrowserWindow {
  const bounds = placement?.bounds ?? null
  const win = new BrowserWindow({
    title: APP_TITLE,
    ...(bounds ?? DEFAULT_APP_WINDOW_SIZE),
    ...(bounds ? {} : { center: true }),
    minWidth: 800,
    minHeight: 560,
    show: false,
    webPreferences: secureWebPreferences(path.join(mainDir, 'preload.cjs')),
  })
  // With display scaling the size can come out a few pixels off; set it again
  // so the restored size does not drift between launches (`compensateBounds`).
  if (bounds) {
    win.setBounds(bounds)
    const actual = win.getBounds()
    if (actual.width !== bounds.width || actual.height !== bounds.height) win.setBounds(compensateBounds(bounds, actual))
  }
  // Keep "OpenDeployer" as the title instead of the page's <title> (R6.1).
  win.on('page-title-updated', (event) => event.preventDefault())
  // Navigation, new-window, webview, and permission isolation (R6.3-R6.6).
  denyAllPermissions(win.webContents.session)
  isolateNavigation(win.webContents, { origin, openExternal: (url) => shell.openExternal(url), note })
  win.once('ready-to-show', () => {
    // `maximize` also shows the window; the normal bounds stay the restored ones.
    if (placement?.maximized) win.maximize()
    else win.show()
  })
  void win.loadURL(`${origin}/`)
  return win
}

export interface StartupErrorWindowOptions {
  /** Page from `renderErrorPage`. */
  html: string
  /** Folder holding `preload.cjs`; the preload exposes the error actions on `data:` pages. */
  mainDir: string
  note?: (message: string) => void
}

/** Startup_Error_Window (R7.1, R7.2, R7.6): a local page with Retry, Open Logs Folder, and Quit. */
export function createStartupErrorWindow({ html, mainDir, note }: StartupErrorWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    title: APP_TITLE,
    width: 760,
    height: 620,
    minWidth: 520,
    minHeight: 420,
    show: false,
    center: true,
    autoHideMenuBar: true,
    minimizable: true,
    maximizable: true,
    backgroundColor: '#0f172a',
    webPreferences: secureWebPreferences(path.join(mainDir, 'preload.cjs')),
  })
  win.on('page-title-updated', (event) => event.preventDefault())
  denyAllPermissions(win.webContents.session)
  lockNavigation(win.webContents, note)
  win.once('ready-to-show', () => win.show())
  void win.loadURL(dataUrl(html))
  return win
}

/**
 * Replaces the App_Window content with the error page (R7.5). The load is
 * started by the main process, so the App_Window's navigation isolation does
 * not apply to it (see `lockNavigation`).
 */
export function showErrorPageIn(win: BrowserWindow, html: string): void {
  void win.loadURL(dataUrl(html)).catch(() => undefined)
  if (!win.isVisible()) win.show()
}
