import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { componentIdToFiles, filePathToComponentId } from './component-map'
import type { PackageDirectory } from './sfdx-project'

describe('filePathToComponentId', () => {
  it.each([
    ['main/default/classes/X.cls', 'ApexClass:X'],
    ['main/default/classes/X.cls-meta.xml', 'ApexClass:X'],
    ['main/default/triggers/T.trigger', 'ApexTrigger:T'],
    ['main/default/triggers/T.trigger-meta.xml', 'ApexTrigger:T'],
    ['main/default/pages/P.page', 'ApexPage:P'],
    ['main/default/pages/P.page-meta.xml', 'ApexPage:P'],
    ['main/default/lwc/x/x.js', 'LightningComponentBundle:x'],
    ['main/default/lwc/x/x.js-meta.xml', 'LightningComponentBundle:x'],
    ['main/default/lwc/x/x.html', 'LightningComponentBundle:x'],
    ['main/default/lwc/x/__tests__/x.test.js', 'LightningComponentBundle:x'],
    ['main/default/flows/F.flow-meta.xml', 'Flow:F'],
    ['main/default/objects/Acc__c/Acc__c.object-meta.xml', 'CustomObject:Acc__c'],
    ['main/default/objects/Acc__c/fields/F__c.field-meta.xml', 'CustomField:Acc__c.F__c'],
    ['main/default/objects/Acc__c/validationRules/R.validationRule-meta.xml', 'ValidationRule:Acc__c.R'],
    ['main/default/permissionsets/PS.permissionset-meta.xml', 'PermissionSet:PS'],
    ['classes/X.cls', 'ApexClass:X'],
    ['main\\default\\classes\\X.cls', 'ApexClass:X'],
  ])('maps %s to %s', (rel, id) => {
    expect(filePathToComponentId(rel)).toBe(id)
  })

  it.each([
    'README.md',
    'main/default/classes/notes.txt',
    'main/default/classes/.cls',
    'main/default/lwc/x',
    'main/default/lwc/.eslintrc.json',
    'main/default/objects/Acc__c/listViews/All.listView-meta.xml',
    'main/default/objects/Acc__c/Other.object-meta.xml',
    'main/default/layouts/Acc__c-Layout.layout-meta.xml',
    '../classes/X.cls',
    '',
  ])('maps %s to null', (rel) => {
    expect(filePathToComponentId(rel)).toBeNull()
  })
})

describe('componentIdToFiles', () => {
  let root: string

  async function put(rel: string): Promise<void> {
    const abs = path.join(root, rel)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, 'x')
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'od-cmap-')))
    await put('force-app/main/default/classes/X.cls')
    await put('force-app/main/default/classes/X.cls-meta.xml')
    await put('force-app/main/default/classes/Y.cls')
    await put('force-app/main/default/lwc/card/card.js')
    await put('force-app/main/default/lwc/card/card.js-meta.xml')
    await put('force-app/main/default/lwc/card/__tests__/card.test.js')
    await put('extra/main/default/classes/Z.cls')
    await put('extra/main/default/classes/Z.cls-meta.xml')
    await put('outside/classes/Z.cls')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const dirs: PackageDirectory[] = [
    { path: 'force-app', default: true },
    { path: 'extra', default: false },
  ]

  it('returns the main file and meta sibling, relative to the root', async () => {
    expect(await componentIdToFiles(root, dirs, 'ApexClass:X')).toEqual([
      'force-app/main/default/classes/X.cls',
      'force-app/main/default/classes/X.cls-meta.xml',
    ])
  })

  it('returns every file of an LWC bundle', async () => {
    expect(await componentIdToFiles(root, dirs, 'LightningComponentBundle:card')).toEqual([
      'force-app/main/default/lwc/card/__tests__/card.test.js',
      'force-app/main/default/lwc/card/card.js',
      'force-app/main/default/lwc/card/card.js-meta.xml',
    ])
  })

  it('finds components in any package directory but not outside them', async () => {
    expect(await componentIdToFiles(root, dirs, 'ApexClass:Z')).toEqual([
      'extra/main/default/classes/Z.cls',
      'extra/main/default/classes/Z.cls-meta.xml',
    ])
  })

  it('returns an empty list for absent, unsupported, or malformed ids and missing dirs', async () => {
    expect(await componentIdToFiles(root, dirs, 'ApexClass:Missing')).toEqual([])
    expect(await componentIdToFiles(root, dirs, 'Layout:X')).toEqual([])
    expect(await componentIdToFiles(root, dirs, 'ApexClass')).toEqual([])
    expect(await componentIdToFiles(root, [{ path: 'nope', default: true }], 'ApexClass:X')).toEqual([])
  })

  it('rejects a package directory outside the root', async () => {
    await expect(componentIdToFiles(root, [{ path: '../elsewhere', default: true }], 'ApexClass:X')).rejects.toThrow()
  })
})
