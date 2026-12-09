// The MCP_Token: the bearer token the HTTP_Transport requires on every
// request (R2.5, R3). Only `sha256(token)` is stored (R3.2); the token itself
// is returned once by `ensure` or `rotate` and never written anywhere else.
//
// A plain SHA-256 is enough because the token carries 256 bits of entropy
// (R3.1), so a slow password hash adds nothing. Comparison is constant time
// (R2.9).

import { createHash, randomBytes as cryptoRandomBytes, timingSafeEqual } from 'node:crypto'

import type { Storage } from '../../lib/storage/types'

/** Prefix that lets the redactor find a token in any text (R3.5). */
export const TOKEN_PREFIX = 'odmcp_'

/** Number of random bytes in a token: 256 bits (R3.1). */
export const TOKEN_BYTES = 32

export interface TokenService {
  /** Creates a token when none exists and returns it once. Returns null when one already exists. */
  ensure(): Promise<{ token: string } | null>
  /** Replaces the hash and returns the new token once. The old token fails at once (R3.4). */
  rotate(): Promise<{ token: string }>
  /** Constant-time verification of a bearer value. */
  verify(presented: string | null): Promise<boolean>
}

export type RandomBytes = (n: number) => Uint8Array

/** 32 bytes from a cryptographically secure source, as `odmcp_` plus 43 base64url characters. */
export function generateToken(randomBytes: RandomBytes = cryptoRandomBytes): string {
  const bytes = randomBytes(TOKEN_BYTES)
  if (bytes.length !== TOKEN_BYTES) {
    throw new Error(`The token source returned ${bytes.length} bytes; ${TOKEN_BYTES} are required.`)
  }
  return TOKEN_PREFIX + Buffer.from(bytes).toString('base64url')
}

/** SHA-256 of the token, as 64 lowercase hex characters. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Constant-time equality of two hex strings. Strings of different length are
 * unequal without calling `timingSafeEqual`, which throws on unequal lengths.
 */
export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

export type TokenServiceDeps = {
  storage: Pick<Storage, 'mcpToken'>
  randomBytes?: RandomBytes
  now?: () => Date
}

export function createTokenService(deps: TokenServiceDeps): TokenService {
  const { storage } = deps
  const randomBytes = deps.randomBytes ?? cryptoRandomBytes
  const now = deps.now ?? (() => new Date())

  async function issue(): Promise<{ token: string }> {
    const token = generateToken(randomBytes)
    // `replace` writes the single row in one transaction, so there is no
    // moment with two valid tokens.
    await storage.mcpToken.replace(hashToken(token), now().toISOString())
    return { token }
  }

  return {
    async ensure() {
      if ((await storage.mcpToken.get()) !== null) return null
      return issue()
    },

    rotate: issue,

    async verify(presented) {
      if (presented === null || presented === '') return false
      const stored = await storage.mcpToken.get()
      if (stored === null) return false
      return safeEqualHex(hashToken(presented), stored.hash)
    },
  }
}
