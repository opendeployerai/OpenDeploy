// ScratchIndex over a disposable `node:sqlite` file (design key decision 7).
//
// - The file is created fresh (any old file at the path is removed) with
//   journaling and fsync off, because it is rebuilt from exports on failure.
// - Bulk inserts are written in transactions of BATCH_SIZE rows, so an async
//   source (a CSV stream) never has more than one batch in memory and no
//   transaction stays open across an await.
// - Key indexes and the `dup` table (keys occurring more than once on either
//   side) are built lazily before the first query after a write, which keeps
//   bulk loading fast.
// - Queries use `StatementSync.iterate()`, so rows are pulled from a cursor
//   one at a time.
// - `close()` closes the database and deletes its files.
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type {
  ScratchDuplicateKey,
  ScratchIndex,
  ScratchJoinRow,
  ScratchMapEntry,
  ScratchRow,
  ScratchRows,
  ScratchSide,
} from '../scratch-index-types'

const BATCH_SIZE = 2000
const FILE_SUFFIXES = ['', '-journal', '-wal', '-shm']

const SCHEMA = `
CREATE TABLE src (key TEXT NOT NULL, id TEXT NOT NULL, vals TEXT NOT NULL);
CREATE TABLE tgt (key TEXT NOT NULL, id TEXT NOT NULL, vals TEXT NOT NULL);
CREATE TABLE map (source_id TEXT PRIMARY KEY, target_id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE ids (set_name TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (set_name, id)) WITHOUT ROWID;
CREATE TABLE dup (key TEXT PRIMARY KEY) WITHOUT ROWID;
`

const JOIN_SQL = `
SELECT s.key AS key, s.id AS sid, s.vals AS svals, t.id AS tid, t.vals AS tvals
FROM src s LEFT JOIN tgt t ON t.key = s.key
WHERE NOT EXISTS (SELECT 1 FROM dup d WHERE d.key = s.key)
UNION ALL
SELECT t.key AS key, NULL AS sid, NULL AS svals, t.id AS tid, t.vals AS tvals
FROM tgt t
WHERE NOT EXISTS (SELECT 1 FROM src s WHERE s.key = t.key)
  AND NOT EXISTS (SELECT 1 FROM dup d WHERE d.key = t.key)
`

const DUP_SQL = `
SELECT d.key AS key,
  (SELECT COUNT(*) FROM src s WHERE s.key = d.key) AS srcCount,
  (SELECT COUNT(*) FROM tgt t WHERE t.key = d.key) AS tgtCount
FROM dup d ORDER BY d.key
`

function removeFiles(path: string): void {
  for (const suffix of FILE_SUFFIXES) rmSync(path + suffix, { force: true })
}

function assertSide(side: string): asserts side is ScratchSide {
  if (side !== 'src' && side !== 'tgt') throw new Error(`invalid scratch side: ${side}`)
}

