import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseSfdxProject } from './sfdx-project'

// Feature: local-projects-and-version-control, Property 2
// sfdx-project.json parsing selects the default package directory.
// **Validates: Requirements 1.2, 5.6**

const segmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/)
const canonicalPathArb = fc.array(segmentArb, { minLength: 1, maxLength: 3 }).map((s) => s.join('/'))

/** A canonical path written the way a user might: `./` prefix, `\` separators, trailing slash. */
const decoratedPathArb = fc
  .record({
    canonical: canonicalPathArb,
    dotPrefix: fc.boolean(),
    backslashes: fc.boolean(),
    trailingSlash: fc.boolean(),
  })
  .map(({ canonical, dotPrefix, backslashes, trailingSlash }) => {
    let raw = canonical
    if (dotPrefix) raw = `./${raw}`
    if (trailingSlash) raw = `${raw}/`
    if (backslashes) raw = raw.replace(/\//g, '\\')
    return { canonical, raw }
  })

// Only the literal `true` marks a default; other values must not.
const defaultFlagArb = fc.option(fc.constantFrom<unknown>(true, false, 'true', 1, null), { nil: undefined })

type Entry =
  | { kind: 'valid'; canonical: string; markedDefault: boolean; json: Record<string, unknown> }
  | { kind: 'invalid'; json: unknown }

const validEntryArb: fc.Arbitrary<Entry> = fc
  .record({ path: decoratedPathArb, flag: defaultFlagArb })
  .map(({ path, flag }) => {
    const json: Record<string, unknown> = { path: path.raw }
    if (flag !== undefined) json.default = flag
    return { kind: 'valid', canonical: path.canonical, markedDefault: flag === true, json }
  })

// Entries the parser must skip: no string path, or a path that normalizes to ''.
const invalidEntryArb: fc.Arbitrary<Entry> = fc
  .constantFrom<unknown>(
    { path: 42, default: true },
    { default: true },
    { path: '.', default: true },
    { path: './', default: true },
    { path: '   ' },
    'force-app',
    null,
  )
  .map((json) => ({ kind: 'invalid', json }))

const projectArb = fc
  .array(fc.oneof({ weight: 3, arbitrary: validEntryArb }, { weight: 1, arbitrary: invalidEntryArb }), {
    maxLength: 8,
  })
  .filter((entries) => entries.some((e) => e.kind === 'valid'))

describe('Property 2: sfdx-project.json parsing selects the default package directory', () => {
  it('picks the first default:true entry, else the first entry, and lists every valid directory', () => {
    fc.assert(
      fc.property(projectArb, fc.boolean(), (entries, withApiVersion) => {
        const data: Record<string, unknown> = { packageDirectories: entries.map((e) => e.json) }
        if (withApiVersion) data.sourceApiVersion = '62.0'

        const result = parseSfdxProject(JSON.stringify(data))
        expect(result.ok).toBe(true)
        if (!result.ok) return
        const { project } = result

        const valid = entries.filter((e): e is Extract<Entry, { kind: 'valid' }> => e.kind === 'valid')
        const marked = valid.findIndex((e) => e.markedDefault)
        const expectedDefault = marked === -1 ? 0 : marked

        // Every listed (valid) directory appears, in order, normalized to `/`.
        expect(project.packageDirectories.map((d) => d.path)).toEqual(valid.map((e) => e.canonical))
        for (const d of project.packageDirectories) expect(d.path).not.toContain('\\')

        // Exactly one entry carries the default flag, and it is the chosen one.
        expect(project.packageDirectories.map((d) => d.default)).toEqual(
          valid.map((_, i) => i === expectedDefault),
        )
        expect(project.defaultPackageDir).toEqual({ path: valid[expectedDefault].canonical, default: true })
        expect(project.sourceApiVersion).toBe(withApiVersion ? '62.0' : null)
      }),
      { numRuns: 200 },
    )
  })

  it('rejects projects with no usable package directory', () => {
    fc.assert(
      fc.property(fc.array(invalidEntryArb, { maxLength: 5 }), (entries) => {
        const result = parseSfdxProject(JSON.stringify({ packageDirectories: entries.map((e) => e.json) }))
        expect(result).toEqual({ ok: false, reason: 'no_package_directories' })
      }),
      { numRuns: 100 },
    )
  })
})
