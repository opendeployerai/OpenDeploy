'use client'

import { useId, useState, type FormEvent } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ComponentError } from '@/lib/storage/types'
import { requestJson } from '@/lib/environments/settings-view'
import type { SourceConflict, TestRunResult } from '@/lib/orgs/gateway'
import {
  componentErrorLocation,
  conflictRerun,
  coverageText,
  INITIAL_TEST_FORM,
  isActiveOperation,
  OPERATION_KIND_LABELS,
  OPERATION_STATUS_LABELS,
  operationResultView,
  operationStatusTone,
  pushPullBody,
  pushPullEndpoint,
  testCountsText,
  testProgressText,
  testRunBody,
  TESTS_ENDPOINT,
  validateTestForm,
  type DeployedComponent,
  type OrgOperationJson,
  type PushPullKind,
  type RetrievedFile,
  type TestFormValues,
} from '@/lib/orgs/operations-view'
import { PROJECTS_ENDPOINT } from '@/lib/orgs/scratch-view'
import type { LocalProjectView } from '@/lib/projects/registry'
import { cn } from '@/lib/utils'
import { Badge, ErrorNotice, errorMessage, fetchApi, INPUT_CLASS } from './shared'
import { useOrgOperation, useReloadOperations } from './use-orgs-data'

/** The org a dialog acts on: the username sent to the API and a name to show. */
export type OrgTargetRef = { username: string; label: string }

type ProjectsResponse = { projects: LocalProjectView[] }

const PUSH_PULL_TEXT: Record<PushPullKind, { title: string; verb: string; command: string; start: string }> = {
  push: {
    title: 'Push to scratch org',
    verb: 'Push',
    command: 'sf project deploy start',
    start: 'Start push',
  },
  pull: {
    title: 'Pull from scratch org',
    verb: 'Pull',
    command: 'sf project retrieve start',
    start: 'Start pull',
  },
}

// ---------------------------------------------------------------------------
// Result views (R8.3, R8.5, R8.6, R9.7, R9.8)

