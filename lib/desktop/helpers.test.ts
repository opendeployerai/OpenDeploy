import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { fitBounds } from './bounds'
import { createChildRegistry } from './child-registry'
import { tailLines } from './log-tail'
import { classifyNavigation } from './navigation'
import { needsQuitConfirmation } from './quit'
import { serverChildren, trackChild } from './server-children'

const ORIGIN = 'http://127.0.0.1:3210'

describe('classifyNavigation', () => {
  it('keeps same-origin URLs in the app', () => {
    expect(classifyNavigation(`${ORIGIN}/projects/1?x=1#y`, ORIGIN)).toBe('in-app')
    expect(classifyNavigation(`${ORIGIN}`, `${ORIGIN}/`)).toBe('in-app')
  })

  it('sends other http/https origins to the browser', () => {
    expect(classifyNavigation('https://developer.salesforce.com/tools', ORIGIN)).toBe('external')
    expect(classifyNavigation('http://127.0.0.1:3211/', ORIGIN)).toBe('external')
    expect(classifyNavigation('https://127.0.0.1:3210/', ORIGIN)).toBe('external')
  })

  it('blocks other schemes and unparseable URLs', () => {
    for (const url of ['file:///C:/Windows/system32', 'javascript:alert(1)', 'mailto:a@b.c', 'ms-settings:', 'not a url', '']) {
      expect(classifyNavigation(url, ORIGIN)).toBe('block')
    }
  })
})

describe('fitBounds', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, primary: true }
  const second = { workArea: { x: 1920, y: 0, width: 1280, height: 1024 } }

  it('returns bounds unchanged when they lie within a display', () => {
    const saved = { x: 2000, y: 100, width: 800, height: 600 }
    expect(fitBounds(saved, [primary, second])).toEqual(saved)
  })

  it('centers off-screen bounds on the primary display', () => {
    expect(fitBounds({ x: 5000, y: 5000, width: 800, height: 600 }, [second, primary])).toEqual({
      x: 560,
      y: 220,
      width: 800,
      height: 600,
    })
  })

  it('shrinks a window larger than the primary display', () => {
    expect(fitBounds({ x: -9000, y: 0, width: 4000, height: 3000 }, [primary])).toEqual(primary.workArea)
  })
})

describe('tailLines', () => {
  it('returns every line when there are fewer than the limit', () => {
    expect(tailLines('a\r\nb\nc\n', 50)).toEqual(['a', 'b', 'c'])
    expect(tailLines('', 50)).toEqual([])
  })

  it('returns the last 50 lines in order', () => {
    const text = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')
    const tail = tailLines(text, 50)
    expect(tail).toHaveLength(50)
    expect(tail[0]).toBe('line 70')
    expect(tail[49]).toBe('line 119')
  })
})

describe('needsQuitConfirmation', () => {
  it('is true only while a deployment is queued or running', () => {
    expect(needsQuitConfirmation([])).toBe(false)
    expect(needsQuitConfirmation([{ status: 'succeeded' }, { status: 'draft' }, { status: 'failed' }])).toBe(false)
    expect(needsQuitConfirmation([{ status: 'succeeded' }, { status: 'queued' }])).toBe(true)
    expect(needsQuitConfirmation([{ status: 'running' }])).toBe(true)
  })
})

describe('child registry', () => {
  it('kills exactly the registered and not unregistered pids', () => {
    const killed: number[] = []
    const registry = createChildRegistry((pid) => killed.push(pid))
    registry.register(10)
    registry.register(11)
    registry.register(12)
    registry.unregister(11)
    registry.unregister(99)
    expect(registry.liveChildren()).toEqual([10, 12])
    expect(registry.killAll()).toEqual([10, 12])
    expect(killed).toEqual([10, 12])
  })

  it('keeps killing when one kill throws', () => {
    const killed: number[] = []
    const registry = createChildRegistry((pid) => {
      if (pid === 1) throw new Error('gone')
      killed.push(pid)
    })
    registry.register(1)
    registry.register(2)
    expect(registry.killAll()).toEqual([1, 2])
    expect(killed).toEqual([2])
  })

  it('tracks a real child until it exits', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)'], { stdio: 'ignore', windowsHide: true })
    trackChild(child)
    expect(serverChildren.liveChildren()).toContain(child.pid)
    await new Promise((resolve) => child.once('exit', resolve))
    expect(serverChildren.liveChildren()).not.toContain(child.pid)
  })
})
