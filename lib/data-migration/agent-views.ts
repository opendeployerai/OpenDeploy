// What migration tools return to agents (bulk-data-migration R14.6).
//
// Agents get ids, labels, object names, field names, counts, statuses, and
// error messages, never record field values. These pure projections are used
// by the MCP tools and the Deployment_Assistant tools alike:
//
// - `stripValues` works from an allowlist. A message passes unchanged only
//   when it is one of OpenDeploy's own constant messages, or fills one of its
//   templates whose slots hold only names, numbers, and roles. Any other
//   message, such as a Salesforce row error, is reduced to its leading status
//   code and the field names it mentions from a known set, so
//   `FIELD_CUSTOM_VALIDATION_EXCEPTION:Some free text:Field__c` becomes
//   `FIELD_CUSTOM_VALIDATION_EXCEPTION: Field__c`. All other text is dropped,
//   whatever its wording.
// - `agentRunView`, `agentComparisonView`, and `agentPlanView` keep only the
//   value-free fields of a run, a comparison, and a plan. Error_File paths,
//   comparison differences, and masking replacement values are dropped.
import {
  CANCELED_STEP_MESSAGE,
  ENVIRONMENT_UNAVAILABLE_MESSAGE,
  NO_RESULT_MESSAGE,
  NOT_RUN_MESSAGE,
  NOTHING_TO_RETRY_MESSAGE,
  ROLLBACK_EXPIRED_MESSAGE,
  UNPROCESSED_MESSAGE,
} from './run-stages'
import type { ComparisonView } from './service-comparisons'
import type {
  ComparisonCounts,
  DryRunReport,
  LookupRule,
  MaskingRule,
  MigrationPlan,
  MigrationRun,
  RunTotals,
  RunStep,
  StepCounts,
} from './types'

/** What an agent gets when nothing of a message is on the allowlist. */
export const WITHHELD_MESSAGE =
  'The details of this message were withheld because they can contain record values. The user can read them in OpenDeployer.'

/** OpenDeploy messages that never contain a value; they pass unchanged. */
const KNOWN_MESSAGES: ReadonlySet<string> = new Set([
  WITHHELD_MESSAGE,
  UNPROCESSED_MESSAGE,
  NO_RESULT_MESSAGE,
  CANCELED_STEP_MESSAGE,
  NOT_RUN_MESSAGE,
  ENVIRONMENT_UNAVAILABLE_MESSAGE,
  ROLLBACK_EXPIRED_MESSAGE,
  NOTHING_TO_RETRY_MESSAGE,
  'Not run: the records of this object were not loaded.',
  'The export failed.',
  'The Load_Job failed.',
  'The field is not in the Field_Describe of either org.',
  'The field cannot be loaded.',
  'The field does not exist in the target org.',
  'The field does not exist in the source org.',
  'The field is not createable in the target org.',
  'The filter condition must be text.',
  'The filter condition has a quoted string that is not closed.',
  'The filter condition cannot contain ";" outside a quoted string.',
  'The filter condition has a ")" without a matching "(".',
  'The filter condition has a "(" without a matching ")".',
  'Enter a name for the migration plan.',
  'The org is not authorized in the Salesforce CLI. Authorize it again with `sf org login web`.',
  'The Salesforce CLI command failed.',
  'The running user was not found in the org.',
])

const API_NAME = '[A-Za-z][A-Za-z0-9_]*'

/**
 * What each template slot may hold. None can hold a record value: names are
 * API names, `label` is an Environment label, and `cmd` is a login command.
 * `rest` is a nested message, itself passed through `stripValues`.
 */
const SLOTS: Record<string, string> = {
  name: API_NAME,
  n: '\\d[\\d,]*',
  role: '(?:source|target)',
  word: '[A-Z][A-Z_]*',
  label: '[^"\\n]{1,120}',
  cmd: '[^`\\n]{1,200}',
  type: '[a-z]+',
  objects: `(?:no object|${API_NAME}(?:, ${API_NAME})*)`,
  path: `${API_NAME}\\.${API_NAME} -> ${API_NAME}(?:, ${API_NAME}\\.${API_NAME} -> ${API_NAME})*`,
}

