/**
 * App_Window navigation and permission isolation (R6.3-R6.6, design section 5).
 *
 * - In-page navigation and redirects stay in the App_Window only when the
 *   target origin is the Server_Origin (R6.3). Other `http:`/`https:` URLs open
 *   in the default browser and the App_Window keeps its page (R6.4). Anything
 *   else is blocked (R6.5).
 * - New windows are never created: `window.open` and `target="_blank"` links
 *   are routed the same way, except that an in-app URL is loaded in the
 *   App_Window itself.
 * - `<webview>` tags are never attached.
 * - Every permission request and permission check is denied (R6.6).
 *
 * The wiring takes structural types so tests drive it with plain fakes; the
 * real `WebContents`, `Session`, and `shell.openExternal` satisfy them.
 */
import { classifyNavigation, type NavigationKind } from '../lib/desktop/navigation'

export interface PreventableEvent {
  preventDefault(): void
}

export interface IsolatedWebContents {
  on(event: 'will-navigate', listener: (event: PreventableEvent, url: string) => void): unknown
  on(event: 'will-redirect', listener: (event: PreventableEvent, url: string) => void): unknown
  on(event: 'will-attach-webview', listener: (event: PreventableEvent) => void): unknown
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  loadURL(url: string): Promise<void>
}

export interface PermissionSession {
  setPermissionRequestHandler(
    handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null,
  ): void
  setPermissionCheckHandler(handler: ((webContents: unknown, permission: string) => boolean) | null): void
}

export interface IsolationOptions {
  /** Server_Origin the Web_App is served from. */
  origin: string
  /** Opens a URL in the default browser (`shell.openExternal`). */
  openExternal: (url: string) => Promise<void>
  /** Optional diagnostic sink for blocked or failed navigations. */
  note?: (message: string) => void
}

/**
 * Applies the navigation policy to one URL. Returns the decision; for
 * 'external' the URL has been handed to the default browser.
 */
export function routeNavigation(url: string, options: IsolationOptions): NavigationKind {
  const kind = classifyNavigation(url, options.origin)
  if (kind === 'external') {
    options.openExternal(url).catch((error: unknown) => {
      options.note?.(`Could not open ${url} in the browser: ${error instanceof Error ? error.message : String(error)}`)
    })
  } else if (kind === 'block') {
    options.note?.(`Blocked navigation to ${url}.`)
  }
  return kind
}

export function isolateNavigation(contents: IsolatedWebContents, options: IsolationOptions): void {
  const guard = (event: PreventableEvent, url: string) => {
    if (routeNavigation(url, options) !== 'in-app') event.preventDefault()
  }
  contents.on('will-navigate', guard)
  contents.on('will-redirect', guard)
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    if (routeNavigation(url, options) === 'in-app') {
      contents.loadURL(url).catch(() => undefined)
    }
    return { action: 'deny' }
  })
}

/**
 * Isolation for the Startup_Error_Window (R7.2): its page is a static `data:`
 * page with no links, so web content may not navigate, redirect, open windows,
 * or attach webviews at all.
 *
 * The Desktop_Shell shows the error page with `webContents.loadURL`, also in
 * the App_Window after an unexpected exit (R7.5). Electron does not emit
 * `will-navigate` for navigations started by the main process, so that load
 * passes, while a navigation started by web content to `data:`/`file:` is
 * still blocked by `isolateNavigation` (R6.5).
 */
export function lockNavigation(contents: IsolatedWebContents, note?: (message: string) => void): void {
  const block = (event: PreventableEvent, url: string) => {
    event.preventDefault()
    note?.(`Blocked navigation from the error page to ${url}.`)
  }
  contents.on('will-navigate', block)
  contents.on('will-redirect', block)
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

export function denyAllPermissions(session: PermissionSession): void {
  session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
}
