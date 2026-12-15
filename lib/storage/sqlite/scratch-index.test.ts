import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ScratchIndex, ScratchJoinRow, ScratchRow } from '../scratch-index-types'
import { openScratchIndex } from './scratch-index'

let dir: string
let idx: ScratchIndex

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scratch-index-'))
  idx = openScratchIndex(join(dir, 'index.db'))
})

afterEach(() => {
  idx.close()
  rmSync(dir, { recursive: true, force: true })
})

const row = (key: string, id: string, vals = '{}'): ScratchRow => ({ key, id, vals })

async function* asyncRows<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item
}

function sortedJoin(rows: Iterable<ScratchJoinRow>): ScratchJoinRow[] {
  return [...rows].sort((a, b) => a.key.localeCompare(b.key))
}

describe('openScratchIndex', () => {
  it('replaces an existing file and deletes it on close', () => {
    const path = join(dir, 'other.db')
    writeFileSync(path, 'not a database')
    const other = openScratchIndex(path)
    expect(other.count('src')).toBe(0)
    other.close()
    other.close()
    expect(existsSync(path)).toBe(false)
  })

  it('bulk inserts sync and async rows across batch boundaries', async () => {
    const many = Array.from({ length: 4500 }, (_, i) => row(`k${i}`, `s${i}`))
    expect(await idx.insert('src', many)).toBe(4500)
    expect(await idx.insert('tgt', asyncRows([row('a', 't1')]))).toBe(1)
    expect(idx.count('src')).toBe(4500)
    expect(idx.count('tgt')).toBe(1)
  })

  it('rejects an unknown side', async () => {
    await expect(idx.insert('x' as never, [])).rejects.toThrow(/invalid scratch side/)
  })
})

describe('duplicate keys and join', () => {
  beforeEach(async () => {
    await idx.insert('src', [
      row('same', 's1', '{"a":1}'),
      row('diff', 's2', '{"a":1}'),
      row('onlySrc', 's3'),
      row('dupSrc', 's4'),
      row('dupSrc', 's5'),
      row('dupTgt', 's6'),
    ])
    await idx.insert('tgt', [
      row('same', 't1', '{"a":1}'),
      row('diff', 't2', '{"a":2}'),
      row('onlyTgt', 't3'),
      row('dupSrc', 't4'),
      row('dupTgt', 't5'),
      row('dupTgt', 't6'),
      row('dupTgt', 't7'),
    ])
  })

  it('reports each duplicate key once with counts per side', () => {
    expect([...idx.duplicateKeys()]).toEqual([
      { key: 'dupSrc', srcCount: 2, tgtCount: 1 },
      { key: 'dupTgt', srcCount: 1, tgtCount: 3 },
    ])
  })

  it('streams every non-duplicate key exactly once', () => {
    expect(sortedJoin(idx.join())).toEqual([
      { key: 'diff', src: { id: 's2', vals: '{"a":1}' }, tgt: { id: 't2', vals: '{"a":2}' } },
      { key: 'onlySrc', src: { id: 's3', vals: '{}' }, tgt: null },
      { key: 'onlyTgt', src: null, tgt: { id: 't3', vals: '{}' } },
      { key: 'same', src: { id: 's1', vals: '{"a":1}' }, tgt: { id: 't1', vals: '{"a":1}' } },
    ])
  })

  it('rebuilds duplicates after later inserts', async () => {
    await idx.insert('tgt', [row('onlySrc', 't9')])
    await idx.insert('src', [row('onlySrc', 's9')])
    expect([...idx.duplicateKeys()].map((d) => d.key)).toEqual(['dupSrc', 'dupTgt', 'onlySrc'])
    expect(sortedJoin(idx.join()).map((r) => r.key)).toEqual(['diff', 'onlyTgt', 'same'])
  })
})

describe('map table', () => {
  it('upserts entries, translates ids, and re-keys src through the map', async () => {
    await idx.insertMap([
      { sourceId: 'a', targetId: 'x' },
      { sourceId: 'b', targetId: 'old' },
    ])
    await idx.insertMap(asyncRows([{ sourceId: 'b', targetId: 'y' }]))
    expect(idx.lookupMap('b')).toBe('y')
    expect(idx.lookupMap('zzz')).toBeNull()

    await idx.insert('src', [row('a', 'a'), row('b', 'b'), row('c', 'c')])
    await idx.insert('tgt', [row('x', 'x'), row('y', 'y'), row('z', 'z')])
    idx.rekeySourceThroughMap()
    expect(sortedJoin(idx.join()).map((r) => [r.key, r.src?.id ?? null, r.tgt?.id ?? null])).toEqual([
      ['unmapped:c', 'c', null],
      ['x', 'a', 'x'],
      ['y', 'b', 'y'],
      ['z', null, 'z'],
    ])
  })
})

describe('id sets', () => {
  it('tracks membership per set and streams map entries whose target is gone', async () => {
    expect(await idx.addIds('target', ['x', 'y', 'x'])).toBe(2)
    expect(await idx.addIds('other', asyncRows(['z']))).toBe(1)
    expect(idx.hasId('target', 'x')).toBe(true)
    expect(idx.hasId('target', 'z')).toBe(false)
    expect(idx.hasId('other', 'z')).toBe(true)

    await idx.insertMap([
      { sourceId: 'a', targetId: 'x' },
      { sourceId: 'b', targetId: 'z' },
      { sourceId: 'c', targetId: 'gone' },
    ])
    const missing = [...idx.mapEntriesMissingFrom('target')].sort((p, q) => p.sourceId.localeCompare(q.sourceId))
    expect(missing).toEqual([
      { sourceId: 'b', targetId: 'z' },
      { sourceId: 'c', targetId: 'gone' },
    ])
  })
})
