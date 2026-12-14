import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  classifyContent,
  FilesError,
  languageForPath,
  listDir,
  MAX_VIEW_BYTES,
  readFileView,
  searchFiles,
} from './files'
import type { LocalProject } from './types'

let base: string
let root: string
let project: LocalProject

async function put(rel: string, content: string | Buffer): Promise<void> {
  const file = path.join(root, ...rel.split('/'))
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-files-')))
  root = path.join(base, 'proj')
  await mkdir(root)
  project = {
    id: 'p1',
    mode: 'cli',
    label: 'P',
    root,
    defaultPackageDir: 'force-app',
    versionControl: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  await put('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }, { path: 'extra' }] }))
  await put('force-app/main/default/classes/A.cls', 'public class A {}')
  await put('force-app/main/default/classes/A.cls-meta.xml', '<meta/>')
  await put('force-app/main/default/lwc/card/card.js', 'export default 1')
  await put('force-app/node_modules/A.cls', 'x')
  await put('force-app/.hidden/A.cls', 'x')
  await put('extra/notes.md', '# hi')
  await put('secret.txt', 'top secret')
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('classifyContent', () => {
  it('classifies text, binary, invalid UTF-8, and too large', () => {
    expect(classifyContent(Buffer.from('héllo'), 6)).toBe('text')
    expect(classifyContent(Buffer.from([0x61, 0x00, 0x62]), 3)).toBe('binary')
    expect(classifyContent(Buffer.from([0xff, 0xfe, 0x41]), 3)).toBe('binary')
    expect(classifyContent(Buffer.from('a'), MAX_VIEW_BYTES + 1)).toBe('too_large')
    expect(classifyContent(Buffer.from('a'), MAX_VIEW_BYTES)).toBe('text')
  })

  it('accepts a multi-byte character cut at the 8 KB boundary', () => {
    const bytes = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from('é')])
    expect(classifyContent(bytes, bytes.length)).toBe('text')
  })

  it('ignores a NUL byte after the first 8 KB', () => {
    const bytes = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0])])
    expect(classifyContent(bytes, bytes.length)).toBe('text')
  })
})

describe('languageForPath', () => {
  it.each([
    ['a/A.cls', 'apex'],
    ['T.trigger', 'apex'],
    ['P.page', 'html'],
    ['C.component', 'html'],
    ['x.js', 'javascript'],
    ['x.ts', 'typescript'],
    ['x.html', 'html'],
    ['x.css', 'css'],
    ['A.cls-meta.xml', 'xml'],
    ['x.xml', 'xml'],
    ['x.json', 'json'],
    ['x.yaml', 'yaml'],
    ['x.yml', 'yaml'],
    ['README.md', 'markdown'],
    ['x.txt', 'text'],
    ['Makefile', 'text'],
  ])('%s → %s', (file, lang) => {
    expect(languageForPath(file)).toBe(lang)
  })
})

describe('listDir', () => {
  it('lists the Package_Directories for the empty path', async () => {
    expect(await listDir(project, '')).toEqual([
      { name: 'extra', path: 'extra', kind: 'dir' },
      { name: 'force-app', path: 'force-app', kind: 'dir' },
    ])
  })

  it('lists folders first, with sizes and change marks, including deleted files', async () => {
    const entries = await listDir(project, 'force-app/main/default/classes', {
      changes: [
        {
          files: [
            { path: 'force-app/main/default/classes/A.cls', class: 'modified' },
            { path: 'force-app/main/default/classes/Gone.cls', class: 'deleted' },
          ],
        },
      ],
    })
    expect(entries).toEqual([
      { name: 'A.cls', path: 'force-app/main/default/classes/A.cls', kind: 'file', size: 17, changeKind: 'modified' },
      { name: 'A.cls-meta.xml', path: 'force-app/main/default/classes/A.cls-meta.xml', kind: 'file', size: 7 },
      { name: 'Gone.cls', path: 'force-app/main/default/classes/Gone.cls', kind: 'file', changeKind: 'deleted' },
    ])
    expect((await listDir(project, 'force-app/main/default')).map((e) => e.name)).toEqual(['classes', 'lwc'])
  })

  it('rejects paths outside the Package_Directories', async () => {
    await expect(listDir(project, '.')).resolves.toHaveLength(2)
    await expect(listDir(project, '..')).rejects.toMatchObject({ code: 'outside_package' })
    await expect(listDir(project, 'force-app/../..')).rejects.toBeInstanceOf(FilesError)
    await expect(listDir(project, 'force-app/missing')).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('searchFiles', () => {
  it('matches base names and paths ignoring case, skipping node_modules and dot-folders', async () => {
    expect(await searchFiles(project, 'a.CLS')).toEqual([
      'force-app/main/default/classes/A.cls',
      'force-app/main/default/classes/A.cls-meta.xml',
    ])
    expect(await searchFiles(project, 'lwc/card')).toEqual(['force-app/main/default/lwc/card/card.js'])
    expect(await searchFiles(project, 'secret')).toEqual([])
    expect(await searchFiles(project, '   ')).toEqual([])
  })

  it('stops at the limit', async () => {
    expect(await searchFiles(project, '.', 1)).toHaveLength(1)
  })
})

describe('readFileView', () => {
  it('returns text, language, and component info', async () => {
    const view = await readFileView(project, 'force-app/main/default/classes/A.cls', {
      changes: [{ files: [{ path: 'force-app/main/default/classes/A.cls', class: 'added' }] }],
    })
    expect(view).toEqual({
      path: 'force-app/main/default/classes/A.cls',
      size: 17,
      kind: 'text',
      language: 'apex',
      text: 'public class A {}',
      changeKind: 'added',
      component: {
        type: 'ApexClass',
        fullName: 'A',
        displayName: 'A',
        namespace: null,
        files: ['force-app/main/default/classes/A.cls', 'force-app/main/default/classes/A.cls-meta.xml'],
      },
    })
  })

  it('omits contents for binary and large files', async () => {
    await put('extra/img.png', Buffer.from([0x89, 0x50, 0x00, 0x01]))
    await put('extra/big.txt', Buffer.alloc(MAX_VIEW_BYTES + 1, 0x61))
    const bin = await readFileView(project, 'extra/img.png')
    expect(bin).toEqual({ path: 'extra/img.png', size: 4, kind: 'binary', language: 'text' })
    const big = await readFileView(project, 'extra/big.txt')
    expect(big.kind).toBe('too_large')
    expect(big.size).toBe(MAX_VIEW_BYTES + 1)
    expect(big.text).toBeUndefined()
  })

  it('rejects files outside the Package_Directories, including through a link', async () => {
    await expect(readFileView(project, 'secret.txt')).rejects.toMatchObject({ code: 'outside_package' })
    await expect(readFileView(project, 'sfdx-project.json')).rejects.toMatchObject({ code: 'outside_package' })
    await expect(readFileView(project, 'force-app')).rejects.toMatchObject({ code: 'not_a_file' })
    await mkdir(path.join(root, 'outside'))
    await writeFile(path.join(root, 'outside', 'x.txt'), 'x')
    await symlink(path.join(root, 'outside'), path.join(root, 'force-app', 'link'), 'junction')
    await expect(readFileView(project, 'force-app/link/x.txt')).rejects.toMatchObject({ code: 'outside_package' })
    expect((await listDir(project, 'force-app')).map((e) => e.name)).not.toContain('link')
  })
})
