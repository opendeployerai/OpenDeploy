import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPackageXml, parsePackageXml, writeManifest } from './manifest'
import { SFDX_PROJECT_JSON } from './staging'

describe('buildPackageXml', () => {
  it('groups members by type, sorts types and members, and splits at the first colon', () => {
    const xml = buildPackageXml(
      ['Report:Folder/Name', 'Layout:Account-Account Layout', 'CustomField:Account.X__c', 'CustomField:Account.A__c'],
      '62.0',
    )
    expect(xml).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<Package xmlns="http://soap.sforce.com/2006/04/metadata">',
        '    <types>',
        '        <members>Account.A__c</members>',
        '        <members>Account.X__c</members>',
        '        <name>CustomField</name>',
        '    </types>',
        '    <types>',
        '        <members>Account-Account Layout</members>',
        '        <name>Layout</name>',
        '    </types>',
        '    <types>',
        '        <members>Folder/Name</members>',
        '        <name>Report</name>',
        '    </types>',
        '    <version>62.0</version>',
        '</Package>',
        '',
      ].join('\n'),
    )
  })

  it('lists a repeated id once', () => {
    const xml = buildPackageXml(['ApexClass:Foo', 'ApexClass:Foo'], '62.0')
    expect(xml.match(/<members>Foo<\/members>/g)).toHaveLength(1)
  })

  it('escapes XML special characters and parses them back', () => {
    const ids = [`CustomObject:A&B<C>"D'E`]
    const xml = buildPackageXml(ids, '62.0')
    expect(xml).toContain('<members>A&amp;B&lt;C&gt;&quot;D&apos;E</members>')
    expect(xml).not.toMatch(/<members>[^<]*[<>"'][^<]*<\/members>/)
    expect(parsePackageXml(xml)).toEqual(ids)
  })
})

describe('parsePackageXml', () => {
  it('returns the Type:FullName ids a manifest lists', () => {
    const ids = ['CustomField:Account.X__c', 'Layout:Account-Account Layout', 'Report:Folder/Name']
    expect(parsePackageXml(buildPackageXml(ids, '62.0')).sort()).toEqual([...ids].sort())
  })
})

describe('writeManifest', () => {
  let project: string
  beforeEach(async () => {
    project = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-manifest-'))
  })
  afterEach(async () => {
    await rm(project, { recursive: true, force: true })
  })

  it('writes <stagingProject>/manifests/<uuid>.xml with the project API version', async () => {
    const ids = ['Flow:My_Flow', 'CustomField:Account.X__c']
    const file = await writeManifest(project, ids, () => 'fixed-id')
    expect(file).toBe(path.join(path.resolve(project), 'manifests', 'fixed-id.xml'))
    expect(path.isAbsolute(file)).toBe(true)
    const xml = await readFile(file, 'utf8')
    expect(xml).toBe(buildPackageXml(ids, SFDX_PROJECT_JSON.sourceApiVersion))
    expect(xml).toContain(`<version>${SFDX_PROJECT_JSON.sourceApiVersion}</version>`)
  })

  it('uses a generated UUID by default', async () => {
    const file = await writeManifest(project, ['Flow:My_Flow'])
    expect(path.basename(file)).toMatch(/^[0-9a-f-]{36}\.xml$/)
  })
})
