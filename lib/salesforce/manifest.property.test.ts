import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { METADATA_ID } from './args'
import { buildPackageXml, parsePackageXml } from './manifest'
import { SUPPORTED_METADATA_TYPES } from './metadata-types'
// Feature: compare-retrieve-errors, Property 2
// Manifest round trip: parsePackageXml(buildPackageXml(ids, v)) returns the same set of ids, and
// the XML is well formed with types and members sorted.
// **Validates: Requirements 2.1, 3.2**

/* ---------------------------------------------------------- generators */

/** Supported types most of the time, plus arbitrary type names the id pattern also accepts. */
const typeArb = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom<string>(...SUPPORTED_METADATA_TYPES) },
  { weight: 1, arbitrary: fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,20}$/) },
)
const fullNameArb = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,59}$/)
const validIdArb = fc.tuple(typeArb, fullNameArb).map(([type, name]) => `${type}:${name}`)

/** Ids may repeat, so the set semantics of the manifest are exercised too. */
const validIdsArb = fc.array(validIdArb, { minLength: 1, maxLength: 60 })

/**
 * Full names containing XML-special characters. They do not match METADATA_ID, but the builder
 * escapes them anyway, so the round trip and well-formedness must still hold.
 */
const specialFullNameArb = fc
  .array(fc.constantFrom('a', 'Z', '0', '_', '.', '/', '-', ' ', ':', '&', '<', '>', '"', "'", ';'), {
    minLength: 1,
    maxLength: 30,
  })
  .map((chars) => chars.join(''))
const specialIdsArb = fc.array(
  fc.tuple(typeArb, specialFullNameArb).map(([type, name]) => `${type}:${name}`),
  { minLength: 1, maxLength: 30 },
)

const versionArb = fc.constantFrom('62.0', '61.0', '58.0')

/* ---------------------------------------------------------- XML checks */

type Element = { name: string; children: Element[]; text: string }

const ENTITY = /^&(amp|lt|gt|quot|apos);/

/**
 * Minimal well-formedness check for the subset of XML a package.xml uses: one prolog, elements
 * without attributes except the root `xmlns`, and escaped text. Throws on anything malformed.
 */
function parseWellFormed(xml: string): Element {
  const prolog = '<?xml version="1.0" encoding="UTF-8"?>'
  if (!xml.startsWith(prolog)) throw new Error('missing XML prolog')
  const body = xml.slice(prolog.length)
  const root: Element = { name: '#document', children: [], text: '' }
  const stack: Element[] = [root]
  let i = 0
  while (i < body.length) {
    if (body[i] === '<') {
      const end = body.indexOf('>', i)
      if (end < 0) throw new Error(`unterminated tag at ${i}`)
      const tag = body.slice(i + 1, end)
      if (tag.startsWith('/')) {
        const name = tag.slice(1)
        const open = stack.pop()
        if (!open || open.name !== name) throw new Error(`unbalanced </${name}>`)
      } else {
        const match = /^([A-Za-z][A-Za-z0-9]*)(?: xmlns="[^"<>&]*")?$/.exec(tag)
        if (!match) throw new Error(`malformed tag <${tag}>`)
        const element: Element = { name: match[1], children: [], text: '' }
        stack[stack.length - 1].children.push(element)
        stack.push(element)
      }
      i = end + 1
    } else {
      const char = body[i]
      if (char === '>') throw new Error(`raw > in text at ${i}`)
      if (char === '&') {
        const entity = ENTITY.exec(body.slice(i))
        if (!entity) throw new Error(`raw & in text at ${i}`)
        stack[stack.length - 1].text += body.slice(i, i + entity[0].length)
        i += entity[0].length
        continue
      }
      stack[stack.length - 1].text += char
      i += 1
    }
  }
  if (stack.length !== 1) throw new Error(`unclosed <${stack[stack.length - 1].name}>`)
  if (root.text.trim() !== '') throw new Error('text outside the root element')
  if (root.children.length !== 1) throw new Error('expected exactly one root element')
  return root.children[0]
}

const unescape = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

const isSorted = (values: string[]) => values.every((v, k) => k === 0 || values[k - 1] < v)

const sortedUnique = (ids: readonly string[]) => [...new Set(ids)].sort()

/** Asserts the package.xml shape, sort order, and version, and the type names it lists. */
function checkStructure(xml: string, ids: readonly string[], version: string): void {
  const pkg = parseWellFormed(xml)
  expect(pkg.name).toBe('Package')

  const types = pkg.children.filter((c) => c.name === 'types')
  const versions = pkg.children.filter((c) => c.name === 'version')
  expect(types.length + versions.length).toBe(pkg.children.length)
  expect(versions).toHaveLength(1)
  expect(pkg.children[pkg.children.length - 1].name).toBe('version')
  expect(unescape(versions[0].text)).toBe(version)

  const typeNames: string[] = []
  for (const block of types) {
    const names = block.children.filter((c) => c.name === 'name')
    const members = block.children.filter((c) => c.name === 'members')
    expect(names).toHaveLength(1)
    expect(members.length + 1).toBe(block.children.length)
    expect(members.length).toBeGreaterThan(0)
    const memberNames = members.map((m) => unescape(m.text))
    expect(isSorted(memberNames)).toBe(true)
    typeNames.push(unescape(names[0].text))
  }
  expect(isSorted(typeNames)).toBe(true)

  const expectedTypes = [...new Set(ids.map((id) => id.slice(0, id.indexOf(':'))))].sort()
  expect(typeNames).toEqual(expectedTypes)
}

/* ---------------------------------------------------------- properties */

describe('Property 2: manifest round trip', () => {
  it('round-trips any set of valid change ids into well-formed, sorted XML', () => {
    fc.assert(
      fc.property(validIdsArb, versionArb, (ids, version) => {
        for (const id of ids) expect(METADATA_ID.test(id)).toBe(true)
        const xml = buildPackageXml(ids, version)
        checkStructure(xml, ids, version)
        expect(sortedUnique(parsePackageXml(xml))).toEqual(sortedUnique(ids))
        // The parser lists each id once, because the builder de-duplicates members.
        expect(parsePackageXml(xml)).toHaveLength(new Set(ids).size)
      }),
      { numRuns: 200 },
    )
  })

  it('escapes XML-special characters so the round trip and well-formedness still hold', () => {
    fc.assert(
      fc.property(specialIdsArb, versionArb, (ids, version) => {
        const xml = buildPackageXml(ids, version)
        checkStructure(xml, ids, version)
        expect(sortedUnique(parsePackageXml(xml))).toEqual(sortedUnique(ids))
      }),
      { numRuns: 200 },
    )
  })

  it('does not depend on the order of the input ids', () => {
    fc.assert(
      fc.property(
        validIdsArb.chain((ids) => fc.tuple(fc.constant(ids), fc.shuffledSubarray(ids, { minLength: ids.length }))),
        versionArb,
        ([ids, shuffled], version) => {
          expect(buildPackageXml(shuffled, version)).toBe(buildPackageXml(ids, version))
        },
      ),
      { numRuns: 100 },
    )
  })
})
