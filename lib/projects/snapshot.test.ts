import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PackageDirectory } from './sfdx-project'
import { buildSnapshot, diffSnapshot } from './snapshot'
import type { SnapshotContent } from './types'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')

describe('buildSnapshot', () => {
  let root: string

  async function put(rel: string, content: string): Promise<void> {
    const abs = path.join(root, rel)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-snap-')))
    await put('force-app/main/default/classes/X.cls', 'class X {}')
    await put('force-app/main/default/classes/X.cls-meta.xml', '<meta/>')
    await put('extra/main/default/lwc/card/card.js', 'export default {}')
    await put('outside/classes/Z.cls', 'class Z {}')
    await put('sfdx-project.json', '{}')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const dirs: PackageDirectory[] = [
    { path: 'force-app', default: true },
    { path: 'extra', default: false },
  ]

  it('hashes every file in every package directory, sorted by root-relative path', async () => {
    expect(await buildSnapshot(root, dirs)).toEqual({
      files: [
        { path: 'extra/main/default/lwc/card/card.js', sha256: hash('export default {}') },
        { path: 'force-app/main/default/classes/X.cls', sha256: hash('class X {}') },
        { path: 'force-app/main/default/classes/X.cls-meta.xml', sha256: hash('<meta/>') },
      ],
    })
  })

  it('skips missing package directories and lists overlapping ones once', async () => {
    const snap = await buildSnapshot(root, [
      { path: 'force-app', default: true },
      { path: './force-app/', default: false },
      { path: 'nope', default: false },
    ])
    expect(snap.files.map((f) => f.path)).toEqual([
      'force-app/main/default/classes/X.cls',
      'force-app/main/default/classes/X.cls-meta.xml',
    ])
  })

  it('rejects a package directory outside the root', async () => {
    await expect(buildSnapshot(root, [{ path: '../elsewhere', default: true }])).rejects.toThrow()
  })
})

describe('diffSnapshot', () => {
  const snap = (entries: Record<string, string>): SnapshotContent => ({
    files: Object.keys(entries)
      .sort()
      .map((p) => ({ path: p, sha256: entries[p] })),
  })
  const cls = 'force-app/main/default/classes'

  it('returns nothing when the snapshots match', () => {
    const s = snap({ [`${cls}/X.cls`]: 'a', [`${cls}/X.cls-meta.xml`]: 'b' })
    expect(diffSnapshot(s, s)).toEqual([])
  })

  it('classifies whole components as added, modified, or deleted', () => {
    const before = snap({
      [`${cls}/Mod.cls`]: 'a',
      [`${cls}/Mod.cls-meta.xml`]: 'm',
      [`${cls}/Gone.cls`]: 'g',
      [`${cls}/Gone.cls-meta.xml`]: 'gm',
    })
    const after = snap({
      [`${cls}/Mod.cls`]: 'a2',
      [`${cls}/Mod.cls-meta.xml`]: 'm',
      [`${cls}/New.cls`]: 'n',
      [`${cls}/New.cls-meta.xml`]: 'nm',
    })
    expect(diffSnapshot(before, after)).toEqual([
      {
        id: 'ApexClass:Gone',
        type: 'ApexClass',
        fullName: 'Gone',
        class: 'deleted',
        files: [
          { path: `${cls}/Gone.cls`, class: 'deleted' },
          { path: `${cls}/Gone.cls-meta.xml`, class: 'deleted' },
        ],
      },
      {
        id: 'ApexClass:Mod',
        type: 'ApexClass',
        fullName: 'Mod',
        class: 'modified',
        files: [{ path: `${cls}/Mod.cls`, class: 'modified' }],
      },
      {
        id: 'ApexClass:New',
        type: 'ApexClass',
        fullName: 'New',
        class: 'added',
        files: [
          { path: `${cls}/New.cls`, class: 'added' },
          { path: `${cls}/New.cls-meta.xml`, class: 'added' },
        ],
      },
    ])
  })

  it('marks a component modified when only some of its files are added or deleted', () => {
    const lwc = 'force-app/main/default/lwc/card'
    const before = snap({ [`${lwc}/card.js`]: 'a', [`${lwc}/card.css`]: 'c' })
    const after = snap({ [`${lwc}/card.js`]: 'a', [`${lwc}/card.html`]: 'h' })
    expect(diffSnapshot(before, after)).toEqual([
      {
        id: 'LightningComponentBundle:card',
        type: 'LightningComponentBundle',
        fullName: 'card',
        class: 'modified',
        files: [
          { path: `${lwc}/card.css`, class: 'deleted' },
          { path: `${lwc}/card.html`, class: 'added' },
        ],
      },
    ])
  })

  it('reports unmapped files as unknown:<path> entries', () => {
    const before = snap({ 'force-app/README.md': 'r' })
    const after = snap({ 'force-app/README.md': 'r2', 'force-app/main/default/layouts/L.layout-meta.xml': 'l' })
    expect(diffSnapshot(before, after)).toEqual([
      {
        id: 'unknown:force-app/README.md',
        type: 'unknown',
        fullName: 'force-app/README.md',
        class: 'modified',
        files: [{ path: 'force-app/README.md', class: 'modified' }],
      },
      {
        id: 'unknown:force-app/main/default/layouts/L.layout-meta.xml',
        type: 'unknown',
        fullName: 'force-app/main/default/layouts/L.layout-meta.xml',
        class: 'added',
        files: [{ path: 'force-app/main/default/layouts/L.layout-meta.xml', class: 'added' }],
      },
    ])
  })
})
