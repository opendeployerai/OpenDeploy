/**
 * Desktop_Shell application menu (R6.7, R12.15; design section 5).
 *
 * Pure: `buildMenuTemplate` returns the template for
 * `Menu.buildFromTemplate`, so tests need no Electron runtime. Reload and the
 * zoom items use Electron roles (they act on the focused window); the rest
 * call the injected actions.
 */
import type { MenuItemConstructorOptions } from 'electron'

export interface MenuActions {
  /** Starts a manual update check (R12.12). */
  checkForUpdates: (options: { manual: true }) => void
  /** Called with the new value when the auto-update item is toggled (R12.15). */
  setAutoUpdate: (enabled: boolean) => void
  openLogsFolder: () => void
  showAbout: () => void
  quit: () => void
}

export interface MenuTemplateInput {
  /** Current Desktop_Settings `autoUpdate` value (checkbox state). */
  autoUpdate: boolean
  actions: MenuActions
}

export const AUTO_UPDATE_MENU_ID = 'auto-update'

export function buildMenuTemplate({ autoUpdate, actions }: MenuTemplateInput): MenuItemConstructorOptions[] {
  return [
    {
      label: '&File',
      submenu: [
        { label: 'Open Logs Folder', click: () => actions.openLogsFolder() },
        { type: 'separator' },
        { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => actions.quit() },
      ],
    },
    {
      label: '&View',
      submenu: [
        { label: 'Reload', role: 'reload' },
        { type: 'separator' },
        { label: 'Zoom In', role: 'zoomIn' },
        { label: 'Zoom Out', role: 'zoomOut' },
        { label: 'Reset Zoom', role: 'resetZoom' },
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: 'Check for Updates\u2026', click: () => actions.checkForUpdates({ manual: true }) },
        {
          id: AUTO_UPDATE_MENU_ID,
          label: 'Check for Updates Automatically',
          type: 'checkbox',
          checked: autoUpdate,
          // Electron flips `checked` before calling `click`.
          click: (item) => actions.setAutoUpdate(item.checked),
        },
        { type: 'separator' },
        { label: 'About OpenDeployer', click: () => actions.showAbout() },
      ],
    },
  ]
}

/** Text of the About OpenDeployer dialog. */
export function aboutDetail(input: { version: string; electron: string; chrome: string; node: string }): string {
  return [
    `Version ${input.version}`,
    '',
    `Electron ${input.electron}`,
    `Chromium ${input.chrome}`,
    `Node.js ${input.node}`,
  ].join('\n')
}
