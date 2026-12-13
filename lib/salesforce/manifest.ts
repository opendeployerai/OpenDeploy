import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { SFDX_PROJECT_JSON } from './staging'

/**
 * `package.xml` manifests for retrieves whose `--metadata` arguments would not fit on the command
 * line. Ids are `Type:FullName` change ids that the caller has already validated.
 */

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char])
}

function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => {
    switch (name) {
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        return '&'
    }
  })
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** package.xml for `ids` (already validated `Type:FullName`), grouped by type, sorted, XML-escaped. */
export function buildPackageXml(ids: readonly string[], apiVersion: string): string {
  const byType = new Map<string, Set<string>>()
  for (const id of ids) {
    // Same split as `parseChangeId`: the first colon separates the type from the full name.
    const separator = id.indexOf(':')
    const type = id.slice(0, separator)
    const member = id.slice(separator + 1)
    let members = byType.get(type)
    if (!members) {
      members = new Set()
      byType.set(type, members)
    }
    members.add(member)
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Package xmlns="http://soap.sforce.com/2006/04/metadata">',
  ]
  for (const type of [...byType.keys()].sort(compare)) {
    lines.push('    <types>')
    for (const member of [...byType.get(type)!].sort(compare)) {
      lines.push(`        <members>${escapeXml(member)}</members>`)
    }
    lines.push(`        <name>${escapeXml(type)}</name>`)
    lines.push('    </types>')
  }
  lines.push(`    <version>${escapeXml(apiVersion)}</version>`)
  lines.push('</Package>')
  return `${lines.join('\n')}\n`
}

/** Inverse used by tests: the `Type:FullName` ids a package.xml lists. */
export function parsePackageXml(xml: string): string[] {
  const ids: string[] = []
  for (const block of xml.matchAll(/<types>([\s\S]*?)<\/types>/g)) {
    const body = block[1]
    const name = /<name>([\s\S]*?)<\/name>/.exec(body)
    if (!name) continue
    const type = unescapeXml(name[1])
    for (const member of body.matchAll(/<members>([\s\S]*?)<\/members>/g)) {
      ids.push(`${type}:${unescapeXml(member[1])}`)
    }
  }
  return ids
}

/** Writes `<stagingProject>/manifests/<uuid>.xml` and returns its absolute path. */
export async function writeManifest(
  stagingProject: string,
  ids: readonly string[],
  uuid: () => string = randomUUID,
): Promise<string> {
  const dir = path.join(path.resolve(stagingProject), 'manifests')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${uuid()}.xml`)
  await writeFile(file, buildPackageXml(ids, SFDX_PROJECT_JSON.sourceApiVersion), 'utf8')
  return file
}
