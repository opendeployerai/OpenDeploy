import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../../lib/storage/memory'
import { SqliteStorage } from '../../lib/storage/sqlite'
import { createTokenService, generateToken, hashToken, safeEqualHex, TOKEN_PREFIX } from './token'

/** Deterministic byte source: each call fills the buffer with the next seed. */
function seededBytes(start = 1) {
  let seed = start
  return (n: number) => new Uint8Array(n).fill(seed++ % 256)
}

const T0 = new Date('2025-01-01T00:00:00.000Z')

describe('generateToken', () => {
  it('asks for 32 bytes and returns odmcp_ plus 43 base64url characters', () => {
    const sizes: number[] = []
    const token = generateToken((n) => (sizes.push(n), new Uint8Array(n).fill(0xff)))
    expect(sizes).toEqual([32])
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true)
    expect(token).toMatch(/^odmcp_[A-Za-z0-9_-]{43}$/)
    expect(token).toBe(`odmcp_${Buffer.alloc(32, 0xff).toString('base64url')}`)
  })

  it('uses a secure random source by default, giving distinct tokens', () => {
    const a = generateToken()
    const b = generateToken()
    expect(a).toMatch(/^odmcp_[A-Za-z0-9_-]{43}$/)
    expect(a).not.toBe(b)
  })

  it('refuses a source that returns too few bytes', () => {
    expect(() => generateToken(() => new Uint8Array(16))).toThrow(/32 are required/)
  })
})

describe('hashToken and safeEqualHex', () => {
  it('hashes to 64 lowercase hex characters', () => {
    expect(hashToken('odmcp_x')).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken('odmcp_x')).toBe(hashToken('odmcp_x'))
    expect(hashToken('odmcp_x')).not.toBe(hashToken('odmcp_y'))
  })

  it('is exact equality and returns false for different lengths without throwing', () => {
    const h = hashToken('odmcp_x')
    expect(safeEqualHex(h, h)).toBe(true)
    const nearMiss = h.slice(0, 63) + (h.endsWith('0') ? '1' : '0')
    expect(safeEqualHex(h, nearMiss)).toBe(false)
    expect(safeEqualHex(h, h.slice(0, 32))).toBe(false)
    expect(safeEqualHex('', h)).toBe(false)
    expect(safeEqualHex('', '')).toBe(true)
  })
})

describe('TokenService', () => {
  it('ensure returns the token the first time and null the second time', async () => {
    const storage = new MemoryStorage()
    const service = createTokenService({ storage, randomBytes: seededBytes(), now: () => T0 })

    const first = await service.ensure()
    expect(first?.token).toMatch(/^odmcp_[A-Za-z0-9_-]{43}$/)
    expect(await service.ensure()).toBeNull()
    expect(await storage.mcpToken.get()).toEqual({
      hash: hashToken(first!.token),
      createdAt: T0.toISOString(),
      rotatedAt: null,
    })
    expect(await service.verify(first!.token)).toBe(true)
  })

  it('rotate replaces the hash, the new token verifies, and the old one fails at once', async () => {
    const storage = new MemoryStorage()
    let clock = T0
    const service = createTokenService({ storage, randomBytes: seededBytes(), now: () => clock })

    const { token: oldToken } = (await service.ensure())!
    clock = new Date('2025-01-02T00:00:00.000Z')
    const { token: newToken } = await service.rotate()

    expect(newToken).not.toBe(oldToken)
    expect(await service.verify(newToken)).toBe(true)
    expect(await service.verify(oldToken)).toBe(false)
    expect(await storage.mcpToken.get()).toEqual({
      hash: hashToken(newToken),
      createdAt: T0.toISOString(),
      rotatedAt: clock.toISOString(),
    })
  })

  it('rotate creates a token when none exists', async () => {
    const storage = new MemoryStorage()
    const service = createTokenService({ storage, randomBytes: seededBytes() })
    const { token } = await service.rotate()
    expect(await service.verify(token)).toBe(true)
    expect(await service.ensure()).toBeNull()
  })

  it('verify rejects null, empty, wrong, and any value when no token exists', async () => {
    const storage = new MemoryStorage()
    const service = createTokenService({ storage, randomBytes: seededBytes() })
    expect(await service.verify('odmcp_anything')).toBe(false)

    const { token } = (await service.ensure())!
    expect(await service.verify(null)).toBe(false)
    expect(await service.verify('')).toBe(false)
    expect(await service.verify(`${token}x`)).toBe(false)
    expect(await service.verify(token.slice(0, -1))).toBe(false)
    expect(await service.verify(hashToken(token))).toBe(false)
  })

  describe('on SQLite', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'opendeploy-token-'))
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('never writes the token itself to the database, only its hash', async () => {
      const storage = new SqliteStorage({ path: join(dir, 'opendeploy.db') })
      const service = createTokenService({ storage })
      const { token: first } = (await service.ensure())!
      const { token: second } = await service.rotate()
      const row = await storage.mcpToken.get()
      expect(row?.hash).toBe(hashToken(second))
      expect(JSON.stringify(row)).not.toContain(first)
      expect(JSON.stringify(row)).not.toContain(second)
      storage.close()

      // Every byte on disk: the database file and any journal or WAL file.
      const bytes = readdirSync(dir)
        .map((name) => readFileSync(join(dir, name)).toString('latin1'))
        .join('')
      expect(bytes).toContain(hashToken(second))
      expect(bytes).not.toContain(first)
      expect(bytes).not.toContain(second)
      expect(bytes).not.toContain(TOKEN_PREFIX)
    })
  })
})