const AUTHORIZE_AGAIN = ' Authorize it again with `{cmd}`.'

/** OpenDeploy message templates whose slots carry no values. At most one `{rest}`, at the end. */
const TEMPLATES = [
  'Canceled after {n} of {n} Load_Jobs.',
  'The {role} environment was removed.',
  'The {role} environment "{label}" is not authorized in the Salesforce CLI.',
  ...['was removed', 'is not authorized in the Salesforce CLI', 'is not connected'].flatMap((why) => [
    `The {role} environment "{label}" ${why}.`,
    `The {role} environment "{label}" ${why}.${AUTHORIZE_AGAIN}`,
  ]),
  'The Salesforce CLI did not report the org id of the {role} environment "{label}".',
  '{name}.{name} cannot be masked. Only string, textarea, email, phone, and URL fields can be masked.',
  '{name}.{name} is required in the target org, so it cannot be set blank.',
  '{name}.{name} is part of a lookup cycle that cannot be deferred.',
  `The object "{name}" is not in the org's describe.`,
  'The field "{name}" is not in the describe of {name}.',
  '{n} rows would fail before loading.',
  '{n} rows reference a {name} record that this run would not load and the ID_Map does not hold, and the field cannot be blank.',
  `{n} rows have a {name} value that its Lookup_Rule cannot match, and the rule's fallback fails the row.`,
  '{n} rows would fail on {name}.',
  '{n} rows would load {name} blank because its Lookup_Rule cannot match the referenced record.',
  'The field references {objects} in the source org and {objects} in the target org.',
  'The source type {type} cannot be loaded into the target type {type}.',
  'The filter condition is {n} characters long. The most allowed is {n}.',
  'The filter condition cannot use "{word}" outside a quoted string. ' +
    'Enter only a WHERE condition: subqueries and the keywords FROM, GROUP BY, HAVING, ORDER BY, ' +
    'LIMIT, OFFSET, FOR UPDATE, WITH, and TYPEOF are not allowed. Use the record limit box for a limit.',
  'The record limit must be a whole number from {n} to {n}.',
  'Plan names can be at most {n} characters; this one has {n}.',
  'These lookups form a cycle and none of them can be filled in a second pass, ' +
    'because each is master-detail or required in the target org: {path}.',
  '{name} ({role} filter): {rest}',
  'The export of {name} from the {role} org failed: {rest}',
  '{name} does not exist in the org: {rest}',
  'The object does not exist in the org: {rest}',
  '{name}.{name}: {rest}',
] as const

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

type Template = {
  /** `^(prefix)(rest)$`, with one inner group per `{name}` slot; the rest group is empty without `{rest}`. */
  pattern: RegExp
  /** Group numbers of the `{name}` slots. */
  nameGroups: number[]
  restGroup: number
}

function compileTemplate(template: string): Template {
  const [head, rest] = template.split('{rest}')
  const nameGroups: number[] = []
  let group = 1
  const body = head
    .split(/(\{\w+\})/)
    .map((piece) => {
      const slot = /^\{(\w+)\}$/.exec(piece)?.[1]
      if (slot === undefined) return escapeRegExp(piece)
      if (slot !== 'name') return SLOTS[slot]
      nameGroups.push(++group)
      return `(${API_NAME})`
    })
    .join('')
  return {
    pattern: new RegExp(`^(${body})(${rest !== undefined ? '[\\s\\S]+' : ''})$`),
    nameGroups,
    restGroup: group + 1,
  }
}

const TEMPLATE_PATTERNS = TEMPLATES.map(compileTemplate)

/**
 * A Salesforce status code, such as `STRING_TOO_LONG`: upper case with at
 * least one underscore, so an upper-case word of free text is not kept.
 */
const STATUS_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const NAME_TOKEN = new RegExp(API_NAME, 'g')

