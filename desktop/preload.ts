/**
 * Preload for the App_Window and the Startup_Error_Window (design section 5).
 * The renderer runs with `contextIsolation: true` and `sandbox: true`, so this
 * script may only use `contextBridge`/`ipcRenderer` from Electron. It exposes
 * one frozen object and no Node or general IPC access.
 *
 * `errorAction` exists only on `data:` pages, which only the Desktop_Shell can
 * load (web content cannot navigate to them, R6.5). It sends one of the three
 * Startup_Error_Window actions (R7.2) on a single channel; the main process
 * also checks the action, the sender, and the frame before acting.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { ERROR_ACTION_CHANNEL, isErrorAction, type ErrorAction } from './error-actions'

export type OpenDeployDesktopApi = {
  readonly isDesktop: true
  /** Startup_Error_Window only. */
  readonly errorAction?: (action: ErrorAction) => void
}

const onErrorPage = window.location.protocol === 'data:'

const api: OpenDeployDesktopApi = Object.freeze(
  onErrorPage
    ? {
        isDesktop: true as const,
        errorAction: (action: ErrorAction) => {
          if (isErrorAction(action)) ipcRenderer.send(ERROR_ACTION_CHANNEL, action)
        },
      }
    : { isDesktop: true as const },
)

contextBridge.exposeInMainWorld('opendeployDesktop', api)
