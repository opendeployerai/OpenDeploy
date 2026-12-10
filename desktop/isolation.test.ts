// App_Window isolation wiring (R6.3-R6.6), driven with plain fakes for the
// Electron webContents, session, and shell.openExternal.
import { describe, expect, it } from 'vitest'
import {
  denyAllPermissions,
  isolateNavigation,
  lockNavigation,
  type IsolatedWebContents,
  type PermissionSession,
} from './isolation'

const ORIGIN = 'http://127.0.0.1:41234'

type Listener = (event: { preventDefault(): void }, url?: string) => void

function fakeContents() {
  const listeners = new Map<string, Listener>()
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | null = null
  const loaded: string[] = []
  const contents: IsolatedWebContents = {
    on: ((name: string, listener: Listener) => {
      listeners.set(name, listener)
      return contents
    }) as IsolatedWebContents['on'],
    setWindowOpenHandler: (handler) => {
      openHandler = handler
    },
    loadURL: async (url) => {
      loaded.push(url)
    },
  }
  const fire = (name: string, url?: string) => {
    let prevented = false
    listeners.get(name)!({ preventDefault: () => (prevented = true) }, url)
    return prevented
  }
  return { contents, fire, open: (url: string) => openHandler!({ url }), loaded }
}

function setup() {
  const fake = fakeContents()
  const opened: string[] = []
  const notes: string[] = []
  isolateNavigation(fake.contents, {
    origin: ORIGIN,
    openExternal: async (url) => {
      opened.push(url)
    },
    note: (m) => notes.push(m),
  })
  return { ...fake, opened, notes }
}

describe('isolateNavigation', () => {
  it.each(['will-navigate', 'will-redirect'])('%s loads Server_Origin URLs in place (R6.3)', (name) => {
    const s = setup()
    expect(s.fire(name, `${ORIGIN}/projects?x=1`)).toBe(false)
    expect(s.opened).toEqual([])
  })

  it.each(['will-navigate', 'will-redirect'])('%s sends other http(s) origins to the browser (R6.4)', (name) => {
    const s = setup()
    expect(s.fire(name, 'https://help.salesforce.com/s/')).toBe(true)
    expect(s.fire(name, 'http://127.0.0.1:9999/')).toBe(true)
    expect(s.opened).toEqual(['https://help.salesforce.com/s/', 'http://127.0.0.1:9999/'])
  })

  it.each(['will-navigate', 'will-redirect'])('%s blocks other schemes without opening them (R6.5)', (name) => {
    const s = setup()
    for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ms-settings:privacy', 'not a url']) {
      expect(s.fire(name, url)).toBe(true)
    }
    expect(s.opened).toEqual([])
    expect(s.notes).toHaveLength(4)
  })

  it('never creates new windows and routes window.open targets', () => {
    const s = setup()
    expect(s.open('https://github.com/')).toEqual({ action: 'deny' })
    expect(s.open('file:///etc/passwd')).toEqual({ action: 'deny' })
    expect(s.open(`${ORIGIN}/deployments`)).toEqual({ action: 'deny' })
    expect(s.opened).toEqual(['https://github.com/'])
    expect(s.loaded).toEqual([`${ORIGIN}/deployments`])
  })

  it('refuses to attach <webview> tags', () => {
    expect(setup().fire('will-attach-webview')).toBe(true)
  })

  it('logs instead of throwing when the browser cannot be opened', async () => {
    const fake = fakeContents()
    const notes: string[] = []
    isolateNavigation(fake.contents, {
      origin: ORIGIN,
      openExternal: () => Promise.reject(new Error('no handler')),
      note: (m) => notes.push(m),
    })
    expect(fake.fire('will-navigate', 'https://example.com/')).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(notes).toEqual(['Could not open https://example.com/ in the browser: no handler'])
  })
})

describe('error page and navigation isolation (R6.5, R7.5)', () => {
  it('blocks web content from navigating the App_Window to a data: error page', () => {
    const s = setup()
    const page = 'data:text/html;charset=utf-8,%3Cbutton%20data-action%3D%22quit%22%3E'
    expect(s.fire('will-navigate', page)).toBe(true)
    expect(s.fire('will-redirect', page)).toBe(true)
    expect(s.open(page)).toEqual({ action: 'deny' })
    expect(s.opened).toEqual([])
    expect(s.loaded).toEqual([])
  })
})

describe('lockNavigation (Startup_Error_Window)', () => {
  it('blocks every navigation, redirect, new window, and webview', () => {
    const fake = fakeContents()
    const notes: string[] = []
    lockNavigation(fake.contents, (m) => notes.push(m))
    for (const url of [`${ORIGIN}/`, 'https://example.com/', 'file:///C:/x', 'data:text/html,x']) {
      expect(fake.fire('will-navigate', url)).toBe(true)
      expect(fake.fire('will-redirect', url)).toBe(true)
      expect(fake.open(url)).toEqual({ action: 'deny' })
    }
    expect(fake.fire('will-attach-webview')).toBe(true)
    expect(fake.loaded).toEqual([])
    expect(notes).toHaveLength(8)
  })
})

describe('denyAllPermissions (R6.6)', () => {
  it('denies every permission request and check', () => {
    let request: Parameters<PermissionSession['setPermissionRequestHandler']>[0] = null
    let check: Parameters<PermissionSession['setPermissionCheckHandler']>[0] = null
    denyAllPermissions({
      setPermissionRequestHandler: (h) => (request = h),
      setPermissionCheckHandler: (h) => (check = h),
    })
    for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read', 'openExternal', 'fullscreen']) {
      const answers: boolean[] = []
      request!({}, permission, (granted) => answers.push(granted))
      expect(answers).toEqual([false])
      expect(check!({}, permission)).toBe(false)
    }
  })
})
