// Feature: mcp-server, Property 13: Only a hash of the token is ever persisted, and rotation invalidates the previous token at once
// **Validates: Requirements 3.1, 3.2, 3.4**
//
// Random sequences of `ensure`, `rotate`, and `verify` (of the current token,
// the previous one, any earlier one, or a random token-shaped value), with
// clock advances, run against MemoryStorage, SqliteStorage, and two
// SqliteStorage connections to one file (the Web_App and a CLI `rotate`). After
// every step the test checks that:
// - the stored row never contains any token ever issued, and its hash is
//   sha256 of the current token;
// - `ensure` returns a token only when no row exists;
// - after `rotate` the previous token fails `verify` on every connection and
//   the new one passes;
// - `createdAt` never changes after the first issue, and `rotatedAt` is the
//   time of the latest replacement of an existing row.
// For SQLite, every byte of the database directory (database, -wal, -shm,
// journal) is scanned for the plaintext tokens, while open and after close.

import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createContractClock, openAgentBackend, type ContractClock } from '../../lib/storage/agent-contract-harness'
import { SqliteStorage } from '../../lib/storage/sqlite'
import type { Storage } from '../../lib/storage/types'
import { TOKEN_BYTES, TOKEN_PREFIX, createTokenService, hashToken, type TokenService } from './token'

// --- Setups --------------------------------------------------------------------

type Variant = 'MemoryStorage' | 'SqliteStorage' | 'SqliteStorage x2'
const VARIANTS: readonly Variant[] = ['MemoryStorage', 'SqliteStorage', 'SqliteStorage x2']

type Setup = {
  /** One storage per connection. Memory and single SQLite have one; the x2 variant has two. */
  storages: Pick<Storage, 'mcpToken'>[]
  clock: ContractClock
  /** The database directory, for the byte scan; null for MemoryStorage. */
  dir: string | null
  close(): void
  dispose(): void
}

function openSetup(variant: Variant): Setup {
  if (variant === 'MemoryStorage') {
    const backend = openAgentBackend('MemoryStorage')
    return { storages: [backend.storage], clock: backend.clock, dir: null, close: () => {}, dispose: backend.dispose }
  }
  const clock = createContractClock()
  const dir = mkdtempSync(join(tmpdir(), 'opendeploy-token-prop-'))
  const path = join(dir, 'opendeploy.db')
  const count = variant === 'SqliteStorage' ? 1 : 2
  const opened = Array.from({ length: count }, () => new SqliteStorage({ path, now: () => clock.now() }))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const s of opened) s.close()
  }
  return {
    storages: opened,
    clock,
    dir,
    close,
    dispose: () => {
      close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Deterministic 32-byte source: sha256(seed, counter). Each call gives new bytes. */
function seededBytes(seed: number): (n: number) => Uint8Array {
  let counter = 0
  return (n) => {
    const out = Buffer.alloc(n)
    let filled = 0
    while (filled < n) {
      const block = createHash('sha256').update(`${seed}:${counter++}`).digest()
      filled += block.copy(out, filled)
    }
    return out
  }
}

/** Every byte of every file in the database directory, as latin1 text. */
function scanDir(dir: string): string {
  return readdirSync(dir)
    .map((name) => readFileSync(join(dir, name)).toString('latin1'))
    .join('\n')
}

// --- Commands ------------------------------------------------------------------

type Which = 'current' | 'previous' | 'earlier' | 'random'

type Command =
  | { op: 'ensure'; conn: number }
  | { op: 'rotate'; conn: number }
  | { op: 'verify'; conn: number; which: Which; index: number; random: string }
  | { op: 'advance'; ms: number }

const base64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('')
const randomTokenArb = fc
  .array(fc.constantFrom(...base64url), { minLength: 43, maxLength: 43 })
  .map((chars) => TOKEN_PREFIX + chars.join(''))

const connArb = fc.nat({ max: 1 })

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.record({ op: fc.constant('ensure' as const), conn: connArb }), weight: 2 },
  { arbitrary: fc.record({ op: fc.constant('rotate' as const), conn: connArb }), weight: 3 },
  {
    arbitrary: fc.record({
      op: fc.constant('verify' as const),
      conn: connArb,
      which: fc.constantFrom<Which>('current', 'previous', 'earlier', 'random'),
      index: fc.nat({ max: 1000 }),
      random: randomTokenArb,
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      op: fc.constant('advance' as const),
      ms: fc.oneof(fc.integer({ min: 1, max: 5_000 }), fc.integer({ min: 60_000, max: 30 * 86_400_000 })),
    }),
    weight: 2,
  },
)

