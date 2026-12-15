// Application menu template (R6.7, R12.15) and the reported version.
import type { MenuItem, MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { aboutDetail, AUTO_UPDATE_MENU_ID, buildMenuTemplate, type MenuActions } from './menu'
import { openDeployVersion } from './version'

function makeActions() {
  return {
    checkForUpdates: vi.fn(),
    setAutoUpdate: vi.fn(),
    openLogsFolder: vi.fn(),
    showAbout: vi.fn(),
    quit: vi.fn(),
  } satisfies MenuActions
}

function items(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((top) => (Array.isArray(top.submenu) ? top.submenu : []))
}

function byLabel(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions {
  const item = items(template).find((i) => i.label === label)
  if (!item) throw new Error(`no menu item "${label}"`)
  return item
}

function click(item: MenuItemConstructorOptions, menuItem: Partial<MenuItem> = {}): void {
  // Electron passes (menuItem, window, event); the template only reads menuItem.
  ;(item.click as (m: MenuItem) => void)(menuItem as MenuItem)
}

describe('buildMenuTemplate', () => {
  it('has every item R6.7 requires and the auto-update toggle (R12.15)', () => {
    const labels = items(buildMenuTemplate({ autoUpdate: true, actions: makeActions() })).map((i) => i.label)
    expect(labels).toEqual(
      expect.arrayContaining([
        'Reload',
        'Zoom In',
        'Zoom Out',
        'Reset Zoom',
        'Check for Updates\u2026',
        'Check for Updates Automatically',
        'Open Logs Folder',
        'About OpenDeployer',
        'Quit',
      ]),
    )
  })

  it('uses Electron roles for reload and zoom', () => {
    const t = buildMenuTemplate({ autoUpdate: true, actions: makeActions() })
    expect(byLabel(t, 'Reload').role).toBe('reload')
    expect(byLabel(t, 'Zoom In').role).toBe('zoomIn')
    expect(byLabel(t, 'Zoom Out').role).toBe('zoomOut')
    expect(byLabel(t, 'Reset Zoom').role).toBe('resetZoom')
  })

  it.each([true, false])('reflects autoUpdate=%s in the checkbox', (autoUpdate) => {
    const toggle = items(buildMenuTemplate({ autoUpdate, actions: makeActions() })).find((i) => i.id === AUTO_UPDATE_MENU_ID)
    expect(toggle).toMatchObject({ type: 'checkbox', checked: autoUpdate })
  })

  it('routes clicks to the injected actions', () => {
    const actions = makeActions()
    const t = buildMenuTemplate({ autoUpdate: true, actions })
    click(byLabel(t, 'Check for Updates\u2026'))
    expect(actions.checkForUpdates).toHaveBeenCalledWith({ manual: true })
    click(byLabel(t, 'Check for Updates Automatically'), { checked: false })
    expect(actions.setAutoUpdate).toHaveBeenCalledWith(false)
    click(byLabel(t, 'Open Logs Folder'))
    expect(actions.openLogsFolder).toHaveBeenCalledOnce()
    click(byLabel(t, 'About OpenDeployer'))
    expect(actions.showAbout).toHaveBeenCalledOnce()
    click(byLabel(t, 'Quit'))
    expect(actions.quit).toHaveBeenCalledOnce()
  })
})

describe('aboutDetail', () => {
  it('names the OpenDeployer version and the runtime versions', () => {
    const text = aboutDetail({ version: '0.1.0', electron: '45.6.2', chrome: '140.0', node: '22.20.0' })
    expect(text).toContain('Version 0.1.0')
    expect(text).toContain('Electron 45.6.2')
    expect(text).toContain('Node.js 22.20.0')
  })
})

describe('openDeployVersion', () => {
  it('uses the build version when unpackaged and the app version when packaged', () => {
    expect(openDeployVersion({ isPackaged: false, appVersion: '45.6.2', buildVersion: '0.1.0' })).toBe('0.1.0')
    expect(openDeployVersion({ isPackaged: true, appVersion: '1.2.3', buildVersion: '0.1.0' })).toBe('1.2.3')
    expect(openDeployVersion({ isPackaged: false, appVersion: '45.6.2', buildVersion: null })).toBe('45.6.2')
  })
})