/**
 * Keeps, from each `;` or line-separated part, the status code before the
 * first `:` and the known names the part mentions; drops all other text.
 */
function reduce(message: string, known: ReadonlySet<string>): string {
  const out: string[] = []
  for (const part of message.split(/\s*[;\n]\s*/)) {
    const colon = part.indexOf(':')
    const lead = (colon >= 0 ? part.slice(0, colon) : part).trim()
    const code = STATUS_CODE.test(lead) ? lead : null
    const body = code === null ? part : colon >= 0 ? part.slice(colon + 1) : ''
    const names: string[] = []
    for (const token of body.match(NAME_TOKEN) ?? []) if (known.has(token) && !names.includes(token)) names.push(token)
    if (code === null && names.length === 0) continue
    const kept = code === null ? names.join(', ') : names.length === 0 ? code : `${code}: ${names.join(', ')}`
    if (!out.includes(kept)) out.push(kept)
  }
  return out.length === 0 ? WITHHELD_MESSAGE : out.join('; ')
}

function stripWith(message: string, known: ReadonlySet<string>): string {
  if (KNOWN_MESSAGES.has(message)) return message
  for (const { pattern, nameGroups, restGroup } of TEMPLATE_PATTERNS) {
    const match = pattern.exec(message)
    // A `{name}` slot holds only a known name, so a value cannot pass as one.
    if (!match || !nameGroups.every((g) => known.has(match[g]))) continue
    const rest = match[restGroup]
    return rest === '' ? message : `${match[1]}${stripWith(rest, known)}`
  }
  return reduce(message, known)
}

/**
 * Removes record values from one error message (R14.6) by keeping only
 * allowlisted text: OpenDeploy's own value-free messages and templates, and
 * otherwise the Salesforce status code and the field and object names in
 * `knownNames` (the names of the plan or the describe). Pure and idempotent
 * for the same `knownNames`.
 */
export function stripValues(message: string, knownNames: Iterable<string | null | undefined> = []): string {
  const known = new Set<string>()
  for (const name of knownNames) if (typeof name === 'string' && name !== '') known.add(name)
  return stripWith(message, known)
}

function stripNullable(message: string | null, known: ReadonlySet<string>): string | null {
  return message === null ? null : stripWith(message, known)
}

/** The object and field names of a plan: everything `stripValues` may keep from its messages. */
function planNames(plan: MigrationPlan, into: Set<string>): Set<string> {
  for (const o of plan.objects) {
    into.add(o.object)
    for (const f of o.fields) into.add(f)
    if (o.operation.kind === 'upsert') into.add(o.operation.externalIdField)
    for (const [field, rule] of Object.entries(o.lookupRules)) {
      into.add(field)
      if (rule.kind === 'match') into.add(rule.matchField)
    }
    for (const field of Object.keys(o.maskingRules)) into.add(field)
  }
  return into
}

// ---------------------------------------------------------------------------
// Runs

export type AgentRunStep = {
  seq: number
  object: string
  kind: RunStep['kind']
  status: RunStep['status']
  counts: StepCounts
  /** Number of Bulk API jobs the step started. */
  jobCount: number
  errorMessage: string | null
  /** True when an Error_File exists; agents never get its path or rows. */
  hasErrorFile: boolean
}

export type AgentRun = {
  id: string
  planId: string
  planName: string
  kind: MigrationRun['kind']
  parentRunId: string | null
  comparisonId: string | null
  sourceEnvId: string
  targetEnvId: string
  status: MigrationRun['status']
  stage: MigrationRun['stage']
  cancelRequested: boolean
  actor: MigrationRun['actor']
  totals: RunTotals | null
  errorMessage: string | null
  startedAt: string
  finishedAt: string | null
  steps: AgentRunStep[]
}