class SqliteScratchIndex implements ScratchIndex {
  private readonly db: DatabaseSync
  private readonly stmts = new Map<string, StatementSync>()
  private dirty = true
  private closed = false

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true })
    removeFiles(path)
    this.db = new DatabaseSync(path)
    try {
      try {
        chmodSync(path, 0o600)
      } catch {
        // best effort; Windows ignores POSIX modes
      }
      this.db.exec('PRAGMA journal_mode = OFF')
      this.db.exec('PRAGMA synchronous = OFF')
      this.db.exec('PRAGMA temp_store = FILE')
      this.db.exec('PRAGMA cache_size = -16000')
      this.db.exec(SCHEMA)
    } catch (err) {
      this.db.close()
      removeFiles(path)
      throw err
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.stmts.set(sql, s)
    }
    return s
  }

  private writeBatch<T>(stmt: StatementSync, batch: readonly T[], run: (s: StatementSync, row: T) => number): number {
    let changed = 0
    this.db.exec('BEGIN')
    try {
      for (const row of batch) changed += run(stmt, row)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return changed
  }

  private async bulk<T>(sql: string, rows: ScratchRows<T>, run: (s: StatementSync, row: T) => number): Promise<number> {
    const stmt = this.stmt(sql)
    let total = 0
    let batch: T[] = []
    for await (const row of rows as AsyncIterable<T>) {
      batch.push(row)
      if (batch.length >= BATCH_SIZE) {
        total += this.writeBatch(stmt, batch, run)
        batch = []
      }
    }
    if (batch.length > 0) total += this.writeBatch(stmt, batch, run)
    this.dirty = true
    return total
  }

  /** Builds key indexes and the duplicate-key table after writes. */
  private ensureIndexed(): void {
    if (!this.dirty) return
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS src_key ON src (key);
      CREATE INDEX IF NOT EXISTS tgt_key ON tgt (key);
      BEGIN;
      DELETE FROM dup;
      INSERT INTO dup (key)
        SELECT key FROM src GROUP BY key HAVING COUNT(*) > 1
        UNION
        SELECT key FROM tgt GROUP BY key HAVING COUNT(*) > 1;
      COMMIT;
    `)
    this.dirty = false
  }

  async insert(side: ScratchSide, rows: ScratchRows<ScratchRow>): Promise<number> {
    assertSide(side)
    return this.bulk(`INSERT INTO ${side} (key, id, vals) VALUES (?, ?, ?)`, rows, (s, r) => {
      s.run(r.key, r.id, r.vals)
      return 1
    })
  }

  insertMap(entries: ScratchRows<ScratchMapEntry>): Promise<number> {
    return this.bulk(
      'INSERT INTO map (source_id, target_id) VALUES (?, ?) ON CONFLICT (source_id) DO UPDATE SET target_id = excluded.target_id',
      entries,
      (s, e) => {
        s.run(e.sourceId, e.targetId)
        return 1
      },
    )
  }

  lookupMap(sourceId: string): string | null {
    const row = this.stmt('SELECT target_id FROM map WHERE source_id = ?').get(sourceId) as
      | { target_id: string }
      | undefined
    return row?.target_id ?? null
  }

  rekeySourceThroughMap(): void {
    this.db.exec(
      "UPDATE src SET key = COALESCE((SELECT m.target_id FROM map m WHERE m.source_id = src.id), 'unmapped:' || src.id)",
    )
    this.dirty = true
  }

  addIds(set: string, ids: ScratchRows<string>): Promise<number> {
    return this.bulk('INSERT OR IGNORE INTO ids (set_name, id) VALUES (?, ?)', ids, (s, id) =>
      Number(s.run(set, id).changes),
    )
  }

  hasId(set: string, id: string): boolean {
    return this.stmt('SELECT 1 FROM ids WHERE set_name = ? AND id = ?').get(set, id) !== undefined
  }

  *mapEntriesMissingFrom(set: string): Iterable<ScratchMapEntry> {
    const rows = this.stmt(
      `SELECT m.source_id AS sourceId, m.target_id AS targetId FROM map m
       WHERE NOT EXISTS (SELECT 1 FROM ids i WHERE i.set_name = ? AND i.id = m.target_id)`,
    ).iterate(set)
    for (const r of rows) {
      const row = r as unknown as ScratchMapEntry
      yield { sourceId: row.sourceId, targetId: row.targetId }
    }
  }

  count(side: ScratchSide): number {
    assertSide(side)
    const row = this.stmt(`SELECT COUNT(*) AS n FROM ${side}`).get() as { n: number }
    return Number(row.n)
  }

  *duplicateKeys(): Iterable<ScratchDuplicateKey> {
    this.ensureIndexed()
    for (const r of this.stmt(DUP_SQL).iterate()) {
      const row = r as { key: string; srcCount: number; tgtCount: number }
      yield { key: row.key, srcCount: Number(row.srcCount), tgtCount: Number(row.tgtCount) }
    }
  }

  *join(): Iterable<ScratchJoinRow> {
    this.ensureIndexed()
    for (const r of this.stmt(JOIN_SQL).iterate()) {
      const row = r as { key: string; sid: string | null; svals: string | null; tid: string | null; tvals: string | null }
      yield {
        key: row.key,
        src: row.sid === null ? null : { id: row.sid, vals: row.svals ?? '' },
        tgt: row.tid === null ? null : { id: row.tid, vals: row.tvals ?? '' },
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmts.clear()
    try {
      this.db.close()
    } finally {
      removeFiles(this.path)
    }
  }
}

/** Creates a fresh ScratchIndex file at `path`, replacing any file already there. */
export function openScratchIndex(path: string): ScratchIndex {
  return new SqliteScratchIndex(path)
}
