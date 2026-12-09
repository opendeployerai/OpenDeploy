import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../lib/storage/memory'
import { createTokenService, hashToken } from '../mcp/http/token'
import { DEFAULT_HANDLERS, main } from './main'
import { runTokenRotate } from './token-rotate'

const TOKEN_RE = /^odmcp_[A-Za-z0-9_-]{43}$/

function harness() {
  const storage = new MemoryStorage()
  const out: string[] = []
  const err: string[] = []
  let closed = 0
  let seed = 7
  return {
    storage,
    out,
    err,
    closedCount: () => closed,
    deps: {
      openStorage: () => storage,
      closeStorage: () => void closed++,
      stdout: (t: string) => void out.push(t),
      stderr: (t: string) => void err.push(t),
      randomBytes: (n: number) => new Uint8Array(n).fill(seed++),
    },
  }
}

describe('opendeploy mcp token rotate', () => {
  it('prints only the new token on stdout, stores its hash, and closes storage', async () => {
    const h = harness()
    const { token: previous } = (await createTokenService({ storage: h.storage }).ensure())!

    expect(await runTokenRotate(h.deps)).toBe(0)

    expect(h.out).toHaveLength(1)
    const printed = h.out[0].trimEnd()
    expect(h.out[0]).toBe(`${printed}\n`)
    expect(printed).toMatch(TOKEN_RE)
    expect(printed).not.toBe(previous)
    expect((await h.storage.mcpToken.get())?.hash).toBe(hashToken(printed))
    expect(h.err.join('')).not.toContain(printed)
    expect(h.closedCount()).toBe(1)

    const service = createTokenService({ storage: h.storage })
    expect(await service.verify(printed)).toBe(true)
    expect(await service.verify(previous)).toBe(false)
  })

  it('closes storage and prints nothing on stdout when the write fails', async () => {
    const h = harness()
    const failing = {
      mcpToken: {
        get: h.storage.mcpToken.get,
        replace: async () => {
          throw new Error('database is locked')
        },
      },
    }
    await expect(runTokenRotate({ ...h.deps, openStorage: () => failing })).rejects.toThrow('database is locked')
    expect(h.out).toEqual([])
    expect(h.closedCount()).toBe(1)
  })

  it('is wired into main by default, and main reports a failure with exit 1', async () => {
    expect(DEFAULT_HANDLERS.tokenRotate).toBeTypeOf('function')

    const h = harness()
    const code = await main(['mcp', 'token', 'rotate'], {
      handlers: { tokenRotate: () => runTokenRotate(h.deps) },
      stderr: h.deps.stderr,
    })
    expect(code).toBe(0)
    expect(h.out[0].trimEnd()).toMatch(TOKEN_RE)

    const errors: string[] = []
    const failed = await main(['mcp', 'token', 'rotate'], {
      handlers: {
        tokenRotate: () =>
          runTokenRotate({
            ...h.deps,
            openStorage: () => {
              throw new Error('cannot open database')
            },
          }),
      },
      stderr: (t) => void errors.push(t),
    })
    expect(failed).toBe(1)
    expect(errors.join('\n')).toContain('cannot open database')
  })
})
