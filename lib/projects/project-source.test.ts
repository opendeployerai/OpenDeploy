import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compareChange } from '@/lib/salesforce/compare'
import { copySelectionIntoStaging, hashSelectionFiles, NOT_IN_PROJECT_MESSAGE, readProjectChangeFiles } from './project-source'
import type { PackageDirectory } from './sfdx-project'

const PACKAGES: PackageDirectory[] = [
  { path: 'force-app', default: true },
  { path: 'extra/pkg', default: false },
]

describe('project source', () => {
  let tmp: string
  let root: string
  let dest: string

  async function put(base: string, rel: string, content: string): Promise<void> {
    const file = path.join(base, ...rel.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content, 'utf8')
  }

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-project-source-')))
    root = path.join(tmp, 'project')
    dest = path.join(tmp, 'staging', 'source')
    await mkdir(root, { recursive: true })
    await put(root, 'force-app/main/default/classes/A.cls', 'public class A {}\n')
    await put(root, 'force-app/main/default/classes/A.cls-meta.xml', '<meta/>\n')
    await put(root, 'force-app/main/default/lwc/w/w.js', 'export default 1\n')
    await put(root, 'force-app/main/default/lwc/w/w.html', '<template></template>\n')
    await put(root, 'extra/pkg/main/default/flows/F.flow-meta.xml', '<Flow/>\n')
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  describe('readProjectChangeFiles', () => {
    it('keys each file by its package-relative path, like a retrieve output folder', async () => {
      const result = await readProjectChangeFiles(root, PACKAGES, ['ApexClass:A', 'LightningComponentBundle:w'])
      expect(result.problems.size).toBe(0)
      expect(result.files.get('ApexClass:A')).toEqual(
        new Map([
          ['main/default/classes/A.cls', 'public class A {}\n'],
          ['main/default/classes/A.cls-meta.xml', '<meta/>\n'],
        ]),
      )
      expect([...result.files.get('LightningComponentBundle:w')!.keys()]).toEqual([
        'main/default/lwc/w/w.html',
        'main/default/lwc/w/w.js',
      ])
    })

    it('finds a Change in a non-default package directory', async () => {
      const result = await readProjectChangeFiles(root, PACKAGES, ['Flow:F'])
      expect(result.files.get('Flow:F')).toEqual(new Map([['main/default/flows/F.flow-meta.xml', '<Flow/>\n']]))
    })

    it('records a problem for a Change with no files and still reads the others', async () => {
      const result = await readProjectChangeFiles(root, PACKAGES, ['ApexClass:Gone', 'ApexClass:A', 'Bogus'])
      expect(result.problems.get('ApexClass:Gone')).toBe(NOT_IN_PROJECT_MESSAGE)
      expect(result.problems.get('Bogus')).toBe(NOT_IN_PROJECT_MESSAGE)
      expect(result.files.has('ApexClass:Gone')).toBe(false)
      expect(result.files.get('ApexClass:A')?.size).toBe(2)
    })

    it('compares like for like against a target map keyed the same way', async () => {
      const { files } = await readProjectChangeFiles(root, PACKAGES, ['ApexClass:A'])
      const target = new Map([
        ['main/default/classes/A.cls', 'public class A {}\n'],
        ['main/default/classes/A.cls-meta.xml', '<meta/>\n'],
      ])
      expect(compareChange(files.get('ApexClass:A')!, target).status).toBe('unchanged')
    })
  })

  describe('hashSelectionFiles', () => {
    it('reports a later component as missing once all its files are gone, whatever its position', async () => {
      const ids = ['Flow:F', 'ApexClass:A']
      expect((await hashSelectionFiles(root, PACKAGES, ids)).missing).toEqual([])

      // Only the .cls is removed: the -meta.xml is still a file of the component, so it is not missing.
      await rm(path.join(root, 'force-app', 'main', 'default', 'classes', 'A.cls'))
      expect((await hashSelectionFiles(root, PACKAGES, ids)).missing).toEqual([])

      await rm(path.join(root, 'force-app', 'main', 'default', 'classes', 'A.cls-meta.xml'))
      expect((await hashSelectionFiles(root, PACKAGES, ids)).missing).toEqual(['ApexClass:A'])
    })
  })

  describe('copySelectionIntoStaging', () => {
    it('copies every selected file into the package-relative layout and reports missing ids', async () => {
      const result = await copySelectionIntoStaging(
        root,
        PACKAGES,
        ['ApexClass:A', 'ApexClass:Gone', 'Flow:F', 'LightningComponentBundle:w', 'ApexClass:A'],
        dest,
      )
      expect(result).toEqual({
        copied: ['ApexClass:A', 'Flow:F', 'LightningComponentBundle:w'],
        missing: ['ApexClass:Gone'],
      })
      for (const rel of [
        'main/default/classes/A.cls',
        'main/default/classes/A.cls-meta.xml',
        'main/default/lwc/w/w.js',
        'main/default/lwc/w/w.html',
        'main/default/flows/F.flow-meta.xml',
      ]) {
        expect(existsSync(path.join(dest, ...rel.split('/')))).toBe(true)
      }
      expect(await readFile(path.join(dest, 'main', 'default', 'classes', 'A.cls'), 'utf8')).toBe('public class A {}\n')
    })

    it('copies only the selected components', async () => {
      await copySelectionIntoStaging(root, PACKAGES, ['Flow:F'], dest)
      expect(existsSync(path.join(dest, 'main', 'default', 'classes'))).toBe(false)
      expect(existsSync(path.join(dest, 'main', 'default', 'lwc'))).toBe(false)
    })

    it('leaves the project files in place', async () => {
      await copySelectionIntoStaging(root, PACKAGES, ['ApexClass:A'], dest)
      expect(await readFile(path.join(root, 'force-app', 'main', 'default', 'classes', 'A.cls'), 'utf8')).toBe(
        'public class A {}\n',
      )
    })
  })
})