function agentDryRun(report: DryRunReport, known: ReadonlySet<string>): DryRunReport {
  const names = new Set(known)
  for (const o of report.objects) {
    names.add(o.object)
    for (const f of o.excludedFields) names.add(f.field)
  }
  for (const p of report.problems) for (const name of [p.object, p.field]) if (name) names.add(name)
  const stripValues = (message: string) => stripWith(message, names)
  return {
    objects: report.objects.map((o) => ({
      object: o.object,
      exported: o.exported,
      skipped: o.skipped,
      wouldLoad: o.wouldLoad,
      wouldFail: o.wouldFail,
      loadJobs: o.loadJobs,
      excludedFields: o.excludedFields.map((f) => ({ field: f.field, status: f.status, reason: stripValues(f.reason) })),
      deferredFields: [...o.deferredFields],
      lookupBlanked: o.lookupBlanked,
      lookupFailed: o.lookupFailed,
    })),
    totalRows: report.totalRows,
    loadJobs: report.loadJobs,
    problems: report.problems.map((p) => ({
      object: p.object,
      field: p.field,
      message: stripValues(p.message),
      rows: p.rows,
      blocking: p.blocking,
    })),
  }
}

function agentTotals(totals: RunTotals | null, known: ReadonlySet<string>): RunTotals | null {
  if (totals === null) return null
  const view: RunTotals = {
    exported: totals.exported,
    skipped: totals.skipped,
    processed: totals.processed,
    succeeded: totals.succeeded,
    failed: totals.failed,
    unprocessed: totals.unprocessed,
    unmapped: totals.unmapped,
  }
  if (totals.dryRun) view.dryRun = agentDryRun(totals.dryRun, known)
  return view
}

const STEP_COUNT_KEYS = [
  'exported',
  'skipped',
  'processed',
  'succeeded',
  'failed',
  'unprocessed',
  'unmapped',
  'alreadyDeleted',
  'updated',
  'lookupBlanked',
  'lookupFailed',
  'wouldLoad',
  'wouldFail',
  'loadJobs',
] as const satisfies readonly (keyof StepCounts)[]

function agentCounts(counts: StepCounts): StepCounts {
  const view: StepCounts = {}
  for (const key of STEP_COUNT_KEYS) {
    const n = counts[key]
    if (typeof n === 'number') view[key] = n
  }
  return view
}

/** One Run_Step without record values; `knownNames` are the plan's object and field names (R14.6). */
export function agentRunStep(step: RunStep, knownNames: Iterable<string> = []): AgentRunStep {
  const known = new Set(knownNames)
  known.add(step.object)
  return {
    seq: step.seq,
    object: step.object,
    kind: step.kind,
    status: step.status,
    counts: agentCounts(step.counts),
    jobCount: step.jobs.length,
    errorMessage: stripNullable(step.errorMessage, known),
    hasErrorFile: step.errorFile !== null,
  }
}

/** A Migration_Run and its Run_Steps without record values (R14.6). */
export function agentRunView(run: MigrationRun, steps: readonly RunStep[] = []): AgentRun {
  const known = planNames(run.planSnapshot, new Set())
  for (const step of steps) known.add(step.object)
  return {
    id: run.id,
    planId: run.planId,
    planName: run.planSnapshot.name,
    kind: run.kind,
    parentRunId: run.parentRunId,
    comparisonId: run.comparisonId,
    sourceEnvId: run.sourceEnvId,
    targetEnvId: run.targetEnvId,
    status: run.status,
    stage: run.stage,
    cancelRequested: run.cancelRequested,
    actor: run.actor,
    totals: agentTotals(run.totals, known),
    errorMessage: stripNullable(run.errorMessage, known),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    steps: [...steps].sort((a, b) => a.seq - b.seq).map((step) => agentRunStep(step, known)),
  }
}

// ---------------------------------------------------------------------------
// Comparisons

export type AgentComparison = {
  id: string
  planId: string | null
  sourceEnvId: string
  targetEnvId: string
  sourceLabel: string | null
  targetLabel: string | null
  status: ComparisonView['comparison']['status']
  stage: ComparisonView['comparison']['stage']
  actor: ComparisonView['comparison']['actor']
  objects: { object: string; comparedFields: string[]; matchKey: ComparisonView['comparison']['spec']['objects'][number]['matchKey'] }[]
  /** Category counts by object; null until the comparison has finished. */
  counts: ComparisonCounts | null
  onlyInSourceTotal: number
  errorMessage: string | null
  startedAt: string
  finishedAt: string | null
}

