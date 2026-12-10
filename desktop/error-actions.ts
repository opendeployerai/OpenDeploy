/**
 * Startup_Error_Window actions (R7.2-R7.4) and the IPC contract the preload
 * uses to send them to the Desktop_Shell.
 *
 * No Node or Electron imports: the sandboxed preload bundles this file.
 */

export const ERROR_ACTION_CHANNEL = 'opendeploy:error-action'

export const ERROR_ACTIONS = ['retry', 'open-logs', 'quit'] as const
export type ErrorAction = (typeof ERROR_ACTIONS)[number]

export function isErrorAction(value: unknown): value is ErrorAction {
  return typeof value === 'string' && (ERROR_ACTIONS as readonly string[]).includes(value)
}

/** The error page is always a `data:` page the Desktop_Shell generated. */
export const ERROR_PAGE_URL_PREFIX = 'data:text/html'

export interface ErrorActionMessage {
  action: unknown
  /** `event.sender.id`. */
  senderId: number
  /** True when the message came from the sender's main frame. */
  isMainFrame: boolean
  /** URL of the frame that sent the message ('' when unknown). */
  frameUrl: string
}

/**
 * Accepts an action only when it is one of the three known values, and it came
 * from the main frame of the webContents currently showing the error page
 * (`allowedSenderId`, null when no error page is shown), while that frame shows
 * a `data:` page. Everything else is ignored.
 */
export function acceptErrorAction(message: ErrorActionMessage, allowedSenderId: number | null): ErrorAction | null {
  if (allowedSenderId === null || message.senderId !== allowedSenderId) return null
  if (!message.isMainFrame || !message.frameUrl.startsWith(ERROR_PAGE_URL_PREFIX)) return null
  return isErrorAction(message.action) ? message.action : null
}
