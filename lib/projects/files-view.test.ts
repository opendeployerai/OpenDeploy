import { describe, expect, it } from 'vitest'
import { ancestorDirs, baseName, contentNotice, formatFileSize, parentDir, siblingFiles } from './files-view'

describe('ancestorDirs', () => {
  it('lists every folder leading to the file, shortest first', () => {
    expect(ancestorDirs('force-app/main/default/classes/A.cls')).toEqual([
      'force-app',
      'force-app/main',
      'force-app/main/default',
      'force-app/main/default/classes',
    ])
  })

  it('is empty without a path or for a top-level file', () => {
    expect(ancestorDirs(null)).toEqual([])
    expect(ancestorDirs('README.md')).toEqual([])
  })
})

describe('path parts', () => {
  it('splits a path into folder and name', () => {
    expect(baseName('a/b/c.cls')).toBe('c.cls')
    expect(parentDir('a/b/c.cls')).toBe('a/b')
    expect(parentDir('c.cls')).toBe('')
  })
})

describe('formatFileSize', () => {
  it('uses bytes, KB, and MB', () => {
    expect(formatFileSize(1)).toBe('1 byte')
    expect(formatFileSize(512)).toBe('512 bytes')
    expect(formatFileSize(2048)).toBe('2.0 KB')
    expect(formatFileSize(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})

describe('contentNotice', () => {
  it('gives size and type for binary and too-large files (R5.8)', () => {
    expect(contentNotice({ kind: 'binary', size: 2048, path: 'force-app/static/logo.png' })).toEqual({
      title: 'This file contains binary data, so its contents are not shown.',
      size: '2.0 KB',
      type: 'Binary file (.png)',
    })
    expect(contentNotice({ kind: 'too_large', size: 3 * 1024 * 1024, path: 'force-app/data' })).toMatchObject({
      size: '3.0 MB',
      type: 'Large file',
    })
  })

  it('is null for a text file', () => {
    expect(contentNotice({ kind: 'text', size: 10, path: 'a.cls' })).toBeNull()
  })
})

describe('siblingFiles', () => {
  it('lists the component files other than the open one (R5.6)', () => {
    const component = { type: 'ApexClass', fullName: 'A', displayName: 'A', namespace: null, files: ['c/A.cls', 'c/A.cls-meta.xml'] }
    expect(siblingFiles({ path: 'c/A.cls', component })).toEqual(['c/A.cls-meta.xml'])
    expect(siblingFiles({ path: 'c/A.cls' })).toEqual([])
  })
})