function copyCounts(counts: ComparisonCounts | null): ComparisonCounts | null {
  if (counts === null) return null
  const view: ComparisonCounts = {}
  for (const [object, c] of Object.entries(counts)) {
    view[object] = {
      only_in_source: c.only_in_source,
      only_in_target: c.only_in_target,
      identical: c.identical,
      different: c.different,
      duplicate_key: c.duplicate_key,
    }
  }
  return view
}

/**
 * A Data_Comparison with its counts only (R14.6). The differences page, which
 * holds source and target values, is dropped, and so are the filters, whose
 * conditions can quote values.
 */
export function agentComparisonView(view: ComparisonView): AgentComparison {
  const c = view.comparison
  const known = new Set<string>()
  for (const o of c.spec.objects) {
    known.add(o.object)
    for (const f of o.comparedFields) known.add(f)
    if (o.matchKey.kind === 'composite') for (const f of o.matchKey.fields) known.add(f)
    else if (o.matchKey.kind === 'external_id') known.add(o.matchKey.field)
  }
  return {
    id: c.id,
    planId: c.planId,
    sourceEnvId: c.sourceEnvId,
    targetEnvId: c.targetEnvId,
    sourceLabel: view.sourceLabel,
    targetLabel: view.targetLabel,
    status: c.status,
    stage: c.stage,
    actor: c.actor,
    objects: c.spec.objects.map((o) => ({
      object: o.object,
      comparedFields: [...o.comparedFields],
      matchKey: o.matchKey.kind === 'composite' ? { kind: 'composite', fields: [...o.matchKey.fields] } : { ...o.matchKey },
    })),
    counts: copyCounts(c.counts),
    onlyInSourceTotal: view.onlyInSourceTotal,
    errorMessage: stripNullable(c.errorMessage, known),
    startedAt: c.startedAt,
    finishedAt: c.finishedAt,
  }
}

// ---------------------------------------------------------------------------
// Plans

export type AgentPlanObject = {
  object: string
  fields: string[]
  operation: MigrationPlan['objects'][number]['operation']
  /** True when the object has a SOQL_Filter condition; the condition can quote values, so it is not returned. */
  filtered: boolean
  limit: number | null
  /** Lookup_Rule kinds by field, with the match field for `match`. */
  lookupRules: Record<string, { kind: LookupRule['kind']; matchField?: string }>
  /** Masking_Rule kinds by field; a fixed replacement value is not returned. */
  maskingRules: Record<string, MaskingRule['kind']>
}

export type AgentPlan = {
  id: string
  name: string
  sourceEnvId: string
  targetEnvId: string
  skipMigrated: boolean
  objects: AgentPlanObject[]
}

/** A Migration_Plan with names, kinds, and options only (R14.6). */
export function agentPlanView(plan: MigrationPlan): AgentPlan {
  return {
    id: plan.id,
    name: plan.name,
    sourceEnvId: plan.sourceEnvId,
    targetEnvId: plan.targetEnvId,
    skipMigrated: plan.options.skipMigrated,
    objects: plan.objects.map((o) => ({
      object: o.object,
      fields: [...o.fields],
      operation: o.operation.kind === 'upsert' ? { kind: 'upsert', externalIdField: o.operation.externalIdField } : { kind: 'insert' },
      filtered: o.filter.condition !== null && o.filter.condition.trim() !== '',
      limit: o.filter.limit,
      lookupRules: Object.fromEntries(
        Object.entries(o.lookupRules).map(([field, rule]) => [
          field,
          rule.kind === 'match' ? { kind: rule.kind, matchField: rule.matchField } : { kind: rule.kind },
        ]),
      ),
      maskingRules: Object.fromEntries(Object.entries(o.maskingRules).map(([field, rule]) => [field, rule.kind])),
    })),
  }
}