// --- Run -----------------------------------------------------------------------

async function runSequence(variant: Variant, seed: number, commands: readonly Command[]): Promise<void> {
  const setup = openSetup(variant)
  try {
    const { storages, clock } = setup
    const randomBytes = seededBytes(seed)
    // Every connection gets its own service, as each process builds its own.
    const services: TokenService[] = storages.map((storage) =>
      createTokenService({ storage, randomBytes, now: () => clock.now() }),
    )
    const pick = (conn: number) => services[conn % services.length]

    // Model.
    const issued: string[] = []
    let createdAt: string | null = null
    let rotatedAt: string | null = null

    const verifyEverywhere = async (token: string) => Promise.all(services.map((s) => s.verify(token)))

    for (const cmd of commands) {
      if (cmd.op === 'advance') {
        clock.advance(cmd.ms)
        continue
      }

      if (cmd.op === 'ensure') {
        const rowBefore = await storages[cmd.conn % storages.length].mcpToken.get()
        const result = await pick(cmd.conn).ensure()
        if (issued.length > 0) {
          // A row exists: ensure must never hand out a token.
          expect(rowBefore).not.toBeNull()
          expect(result).toBeNull()
        } else {
          expect(rowBefore).toBeNull()
          expect(result).not.toBeNull()
          issued.push(result!.token)
          createdAt = clock.iso()
        }
      } else if (cmd.op === 'rotate') {
        const previous = issued.at(-1)
        const { token } = await pick(cmd.conn).rotate()
        expect(issued).not.toContain(token)
        issued.push(token)
        if (createdAt === null) createdAt = clock.iso()
        else rotatedAt = clock.iso()
        // The previous token fails at once on every connection; the new one passes.
        if (previous !== undefined) expect(await verifyEverywhere(previous)).toEqual(services.map(() => false))
        expect(await verifyEverywhere(token)).toEqual(services.map(() => true))
      } else {
        let presented: string
        let expected: boolean
        if (cmd.which === 'random' || issued.length === 0) {
          presented = cmd.random
          expected = false
        } else if (cmd.which === 'current') {
          presented = issued.at(-1)!
          expected = true
        } else if (cmd.which === 'previous' && issued.length >= 2) {
          presented = issued.at(-2)!
          expected = false
        } else if (cmd.which === 'earlier' && issued.length >= 2) {
          presented = issued[cmd.index % (issued.length - 1)]
          expected = false
        } else {
          presented = issued.at(-1)!
          expected = true
        }
        if (cmd.which === 'random') expect(issued).not.toContain(presented)
        expect(await pick(cmd.conn).verify(presented)).toBe(expected)
      }

      // Stored row invariants, read through every connection.
      for (const storage of storages) {
        const row = await storage.mcpToken.get()
        if (issued.length === 0) {
          expect(row).toBeNull()
          continue
        }
        expect(row).toEqual({ hash: hashToken(issued.at(-1)!), createdAt, rotatedAt })
        const text = JSON.stringify(row)
        for (const token of issued) expect(text).not.toContain(token)
        expect(text).not.toContain(TOKEN_PREFIX)
      }
    }

    // Every token issued has the stated shape: prefix plus 256 bits as base64url (R3.1).
    for (const token of issued) {
      expect(token.startsWith(TOKEN_PREFIX)).toBe(true)
      expect(Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url')).toHaveLength(TOKEN_BYTES)
    }

    if (setup.dir !== null) {
      // While open: database, -wal, -shm, and any journal.
      const open = scanDir(setup.dir)
      for (const token of issued) expect(open).not.toContain(token)
      expect(open).not.toContain(TOKEN_PREFIX)
      setup.close()
      const closed = scanDir(setup.dir)
      for (const token of issued) expect(closed).not.toContain(token)
      expect(closed).not.toContain(TOKEN_PREFIX)
      if (issued.length > 0) expect(closed).toContain(hashToken(issued.at(-1)!))
    }
  } finally {
    setup.dispose()
  }
}

describe('Property 13: only a hash of the token is persisted, and rotation invalidates the previous token at once', () => {
  for (const variant of VARIANTS) {
    it(`holds on ${variant}`, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer(),
          fc.array(commandArb, { minLength: 1, maxLength: 25 }),
          async (seed, commands) => runSequence(variant, seed, commands),
        ),
        { numRuns: 100 },
      )
    }, 120_000)
  }
})
