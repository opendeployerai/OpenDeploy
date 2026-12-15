/**
 * Property 22: Agent outputs carry no field values.
 *
 * **Validates: Requirements 14.6**
 *
 * For all generated runs, steps, comparisons, and plans whose record values
 * are random marker strings, `agentRunView`, `agentComparisonView`, and
 * `agentPlanView` return none of the markers. Markers are placed where record
 * values reach these objects: in error messages in any wording (Salesforce
 * shapes, custom validation free text, and text with no status code, with
 * markers in any case, quoted or not, around `:`, `;`, and line breaks), in
 * nested messages of OpenDeploy templates, in Dry_Run problems and
 * excluded-field reasons, in plan filter conditions and fixed masking values,
 * in Error_File paths, and in comparison filters, keys, and differences.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { agentComparisonView, agentPlanView, agentRunView } from './agent-views'
import type { ComparisonView } from './service-comparisons'
import type { DryRunReport, MigrationPlan, MigrationRun, RunStep } from './types'

const RUNS = { numRuns: 200 }

/** A marker no structural string (ids, names, codes, `<value>`) contains. */
const markerArb = fc.stringMatching(/^[a-z0-9]{6}$/).map((s) => `MK9${s}`)

/** A record value around a marker, in the shapes Salesforce reports, sometimes upper case. */
const valueArb = fc
  .tuple(markerArb, fc.constantFrom('', ' Corp', '@acme.test', ' Big Deal', '-01', '.5'), fc.boolean())
  .map(([raw, suffix, upper]) => {
    const marker = upper ? raw.toUpperCase() : raw
    return { marker, value: `${marker}${suffix}` }
  })

const CODES = ['STRING_TOO_LONG', 'INVALID_EMAIL_ADDRESS', 'FIELD_CUSTOM_VALIDATION_EXCEPTION', 'INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST'] as const
const FIELDS = ['Name', 'Email', 'StageName', 'Amount', 'Ext__c'] as const
const PHRASES = [
  'data value too large',
  'Data Value Too Large',
  'value not of required type',
  'bad value for restricted picklist field',
  'bad value for picklist field',
  'invalid email address',
  'id value of incorrect type',
  'invalid cross reference id',
  'invalid date',
  'invalid date/time',
  'invalid number',
  'invalid value',
  'value',
] as const

type Message = { text: string; markers: string[] }

/** A value in single, double, or back quotes, after a space or punctuation. */
const quotedArb: fc.Arbitrary<Message> = fc
  .record({
    code: fc.constantFrom(...CODES),
    field: fc.constantFrom(...FIELDS),
    lead: fc.constantFrom('Account lookup', 'Row', 'Name', 'value is', "The record doesn't match"),
    sep: fc.constantFrom(' ', ' (', ': ', '=', ', ', ' ['),
    quote: fc.constantFrom("'", '"', '`'),
    value: valueArb,
    tail: fc.constantFrom('', ' has no match in the target', ' is not unique', " doesn't exist"),
  })
  .map(({ code, field, lead, sep, quote, value, tail }) => ({
    text: `${code}:${field}: ${lead}${sep}${quote}${value.value}${quote}${tail}`,
    markers: [value.marker],
  }))

/** A value after a listed Salesforce phrase, up to ` (max ...`, `;`, a line break, or the end. */
const phraseArb: fc.Arbitrary<Message> = fc
  .record({
    code: fc.constantFrom(...CODES),
    field: fc.constantFrom(...FIELDS),
    phrase: fc.constantFrom(...PHRASES),
    value: valueArb,
    end: fc.constantFrom('', ' (max length=80)', '; next', '\nmore'),
  })
  .map(({ code, field, phrase, value, end }) => ({
    text: `${code}:${field}: ${phrase}: ${value.value}${end}`,
    markers: [value.marker],
  }))

/** A word of free text, such as a custom validation message; some are field names. */
const wordArb = fc.constantFrom('Customer', 'is', 'blocked', 'please', 'call', 'the', 'team', 'value', 'Name', 'Email', "doesn't", '(see', 'note)', '#42', 'NOTE')

/** A marker as free text puts it: bare, quoted, bracketed, or before punctuation. */
const freeValueArb: fc.Arbitrary<Message> = fc
  .tuple(valueArb, fc.constantFrom('%', "'%'", '"%"', '`%`', '[%]', '(%)', '%:', '%;', '%,', '<%>', '%=1'))
  .map(([value, shape]) => ({ text: shape.replace('%', value.value), markers: [value.marker] }))

/** Free text of words and values in any order, joined by spaces and punctuation. */
const freeTextArb: fc.Arbitrary<Message> = fc
  .tuple(
    fc.array(
      fc.tuple(
        fc.oneof(wordArb.map((text): Message => ({ text, markers: [] })), freeValueArb),
        fc.constantFrom(' ', ': ', '; ', ', ', '\n', ' - ', ':'),
      ),
      { minLength: 1, maxLength: 6 },
    ),
    // At least one value in every free text, at a random position.
    freeValueArb,
    fc.nat(),
  )
  .map(([items, value, at]) => {
    const all: [Message, string][] = [...items]
    all.splice(at % (all.length + 1), 0, [value, ' '])
    return {
      text: all.map(([part, sep]) => `${part.text}${sep}`).join('').trim(),
      markers: all.flatMap(([part]) => part.markers),
    }
  })

