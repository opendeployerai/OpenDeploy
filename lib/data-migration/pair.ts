/**
 * Pairs Bulk API 2.0 result rows with the source rows of one Load_Job by
 * Row_Fingerprint (Requirements 8.6-8.10; design "Pairing", key decisions 3-5).
 *
 * Each fingerprint maps to a FIFO queue of source rows in file order, so rows
 * with the same fingerprint are paired in file order (R8.7). `pair` tries the
 * exact fingerprint first and then the normalized one. A source row taken
 * through either queue is marked taken and skipped lazily in the other queue,
 * so each source row is paired at most once.
 */

export interface PairSourceRow {
  sourceId: string
  exact: string
  normalized: string
}

export interface PairResultRow {
  exact: string
  normalized: string
}

export interface Pairer {
  /** Returns the paired source id, or `null` when the result row is unmapped (R8.8). */
  pair(result: PairResultRow): string | null
  /** Source ids never paired, in file order. */
  remaining(): string[]
}

/** A FIFO queue of row indexes with a moving head, so dequeue is O(1). */
interface Queue {
  items: number[]
  head: number
}

function enqueue(index: Map<string, Queue>, key: string, row: number): void {
  const queue = index.get(key)
  if (queue === undefined) index.set(key, { items: [row], head: 0 })
  else queue.items.push(row)
}

export function createPairer(rows: Iterable<PairSourceRow>): Pairer {
  const sourceIds: string[] = []
  const taken: boolean[] = []
  const exact = new Map<string, Queue>()
  const normalized = new Map<string, Queue>()

  for (const row of rows) {
    const i = sourceIds.length
    sourceIds.push(row.sourceId)
    taken.push(false)
    enqueue(exact, row.exact, i)
    enqueue(normalized, row.normalized, i)
  }

  /** Takes the first untaken row from the queue for `key`, or returns -1. */
  function take(index: Map<string, Queue>, key: string): number {
    const queue = index.get(key)
    if (queue === undefined) return -1
    while (queue.head < queue.items.length) {
      const row = queue.items[queue.head++]!
      if (!taken[row]) {
        taken[row] = true
        if (queue.head === queue.items.length) index.delete(key)
        return row
      }
    }
    index.delete(key)
    return -1
  }

  return {
    pair(result) {
      let row = take(exact, result.exact)
      if (row === -1) row = take(normalized, result.normalized)
      return row === -1 ? null : sourceIds[row]!
    },
    remaining() {
      return sourceIds.filter((_, i) => !taken[i])
    },
  }
}