/** Components a push deployed (R8.3). */
export function DeployedList({ deployed }: { deployed: readonly DeployedComponent[] }) {
  if (deployed.length === 0) return <p className="text-sm text-muted-foreground">No components needed deploying.</p>
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-medium">Deployed {deployed.length === 1 ? '1 component' : `${deployed.length} components`}</p>
      <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border text-sm">
        {deployed.map((item, index) => (
          <li key={`${item.type}:${item.fullName}:${index}`} className="flex flex-col gap-0.5 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{item.fullName}</span>
              <span className="text-xs text-muted-foreground">{item.type}</span>
              {item.state ? <Badge>{item.state}</Badge> : null}
            </div>
            {item.filePath ? <span className="truncate font-mono text-xs text-muted-foreground">{item.filePath}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Files a pull retrieved, relative to the Project_Root (R8.5). */
export function RetrievedFilesList({ files }: { files: readonly RetrievedFile[] }) {
  if (files.length === 0) return <p className="text-sm text-muted-foreground">No changes in the org to retrieve.</p>
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-medium">Retrieved {files.length === 1 ? '1 file' : `${files.length} files`}</p>
      <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border text-sm">
        {files.map((file, index) => (
          <li key={`${file.filePath}:${index}`} className="flex flex-col gap-0.5 px-3 py-2">
            <span className="truncate font-mono text-xs">{file.filePath}</span>
            <span className="text-xs text-muted-foreground">
              {file.type} {file.fullName}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Each component error with its component, file, line, and problem (R8.3). */
export function ComponentErrorList({ errors }: { errors: readonly ComponentError[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-medium text-destructive">
        {errors.length === 1 ? '1 component error' : `${errors.length} component errors`}
      </p>
      <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border border-destructive/40 text-sm">
        {errors.map((error, index) => {
          const location = componentErrorLocation(error)
          return (
            <li key={`${error.component}:${index}`} className="flex flex-col gap-0.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{error.component}</span>
                {error.type ? <span className="text-xs text-muted-foreground">{error.type}</span> : null}
              </div>
              {location ? <span className="font-mono text-xs text-muted-foreground">{location}</span> : null}
              <span className="text-destructive">{error.problem}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * Source_Conflicts with the rerun that ignores them (R8.6, R8.7). The rerun
 * needs a second click to confirm that the conflicting components are overwritten.
 */
export function ConflictList({
  kind,
  conflicts,
  canRerun,
  confirming,
  isRerunning,
  rerunError,
  onAsk,
  onConfirm,
  onCancel,
}: {
  kind: PushPullKind
  conflicts: readonly SourceConflict[]
  canRerun: boolean
  confirming: boolean
  isRerunning: boolean
  rerunError: unknown
  onAsk: () => void
  onConfirm: () => void
  onCancel: () => void
}) {
  const overwritten = kind === 'push' ? 'the versions in the scratch org' : 'your local files'
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium text-destructive">
        {conflicts.length === 1 ? '1 conflicting component' : `${conflicts.length} conflicting components`}
      </p>
      <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border border-destructive/40 text-sm">
        {conflicts.map((conflict, index) => (
          <li key={`${conflict.type}:${conflict.fullName}:${index}`} className="flex flex-col gap-0.5 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{conflict.fullName}</span>
              <span className="text-xs text-muted-foreground">{conflict.type}</span>
            </div>
            {conflict.filePath ? (
              <span className="truncate font-mono text-xs text-muted-foreground">{conflict.filePath}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {canRerun ? (
        confirming ? (
          <div role="alertdialog" aria-label="Confirm rerun" className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            <p>
              Run the {kind} again with <code className="font-mono text-xs">--ignore-conflicts</code>? This overwrites{' '}
              {overwritten} for the components listed above.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={isRerunning} onClick={onCancel}>
                Keep the conflicts
              </Button>
              <Button type="button" variant="destructive" size="sm" disabled={isRerunning} onClick={onConfirm}>
                {isRerunning ? 'Starting…' : `${kind === 'push' ? 'Push' : 'Pull'} and overwrite`}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button type="button" variant="outline" size="sm" onClick={onAsk}>
              Run again ignoring conflicts
            </Button>
          </div>
        )
      ) : null}
      {rerunError ? <ErrorNotice error={rerunError} fallback={`Could not run the ${kind} again.`} /> : null}
    </div>
  )
}

/** A finished Test_Run: counts, coverage, and each failure (R9.7, R9.8). */
export function TestRunResultView({ result }: { result: TestRunResult }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-2 sm:grid-cols-4">
        <TestCount label="Passed" value={result.passed} />
        <TestCount label="Failed" value={result.failed} tone={result.failed > 0 ? 'destructive' : undefined} />
        <TestCount label="Skipped" value={result.skipped} />
        <div className="flex flex-col gap-0.5 rounded-lg border px-3 py-2">
          <span className="text-xs text-muted-foreground">Coverage</span>
          <span className="text-sm font-semibold">
            {result.coveragePercent === null ? '—' : `${Math.round(result.coveragePercent * 10) / 10}%`}
          </span>
        </div>
      </div>
      <p className="sr-only">
        {testCountsText(result)}. {coverageText(result.coveragePercent)}.
      </p>
      {result.failures.length > 0 ? (
        <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border border-destructive/40 text-sm">
          {result.failures.map((failure, index) => (
            <li key={`${failure.className}.${failure.methodName}:${index}`} className="flex flex-col gap-1 px-3 py-2">
              <span className="font-mono text-xs font-medium">
                {failure.className}.{failure.methodName}
              </span>
              <span className="text-destructive">{failure.message}</span>
              {failure.stackTrace ? (
                <pre className="overflow-x-auto rounded bg-muted/60 p-2 font-mono text-[0.7rem] whitespace-pre-wrap">
                  {failure.stackTrace}
                </pre>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function TestCount({ label, value, tone }: { label: string; value: number; tone?: 'destructive' }) {
  return (
    <div className={cn('flex flex-col gap-0.5 rounded-lg border px-3 py-2', tone === 'destructive' && 'border-destructive/40')}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={cn('text-sm font-semibold', tone === 'destructive' && 'text-destructive')}>{value}</span>
    </div>
  )
}

/** The status line of one Org_Operation. */
export function OperationStatusLine({ operation }: { operation: OrgOperationJson }) {
  const progress = operation.kind === 'test_run' && isActiveOperation(operation) ? testProgressText(operation.progress) : null
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Badge tone={operationStatusTone(operation.status)}>{OPERATION_STATUS_LABELS[operation.status]}</Badge>
      <span className="font-medium">{OPERATION_KIND_LABELS[operation.kind]}</span>
      <span className="text-muted-foreground">{operation.targetLabel}</span>
      {progress ? <span className="text-xs text-muted-foreground">{progress}</span> : null}
    </div>
  )
}

/**
 * The result of one Org_Operation, as stored by the server. Pass `onRerun` to
 * offer the conflict rerun; without it the conflict list is read-only.
 */
export function OperationResult({
  operation,
  onRerun,
}: {
  operation: OrgOperationJson
  onRerun?: (operation: OrgOperationJson) => Promise<void>
}) {
  const view = operationResultView(operation)
  const showMessage = operation.errorMessage && view.kind !== 'component_errors'
  return (
    <div className="flex flex-col gap-2">
      {showMessage ? (
        <p className={cn('text-sm', operation.status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
          {operation.errorMessage}
        </p>
      ) : null}
      {view.kind === 'deployed' ? <DeployedList deployed={view.deployed} /> : null}
      {view.kind === 'files' ? <RetrievedFilesList files={view.files} /> : null}
      {view.kind === 'component_errors' ? (
        <>
          {operation.errorMessage ? <p className="text-sm text-destructive">{operation.errorMessage}</p> : null}
          <ComponentErrorList errors={view.errors} />
        </>
      ) : null}
      {view.kind === 'conflicts' ? (
        <ConflictRerun operation={operation} conflicts={view.conflicts} onRerun={onRerun} />
      ) : null}
      {view.kind === 'test_result' ? <TestRunResultView result={view.result} /> : null}
    </div>
  )
}

function ConflictRerun({
  operation,
  conflicts,
  onRerun,
}: {
  operation: OrgOperationJson
  conflicts: readonly SourceConflict[]
  onRerun?: (operation: OrgOperationJson) => Promise<void>
}) {
  const [confirming, setConfirming] = useState(false)
  const [isRerunning, setIsRerunning] = useState(false)
  const [rerunError, setRerunError] = useState<unknown>(null)
  const canRerun = Boolean(onRerun) && conflictRerun(operation) !== null

  async function confirm() {
    if (!onRerun) return
    setIsRerunning(true)
    setRerunError(null)
    try {
      await onRerun(operation)
      setConfirming(false)
    } catch (caught) {
      setRerunError(caught)
    } finally {
      setIsRerunning(false)
    }
  }

  return (
    <ConflictList
      kind={operation.kind === 'pull' ? 'pull' : 'push'}
      conflicts={conflicts}
      canRerun={canRerun}
      confirming={confirming}
      isRerunning={isRerunning}
      rerunError={rerunError}
      onAsk={() => setConfirming(true)}
      onConfirm={confirm}
      onCancel={() => setConfirming(false)}
    />
  )
}

/** R8.7: starts the same push or pull with `ignoreConflicts: true` and returns the new operation. */
export async function startConflictRerun(operation: OrgOperationJson): Promise<OrgOperationJson> {
  const rerun = conflictRerun(operation)
  if (!rerun) throw new Error('This operation cannot run again ignoring conflicts.')
  return requestJson<OrgOperationJson>(
    pushPullEndpoint(rerun.kind),
    { method: 'POST', body: JSON.stringify(rerun.body) },
    `Could not run the ${rerun.kind} again.`,
  )
}

/** One operation followed every 3 s until it finishes, with its result. */
function TrackedOperation({
  id,
  onRerun,
}: {
  id: string
  onRerun?: (operation: OrgOperationJson) => Promise<void>
}) {
  const tracked = useOrgOperation(id)
  if (tracked.error) return <ErrorNotice error={tracked.error} fallback="Could not read the operation." />
  const operation = tracked.data?.operation
  if (!operation) return <p className="text-sm text-muted-foreground">Starting…</p>
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <OperationStatusLine operation={operation} />
      {isActiveOperation(operation) ? (
        <p className="text-sm text-muted-foreground">
          Running. You can close this dialog; the operation keeps going and stays listed under Operations.
        </p>
      ) : null}
      <OperationResult operation={operation} onRerun={onRerun} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Push and pull dialog (R8.2 to R8.7)

/** Chooses the Local_Project to push or pull (R8.2, R8.4). */
export function PushPullForm({
  kind,
  targetLabel,
  projects,
  projectsError,
  projectId,
  serverError,
  isSubmitting,
  onProjectChange,
  onSubmit,
  onClose,
}: {
  kind: PushPullKind
  targetLabel: string
  projects: readonly Pick<LocalProjectView, 'id' | 'label'>[]
  projectsError: string | null
  projectId: string
  serverError: unknown
  isSubmitting: boolean
  onProjectChange: (projectId: string) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const id = useId()
  const text = PUSH_PULL_TEXT[kind]
  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={id} className="text-xs font-medium">
          Project
        </label>
        <select id={id} value={projectId} onChange={(event) => onProjectChange(event.target.value)} className={INPUT_CLASS}>
          <option value="">Choose a project</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.label}
            </option>
          ))}
        </select>
        {projectsError ? <p className="text-xs text-destructive">{projectsError}</p> : null}
        {!projectsError && projects.length === 0 ? (
          <p className="text-xs text-muted-foreground">No available project. Add one under Projects first.</p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {kind === 'push'
            ? `Deploys the project's changed source to ${targetLabel}.`
            : `Retrieves the changes made in ${targetLabel} into the project folder.`}
        </p>
      </div>
      {serverError ? <ErrorNotice error={serverError} fallback={`Could not start the ${kind}.`} /> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting || projectId === ''}>
          {isSubmitting ? 'Starting…' : text.start}
        </Button>
      </div>
    </form>
  )
}

/** The Push or Pull dialog for a scratch org: pick a project, start, and follow the result. */
export function PushPullDialog({
  kind,
  target,
  onClose,
}: {
  kind: PushPullKind
  target: OrgTargetRef | null
  onClose: () => void
}) {
  const text = PUSH_PULL_TEXT[kind]
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>
            OpenDeployer runs <code className="font-mono text-xs">{text.command}</code> in the project folder against{' '}
            {target?.label ?? 'the scratch org'}.
          </DialogDescription>
        </DialogHeader>
        {target ? <PushPullContainer key={`${kind}:${target.username}`} kind={kind} target={target} onClose={onClose} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function PushPullContainer({ kind, target, onClose }: { kind: PushPullKind; target: OrgTargetRef; onClose: () => void }) {
  const projects = useSWR<ProjectsResponse>(PROJECTS_ENDPOINT, fetchApi<ProjectsResponse>)
  const reloadOperations = useReloadOperations()
  const [projectId, setProjectId] = useState('')
  const [serverError, setServerError] = useState<unknown>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [operationId, setOperationId] = useState<string | null>(null)

  const available = (projects.data?.projects ?? []).filter((p) => p.availability.available)

  async function submit() {
    if (!projectId) return
    setIsSubmitting(true)
    setServerError(null)
    try {
      const operation = await requestJson<OrgOperationJson>(
        pushPullEndpoint(kind),
        { method: 'POST', body: JSON.stringify(pushPullBody(projectId, target.username)) },
        `Could not start the ${kind}.`,
      )
      setOperationId(operation.id)
      void reloadOperations()
    } catch (caught) {
      setServerError(caught)
    } finally {
      setIsSubmitting(false)
    }
  }

  async function rerun(operation: OrgOperationJson) {
    const next = await startConflictRerun(operation)
    setOperationId(next.id)
    void reloadOperations()
  }

  if (operationId) {
    return (
      <div className="flex flex-col gap-4">
        <TrackedOperation id={operationId} onRerun={rerun} />
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    )
  }

  return (
    <PushPullForm
      kind={kind}
      targetLabel={target.label}
      projects={available}
      projectsError={projects.error ? errorMessage(projects.error, 'Could not load your projects.') : null}
      projectId={projectId}
      serverError={serverError}
      isSubmitting={isSubmitting}
      onProjectChange={(next) => {
        setProjectId(next)
        setServerError(null)
      }}
      onSubmit={submit}
      onClose={onClose}
    />
  )
}

// ---------------------------------------------------------------------------
// Test_Run dialog (R9.2, R9.3, R9.6 to R9.8)

/** Asks for RunLocalTests or a list of Apex test class names (R9.2, R9.3). */
export function TestRunForm({
  targetLabel,
  values,
  error,
  serverError,
  isSubmitting,
  onChange,
  onSubmit,
  onClose,
}: {
  targetLabel: string
  values: TestFormValues
  error: string | null
  serverError: unknown
  isSubmitting: boolean
  onChange: (values: TestFormValues) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const ids = { classes: useId(), help: useId(), name: useId() }
  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium">Tests to run in {targetLabel}</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={ids.name}
            value="local"
            checked={values.selection === 'local'}
            onChange={() => onChange({ ...values, selection: 'local' })}
          />
          All local tests (RunLocalTests)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={ids.name}
            value="classes"
            checked={values.selection === 'classes'}
            onChange={() => onChange({ ...values, selection: 'classes' })}
          />
          Specific test classes
        </label>
      </fieldset>
      {values.selection === 'classes' ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.classes} className="text-xs font-medium">
            Apex test classes
          </label>
          <textarea
            id={ids.classes}
            value={values.classNames}
            rows={3}
            placeholder="AccountServiceTest, OrderTriggerTest"
            aria-invalid={error ? true : undefined}
            aria-describedby={ids.help}
            onChange={(event) => onChange({ ...values, classNames: event.target.value })}
            className={cn(INPUT_CLASS, 'h-auto py-2 font-mono')}
          />
          <p id={ids.help} className={cn('text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>
            {error ?? 'Separate class names with commas, spaces, or new lines.'}
          </p>
        </div>
      ) : null}
      {serverError ? <ErrorNotice error={serverError} fallback="Could not start the test run." /> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? 'Starting…' : 'Run tests'}
        </Button>
      </div>
    </form>
  )
}

/** The Run tests dialog for a scratch org or sandbox (R9.1, R9.2). */
export function TestRunDialog({ target, onClose }: { target: OrgTargetRef | null; onClose: () => void }) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Run Apex tests</DialogTitle>
          <DialogDescription>
            OpenDeployer runs <code className="font-mono text-xs">sf apex run test</code> in {target?.label ?? 'the org'} and
            reads the results when it finishes.
          </DialogDescription>
        </DialogHeader>
        {target ? <TestRunContainer key={target.username} target={target} onClose={onClose} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function TestRunContainer({ target, onClose }: { target: OrgTargetRef; onClose: () => void }) {
  const reloadOperations = useReloadOperations()
  const [values, setValues] = useState<TestFormValues>(INITIAL_TEST_FORM)
  const [error, setError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<unknown>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [operationId, setOperationId] = useState<string | null>(null)

  async function submit() {
    const found = validateTestForm(values)
    setError(found)
    setServerError(null)
    if (found) return
    setIsSubmitting(true)
    try {
      const operation = await requestJson<OrgOperationJson>(
        TESTS_ENDPOINT,
        { method: 'POST', body: JSON.stringify(testRunBody(target.username, values)) },
        'Could not start the test run.',
      )
      setOperationId(operation.id)
      void reloadOperations()
    } catch (caught) {
      setServerError(caught)
    } finally {
      setIsSubmitting(false)
    }
  }

  if (operationId) {
    return (
      <div className="flex flex-col gap-4">
        <TrackedOperation id={operationId} />
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    )
  }

  return (
    <TestRunForm
      targetLabel={target.label}
      values={values}
      error={error}
      serverError={serverError}
      isSubmitting={isSubmitting}
      onChange={(next) => {
        setValues(next)
        setError(null)
      }}
      onSubmit={submit}
      onClose={onClose}
    />
  )
}