/** Free text in Salesforce row-error shapes, with no status code, or nested in an OpenDeploy template. */
const freeArb: fc.Arbitrary<Message> = fc
  .record({
    code: fc.constantFrom(...CODES),
    field: fc.constantFrom(...FIELDS),
    free: freeTextArb,
    shape: fc.constantFrom('code:free:field', 'code:field: free', 'code:free', 'free', 'export'),
  })
  .map(({ code, field, free, shape }) => {
    const text =
      shape === 'code:free:field'
        ? `${code}:${free.text}:${field}`
        : shape === 'code:field: free'
          ? `${code}:${field}: ${free.text}`
          : shape === 'code:free'
            ? `${code}:${free.text}`
            : shape === 'free'
              ? free.text
              : `The export of Contact from the source org failed: ${code}:${free.text}`
    return { text, markers: free.markers }
  })

/** One to three message parts joined by `; ` or a line break. */
const messageArb: fc.Arbitrary<Message> = fc
  .tuple(fc.array(fc.oneof(quotedArb, phraseArb, freeArb), { minLength: 1, maxLength: 3 }), fc.constantFrom('; ', '\n'))
  .map(([parts, sep]) => ({ text: parts.map((p) => p.text).join(sep), markers: parts.flatMap((p) => p.markers) }))

/** A nullable message; `null` carries no markers. */
const maybeMessageArb: fc.Arbitrary<Message | null> = fc.option(messageArb, { nil: null })

const ISO = '2026-01-01T00:00:00.000Z'

const planArb = fc
  .record({
    filterValue: valueArb,
    maskValue: valueArb,
    hasFilter: fc.boolean(),
    upsert: fc.boolean(),
  })
  .map(({ filterValue, maskValue, hasFilter, upsert }) => {
    const plan: MigrationPlan = {
      id: 'p1',
      mode: 'sample',
      name: 'Seed',
      sourceEnvId: 'e1',
      targetEnvId: 'e2',
      createdAt: ISO,
      updatedAt: ISO,
      options: { skipMigrated: true },
      objects: [
        {
          object: 'Contact',
          fields: ['LastName', 'Email', 'AccountId'],
          filter: { condition: hasFilter ? `LastName = '${filterValue.value}'` : null, limit: 10 },
          operation: upsert ? { kind: 'upsert', externalIdField: 'Ext__c' } : { kind: 'insert' },
          lookupRules: { OwnerId: { kind: 'match', matchField: 'Username', fallback: 'blank' } },
          maskingRules: { LastName: { kind: 'fixed', value: maskValue.value }, Email: { kind: 'masked_email' } },
        },
      ],
    }
    return { plan, markers: [...(hasFilter ? [filterValue.marker] : []), maskValue.marker] }
  })

const dryRunArb: fc.Arbitrary<{ report: DryRunReport; markers: string[] }> = fc
  .record({ reason: messageArb, problems: fc.array(messageArb, { maxLength: 3 }) })
  .map(({ reason, problems }) => ({
    report: {
      objects: [
        {
          object: 'Contact',
          exported: 3,
          skipped: 0,
          wouldLoad: 2,
          wouldFail: 1,
          loadJobs: 1,
          excludedFields: [{ field: 'Email', status: 'incompatible', reason: reason.text }],
          deferredFields: ['ReportsToId'],
          lookupBlanked: 0,
          lookupFailed: 1,
        },
      ],
      totalRows: 2,
      loadJobs: 1,
      problems: problems.map((p) => ({ object: 'Contact', field: 'Email', message: p.text, rows: 1, blocking: false })),
    },
    markers: [...reason.markers, ...problems.flatMap((p) => p.markers)],
  }))

