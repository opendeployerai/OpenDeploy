// ScratchIndex: a disposable, file-backed index used by Data_Comparisons
// (R15.8, R15.9, R15.15) and by the "target record still exists" check of
// skip-migrated (R11.3). The implementation lives in
// ./sqlite/scratch-index.ts (the only folder allowed to import `node:sqlite`);
// this types-only module lets lib/data-migration depend on the interface.
//
// Tables:
// - `src(key, id, vals)` and `tgt(key, id, vals)`: one row per exported record.
//   `key` is the Match_Key value, `id` the record Id, `vals` an opaque string
//   (normally JSON of the Compared_Field values).
// - `map(source_id, target_id)`: ID_Map entries for id_map keys and lookup
//   translation.
// - `ids(set_name, id)`: named id sets, e.g. the Ids exported from the target.
//
// Every bulk method accepts sync or async iterables and writes in bounded
// batches; every query returns a lazy iterator over a SQLite cursor, so memory
// stays bounded whatever the row count.

export type ScratchSide = 'src' | 'tgt'

export interface ScratchRow {
  key: string
  id: string
  vals: string
}

export interface ScratchRecord {
  id: string
  vals: string
}

/** One non-duplicate key from `src FULL OUTER JOIN tgt`. At least one side is set. */
export interface ScratchJoinRow {
  key: string
  src: ScratchRecord | null
  tgt: ScratchRecord | null
}

/** A key that occurs more than once on at least one side (R15.9). */
export interface ScratchDuplicateKey {
  key: string
  srcCount: number
  tgtCount: number
}

export interface ScratchMapEntry {
  sourceId: string
  targetId: string
}

export type ScratchRows<T> = Iterable<T> | AsyncIterable<T>

export interface ScratchIndex {
  readonly path: string
  /** Bulk-inserts records into `src` or `tgt`. Returns the number inserted. */
  insert(side: ScratchSide, rows: ScratchRows<ScratchRow>): Promise<number>
  /** Bulk-inserts ID_Map entries. A repeated source id keeps the last target id. */
  insertMap(entries: ScratchRows<ScratchMapEntry>): Promise<number>
  /** Translates a source id through `map`; null when it has no entry. */
  lookupMap(sourceId: string): string | null
  /**
   * Re-keys every `src` row through `map`: the key becomes the mapped target
   * id, or `unmapped:<sourceId>` when the row's id has no entry (id_map Match_Key).
   */
  rekeySourceThroughMap(): void
  /** Adds ids to a named id set. Returns the number of new ids. */
  addIds(set: string, ids: ScratchRows<string>): Promise<number>
  hasId(set: string, id: string): boolean
  /** Streams `map` entries whose target id is not in the named id set (R11.3). */
  mapEntriesMissingFrom(set: string): Iterable<ScratchMapEntry>
  count(side: ScratchSide): number
  /** Streams keys occurring more than once on either side, one row per key. */
  duplicateKeys(): Iterable<ScratchDuplicateKey>
  /** Streams every non-duplicate key exactly once with its source and target records. */
  join(): Iterable<ScratchJoinRow>
  /** Closes the database and deletes its file. Safe to call more than once. */
  close(): void
}