const runArb = fc
  .record({
    plan: planArb,
    runError: maybeMessageArb,
    dryRun: fc.option(dryRunArb, { nil: null }),
    steps: fc.array(fc.record({ error: maybeMessageArb, fileValue: fc.option(valueArb, { nil: null }) }), { maxLength: 4 }),
  })
  .map(({ plan, runError, dryRun, steps }) => {
    const run: MigrationRun = {
      id: 'r1',
      mode: 'sample',
      planId: plan.plan.id,
      kind: dryRun ? 'dry_run' : 'run',
      parentRunId: null,
      comparisonId: null,
      planSnapshot: plan.plan,
      onlySourceIds: null,
      sourceEnvId: 'e1',
      targetEnvId: 'e2',
      sourceOrgId: '00D1',
      targetOrgId: '00D2',
      status: 'partially_succeeded',
      stage: 'finish',
      cancelRequested: false,
      actor: 'agent',
      totals: {
        exported: 3,
        skipped: 0,
        processed: 3,
        succeeded: 2,
        failed: 1,
        unprocessed: 0,
        unmapped: 0,
        ...(dryRun ? { dryRun: dryRun.report } : {}),
      },
      errorMessage: runError?.text ?? null,
      startedAt: ISO,
      finishedAt: ISO,
    }
    const runSteps: RunStep[] = steps.map((s, i) => ({
      id: `s${i}`,
      runId: 'r1',
      seq: i + 1,
      object: 'Contact',
      kind: 'load',
      status: s.error ? 'failed' : 'succeeded',
      jobs: [{ jobId: `750${i}`, op: 'upsert', org: 'dev', chunk: 0, state: 'done' }],
      counts: { processed: 3, succeeded: 2, failed: 1 },
      errorMessage: s.error?.text ?? null,
      errorFile: s.fileValue ? `/data/migrations/r1/errors/${s.fileValue.value}.csv` : null,
    }))
    const markers = [
      ...plan.markers,
      ...(runError?.markers ?? []),
      ...(dryRun?.markers ?? []),
      ...steps.flatMap((s) => [...(s.error?.markers ?? []), ...(s.fileValue ? [s.fileValue.marker] : [])]),
    ]
    return { run, steps: runSteps, markers }
  })

const comparisonArb = fc
  .record({
    sourceFilter: valueArb,
    targetFilter: fc.option(valueArb, { nil: null }),
    keyValue: valueArb,
    source: valueArb,
    target: valueArb,
    error: maybeMessageArb,
  })
  .map(({ sourceFilter, targetFilter, keyValue, source, target, error }) => {
    const view: ComparisonView = {
      comparison: {
        id: 'c1',
        mode: 'sample',
        planId: null,
        sourceEnvId: 'e1',
        targetEnvId: 'e2',
        spec: {
          objects: [
            {
              object: 'Account',
              comparedFields: ['Name', 'Phone'],
              sourceFilter: { condition: `Name = '${sourceFilter.value}'`, limit: null },
              targetFilter: targetFilter ? { condition: `Name LIKE '${targetFilter.value}%'`, limit: 5 } : null,
              matchKey: { kind: 'composite', fields: ['Name'] },
            },
          ],
        },
        status: error ? 'failed' : 'succeeded',
        stage: 'finish',
        jobs: [],
        counts: { Account: { only_in_source: 1, only_in_target: 0, identical: 2, different: 1, duplicate_key: 0 } },
        errorMessage: error?.text ?? null,
        actor: 'agent',
        startedAt: ISO,
        finishedAt: ISO,
      },
      sourceLabel: 'Prod',
      targetLabel: 'Dev',
      onlyInSourceTotal: 1,
      canCopyMissing: true,
      requiresTypedLabel: false,
      differences: {
        object: 'Account',
        offset: 0,
        limit: 50,
        hasMore: false,
        items: [
          {
            key: JSON.stringify([keyValue.value]),
            sourceId: '001a',
            targetId: '001b',
            fields: [{ field: 'Phone', source: source.value, target: target.value }],
          },
        ],
      },
    }
    const markers = [
      sourceFilter.marker,
      ...(targetFilter ? [targetFilter.marker] : []),
      keyValue.marker,
      source.marker,
      target.marker,
      ...(error?.markers ?? []),
    ]
    return { view, markers }
  })

function expectNoMarkers(output: unknown, markers: readonly string[]): void {
  const text = JSON.stringify(output)
  for (const marker of markers) expect(text).not.toContain(marker)
}

describe('Property 22: Agent outputs carry no field values', () => {
  it('agentRunView returns no record values from the run, its steps, or its plan snapshot', () => {
    fc.assert(
      fc.property(runArb, ({ run, steps, markers }) => {
        const view = agentRunView(run, steps)
        expectNoMarkers(view, markers)
        // The view still carries the value-free parts.
        expect(view.id).toBe('r1')
        expect(view.steps.map((s) => s.seq)).toEqual(steps.map((s) => s.seq))
        // Each step message keeps the Salesforce status code of its first part.
        steps.forEach((s, i) => {
          if (s.errorMessage === null) return
          // A status code has an underscore, like the implementation's STATUS_CODE; a bare word such as NOTE: is free text and is dropped.
          const lead = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+):/.exec(s.errorMessage)?.[1]
          const kept = view.steps[i].errorMessage
          if (lead !== undefined) expect(kept?.startsWith(lead)).toBe(true)
        })
      }),
      RUNS,
    )
  })

  it('agentComparisonView returns no record values from filters, keys, differences, or messages', () => {
    fc.assert(
      fc.property(comparisonArb, ({ view, markers }) => {
        const agent = agentComparisonView(view)
        expectNoMarkers(agent, markers)
        expect(agent.counts).toEqual(view.comparison.counts)
      }),
      RUNS,
    )
  })

  it('agentPlanView returns no filter conditions or fixed masking values', () => {
    fc.assert(
      fc.property(planArb, ({ plan, markers }) => {
        const agent = agentPlanView(plan)
        expectNoMarkers(agent, markers)
        expect(agent.objects[0].fields).toEqual(plan.objects[0].fields)
      }),
      RUNS,
    )
  })
})
