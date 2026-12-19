'use client'

import { useId, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import { useSWRConfig } from 'swr'
import { OrgDetailStatus } from '@/components/org-detail-status'
import { ReconnectButton } from '@/components/reconnect-button'
import { Button } from '@/components/ui/button'
import { useOrgDetailStatus } from '@/components/use-org-detail'
import { usePolledSWR } from '@/components/use-polled-swr'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ApiRequestError, requestJson } from '@/lib/environments/settings-view'
import type { OrgOperation } from '@/lib/storage/types'
import type { ReconnectPlan } from '@/lib/orgs/reconnect-plan'
import {
  createSandboxRequestBody,
  deleteSandboxEndpoint,
  effectiveProductionOrg,
  hasFormErrors,
  INITIAL_SANDBOX_FORM,
  isTypedNameConfirmed,
  ORG_OPERATIONS_ENDPOINT,
  productionOrgOptions,
  progressPercent,
  refreshSandboxEndpoint,
  SANDBOX_LICENSE_LABELS,
  SANDBOX_LICENSE_NOTE,
  SANDBOX_LICENSE_OPTIONS,
  SANDBOXES_ENDPOINT,
  sandboxListReadUrl,
  sandboxListRefreshInterval,
  sandboxActionBody,
  sandboxActionWarning,
  sandboxesEndpoint,
  sandboxReconnect,
  validateSandboxForm,
  type SandboxAction,
  type SandboxFormErrors,
  type SandboxFormValues,
  type SandboxListJson,
  type SandboxRowJson,
} from '@/lib/orgs/sandbox-view'
import { existingAliases } from '@/lib/orgs/screen-view'
import { cn } from '@/lib/utils'
import { Badge, ErrorNotice, fetchApi, INPUT_CLASS, SectionHeader } from './shared'
import { TestRunDialog, type OrgTargetRef } from './source-dialogs'
import { useOrgs, useReloadOrgs } from './use-orgs-data'

const LIST_LOAD_ERROR = 'Could not load the sandboxes.'

type ProductionOption = { username: string; label: string }

type ActionTarget = { action: SandboxAction; row: SandboxRowJson }

/**
 * Sandboxes: pick a connected Production_Org, see its Sandboxes with their
 * latest status and copy progress (R10.1, R10.2), create one after a
 * confirmation (R10.3, R10.5), and refresh or delete one after typing its
 * name (R11.1, R11.5). Remaining licenses are not available (R10.11).
 */
export function SandboxesSection() {
  const orgs = useOrgs()
  const reloadOrgs = useReloadOrgs()
  const { mutate, cache } = useSWRConfig()
  const [picked, setPicked] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [target, setTarget] = useState<ActionTarget | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [testing, setTesting] = useState<OrgTargetRef | null>(null)

  const orgList = orgs.data?.orgs ?? []
  const options = productionOrgOptions(orgList)
  const productionOrg = effectiveProductionOrg(picked, options)
  const productionLabel = options.find((option) => option.username === productionOrg)?.label ?? productionOrg ?? ''

  // Read again every 60 s while a copy is in progress (R10.7, R11.3). Those reads add `?refresh=1`
  // so the progress is live, not the Stored_Copy; the key stays the same so the Refresh writes the same entry.
  const listKey = productionOrg ? sandboxesEndpoint(productionOrg) : null
  const readList = (url: string) =>
    fetchApi<SandboxListJson>(sandboxListReadUrl(url, cache.get(url)?.data as SandboxListJson | undefined))
  const list = usePolledSWR<SandboxListJson>(listKey, readList, sandboxListRefreshInterval)
  // Read_Time, Refresh (`?refresh=1`), and failure or retry status (org-metadata-cache R3.5, R7.1 to R7.3).
  const listStatus = useOrgDetailStatus<SandboxListJson>(listKey, list, fetchApi<SandboxListJson>, LIST_LOAD_ERROR)
  const rows = list.data?.sandboxes ?? null

  /** After an operation starts: say so, and read the sandbox list and Org_Operations again. */
  async function started(message: string) {
    setNotice(message)
    await Promise.all([
      list.mutate(),
      mutate((key) => typeof key === 'string' && key.startsWith(ORG_OPERATIONS_ENDPOINT)),
    ]).catch(() => {})
  }

  return (
    <section aria-labelledby="sandboxes-heading" className="flex flex-col gap-3">
      <SectionHeader
        id="sandboxes-heading"
        title="Sandboxes"
        description="Create, refresh, and delete the sandboxes of a connected production org."
        actions={
          productionOrg ? (
            <>
              {listStatus.view.kind !== 'error' ? (
                <OrgDetailStatus view={listStatus.view} onRefresh={listStatus.refresh} label="sandboxes" />
              ) : null}
              <Button size="sm" disabled={!list.data} onClick={() => setIsCreating(true)}>
                <Plus aria-hidden />
                Create sandbox
              </Button>
            </>
          ) : null
        }
      />

      <ProductionOrgPicker
        options={options}
        value={productionOrg}
        isLoading={orgs.isLoading}
        onChange={(username) => {
          setPicked(username)
          setNotice(null)
        }}
      />

      <SandboxLicenseNote />

      {notice ? (
        <p role="status" className="rounded-lg border bg-muted/40 px-4 py-2 text-sm">
          {notice}
        </p>
      ) : null}
      {listStatus.view.kind === 'error' ? (
        <ErrorNotice
          error={listStatus.failure}
          fallback={LIST_LOAD_ERROR}
          onRetry={listStatus.refresh}
          retrying={listStatus.view.retrying}
          retryLabel="sandboxes"
        />
      ) : null}

      {productionOrg ? (
        <SandboxesTable
          rows={rows}
          isLoading={list.isLoading}
          onRefresh={(row) => setTarget({ action: 'refresh', row })}
          onDelete={(row) => setTarget({ action: 'delete', row })}
          onRunTests={(row) => (row.username ? setTesting({ username: row.username, label: row.name }) : undefined)}
        />
      ) : null}

      <TestRunDialog target={testing} onClose={() => setTesting(null)} />

      {productionOrg ? (
        <CreateSandboxDialog
          open={isCreating}
          onOpenChange={setIsCreating}
          productionOrg={productionOrg}
          productionLabel={productionLabel}
          existingNames={(rows ?? []).map((row) => row.name)}
          aliases={existingAliases(orgList)}
          onCreated={async (operation) => {
            setIsCreating(false)
            await started(
              `Sandbox ${operation.targetLabel} is being created. OpenDeployer checks its copy progress every minute and connects it when it is ready.`,
            )
          }}
        />
      ) : null}

      {productionOrg ? (
        <SandboxActionDialog
          target={target}
          productionOrg={productionOrg}
          onClose={() => setTarget(null)}
          onStarted={async (action, name) => {
            setTarget(null)
            await started(
              action === 'refresh'
                ? `Sandbox ${name} is being refreshed. OpenDeployer checks its copy progress every minute and reconnects it when it is ready.`
                : `Sandbox ${name} is being deleted.`,
            )
          }}
          onReconnected={async () => {
            await reloadOrgs({ refresh: true }).catch(() => {})
            await list.mutate()
          }}
        />
      ) : null}
    </section>
  )
}

/** The connected Production_Orgs whose sandboxes the section shows. */
export function ProductionOrgPicker({
  options,
  value,
  isLoading,
  onChange,
}: {
  options: readonly ProductionOption[]
  value: string | null
  isLoading: boolean
  onChange: (username: string) => void
}) {
  const id = useId()
  if (isLoading && options.length === 0) return <p className="text-sm text-muted-foreground">Loading orgs…</p>
  if (options.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No connected production org. Use Connect org above to authorize one, then manage its sandboxes here.
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-1.5 sm:max-w-md">
      <label htmlFor={id} className="text-xs font-medium">
        Production org
      </label>
      <select
        id={id}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      >
        {options.map((option) => (
          <option key={option.username} value={option.username}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

/** R10.11: remaining sandbox licenses cannot be read from the Salesforce CLI. */
export function SandboxLicenseNote() {
  return <p className="text-xs text-muted-foreground">{SANDBOX_LICENSE_NOTE}</p>
}

/** A copy's status with a progress bar (R10.2). */
function SandboxStatus({ row }: { row: SandboxRowJson }) {
  if (row.status === null) return <span className="text-muted-foreground">No copy found</span>
  const percent = progressPercent(row)
  const tone = row.statusKind === 'failed' ? 'destructive' : row.statusKind === 'in_progress' ? 'warning' : 'neutral'
  return (
    <div className="flex min-w-32 flex-col gap-1">
      <div className="flex items-center gap-2">
        <Badge tone={tone}>{row.status}</Badge>
        {percent !== null ? <span className="text-xs text-muted-foreground">{percent}%</span> : null}
      </div>
      {percent !== null ? (
        <div
          role="progressbar"
          aria-label={`Copy progress of ${row.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn('h-full rounded-full', row.statusKind === 'failed' ? 'bg-destructive' : 'bg-primary')}
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
    </div>
  )
}

/** The Sandboxes of the picked Production_Org. `rows` is null until the list has loaded. */
export function SandboxesTable({
  rows,
  isLoading,
  onRefresh,
  onDelete,
  onRunTests,
}: {
  rows: readonly SandboxRowJson[] | null
  isLoading: boolean
  onRefresh: (row: SandboxRowJson) => void
  onDelete: (row: SandboxRowJson) => void
  /** Run tests is offered only for sandboxes connected to the Salesforce CLI (R9.1). */
  onRunTests?: (row: SandboxRowJson) => void
}) {
  if (isLoading && !rows) return <p className="text-sm text-muted-foreground">Loading sandboxes…</p>
  if (!rows) return null
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">This production org has no sandboxes. Use Create sandbox to add one.</p>
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">
              Sandbox
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              License
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Status
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              CLI connection
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => {
            const copying = row.statusKind === 'in_progress'
            return (
              <tr key={row.id} className="align-top">
                <td className="px-4 py-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium">{row.name}</span>
                    {row.description ? <span className="text-xs text-muted-foreground">{row.description}</span> : null}
                  </div>
                </td>
                <td className="px-4 py-3 whitespace-nowrap">{SANDBOX_LICENSE_LABELS[row.licenseType] ?? row.licenseType}</td>
                <td className="px-4 py-3">
                  <SandboxStatus row={row} />
                </td>
                <td className="px-4 py-3">
                  {row.username ? (
                    <div className="flex flex-col gap-1">
                      <span className="truncate font-mono text-xs">{row.username}</span>
                      {row.environmentId ? <Badge tone="primary">Environment</Badge> : null}
                    </div>
                  ) : (
                    <span className="text-muted-foreground">Not connected</span>
                  )}
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap justify-end gap-1">
                    {onRunTests && row.username && !copying ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Run tests in ${row.name}`}
                        onClick={() => onRunTests(row)}
                      >
                        Run tests
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Refresh ${row.name}`}
                      disabled={copying}
                      title={copying ? 'A copy of this sandbox is in progress.' : undefined}
                      onClick={() => onRefresh(row)}
                    >
                      Refresh
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete ${row.name}`}
                      disabled={copying}
                      title={copying ? 'A copy of this sandbox is in progress.' : undefined}
                      className="text-destructive hover:text-destructive"
                      onClick={() => onDelete(row)}
                    >
                      Delete
                    </Button>
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Create dialog (R10.3 to R10.5)

function CreateSandboxDialog({
  open,
  onOpenChange,
  productionOrg,
  productionLabel,
  existingNames,
  aliases,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  productionOrg: string
  productionLabel: string
  existingNames: readonly string[]
  aliases: readonly string[]
  onCreated: (operation: OrgOperation) => Promise<void>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Create sandbox</DialogTitle>
          <DialogDescription>
            OpenDeployer runs <code className="font-mono text-xs">sf org create sandbox</code> against {productionLabel}.
            The copy can take from minutes to days.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <CreateSandboxContainer
            productionOrg={productionOrg}
            productionLabel={productionLabel}
            existingNames={existingNames}
            aliases={aliases}
            onCreated={onCreated}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function CreateSandboxContainer({
  productionOrg,
  productionLabel,
  existingNames,
  aliases,
  onCreated,
  onClose,
}: {
  productionOrg: string
  productionLabel: string
  existingNames: readonly string[]
  aliases: readonly string[]
  onCreated: (operation: OrgOperation) => Promise<void>
  onClose: () => void
}) {
  const [values, setValues] = useState<SandboxFormValues>(INITIAL_SANDBOX_FORM)
  const [errors, setErrors] = useState<SandboxFormErrors>({})
  const [step, setStep] = useState<'form' | 'confirm'>('form')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<unknown>(null)

  function review() {
    const found = validateSandboxForm(values, existingNames, aliases)
    setErrors(found)
    setError(null)
    if (!hasFormErrors(found)) setStep('confirm')
  }

  async function confirm() {
    setIsSubmitting(true)
    setError(null)
    try {
      const operation = await requestJson<OrgOperation>(
        SANDBOXES_ENDPOINT,
        { method: 'POST', body: JSON.stringify(createSandboxRequestBody(productionOrg, values)) },
        'Could not start the sandbox creation.',
      )
      await onCreated(operation)
    } catch (caught) {
      setError(caught)
      setIsSubmitting(false)
    }
  }

  if (step === 'confirm') {
    return (
      <CreateSandboxConfirm
        productionLabel={productionLabel}
        values={values}
        isSubmitting={isSubmitting}
        error={error}
        onBack={() => {
          setStep('form')
          setError(null)
        }}
        onConfirm={confirm}
      />
    )
  }
  return (
    <CreateSandboxForm
      values={values}
      errors={errors}
      existingNames={existingNames}
      onChange={(next) => {
        setValues(next)
        setErrors({})
      }}
      onSubmit={review}
      onClose={onClose}
    />
  )
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  )
}

/** The create form's fields, controlled by the caller (R10.3, R10.4). */
export function CreateSandboxForm({
  values,
  errors,
  existingNames,
  onChange,
  onSubmit,
  onClose,
}: {
  values: SandboxFormValues
  errors: SandboxFormErrors
  /** Existing Sandboxes of the Production_Org, offered as clone sources. */
  existingNames: readonly string[]
  onChange: (values: SandboxFormValues) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const ids = {
    name: useId(),
    nameError: useId(),
    license: useId(),
    description: useId(),
    descriptionError: useId(),
    alias: useId(),
    aliasError: useId(),
    source: useId(),
    label: useId(),
    labelError: useId(),
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.name} className="text-xs font-medium">
          Sandbox name
        </label>
        <input
          id={ids.name}
          value={values.name}
          placeholder="e.g. QA"
          autoComplete="off"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? ids.nameError : undefined}
          onChange={(event) => onChange({ ...values, name: event.target.value })}
          className={INPUT_CLASS}
        />
        {errors.name ? (
          <FieldError id={ids.nameError} message={errors.name} />
        ) : (
          <p className="text-xs text-muted-foreground">1 to 10 letters and digits, starting with a letter.</p>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.license} className="text-xs font-medium">
          License type
        </label>
        <select
          id={ids.license}
          value={values.licenseType}
          onChange={(event) =>
            onChange({ ...values, licenseType: event.target.value as SandboxFormValues['licenseType'] })
          }
          className={INPUT_CLASS}
        >
          {SANDBOX_LICENSE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.description} className="text-xs font-medium">
          Description (optional)
        </label>
        <input
          id={ids.description}
          value={values.description}
          autoComplete="off"
          aria-invalid={errors.description ? true : undefined}
          aria-describedby={errors.description ? ids.descriptionError : undefined}
          onChange={(event) => onChange({ ...values, description: event.target.value })}
          className={INPUT_CLASS}
        />
        <FieldError id={ids.descriptionError} message={errors.description} />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.alias} className="text-xs font-medium">
          Alias (optional)
        </label>
        <input
          id={ids.alias}
          value={values.alias}
          autoComplete="off"
          aria-invalid={errors.alias ? true : undefined}
          aria-describedby={errors.alias ? ids.aliasError : undefined}
          onChange={(event) => onChange({ ...values, alias: event.target.value })}
          className={INPUT_CLASS}
        />
        {errors.alias ? (
          <FieldError id={ids.aliasError} message={errors.alias} />
        ) : (
          <p className="text-xs text-muted-foreground">The name the Salesforce CLI will use once the sandbox is ready.</p>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.source} className="text-xs font-medium">
          Clone from (optional)
        </label>
        <select
          id={ids.source}
          value={values.sourceSandboxName}
          onChange={(event) => onChange({ ...values, sourceSandboxName: event.target.value })}
          className={INPUT_CLASS}
        >
          <option value="">Production org</option>
          {existingNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1.5">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={values.saveAsEnvironment}
            onChange={(event) => onChange({ ...values, saveAsEnvironment: event.target.checked })}
          />
          Save as an environment when it is ready
        </label>
        {values.saveAsEnvironment ? (
          <>
            <label htmlFor={ids.label} className="text-xs font-medium">
              Environment label
            </label>
            <input
              id={ids.label}
              value={values.label}
              placeholder="e.g. QA"
              autoComplete="off"
              aria-invalid={errors.label ? true : undefined}
              aria-describedby={errors.label ? ids.labelError : undefined}
              onChange={(event) => onChange({ ...values, label: event.target.value })}
              className={INPUT_CLASS}
            />
            <FieldError id={ids.labelError} message={errors.label} />
          </>
        ) : null}
      </div>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit">Review</Button>
      </div>
    </form>
  )
}

/** Names the Production_Org, Sandbox_Name, and license type before anything starts (R10.5). */
export function CreateSandboxConfirm({
  productionLabel,
  values,
  isSubmitting,
  error,
  onBack,
  onConfirm,
}: {
  productionLabel: string
  values: SandboxFormValues
  isSubmitting: boolean
  error: unknown
  onBack: () => void
  onConfirm: () => void
}) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">
        Create the {SANDBOX_LICENSE_LABELS[values.licenseType]} sandbox{' '}
        <span className="font-mono font-medium">{values.name}</span> from{' '}
        <span className="font-medium">{productionLabel}</span>?
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 rounded-lg border p-3 text-xs">
        <dt className="text-muted-foreground">Production org</dt>
        <dd className="truncate">{productionLabel}</dd>
        <dt className="text-muted-foreground">Sandbox name</dt>
        <dd className="font-mono">{values.name}</dd>
        <dt className="text-muted-foreground">License type</dt>
        <dd>{SANDBOX_LICENSE_LABELS[values.licenseType]}</dd>
        {values.sourceSandboxName ? (
          <>
            <dt className="text-muted-foreground">Clone from</dt>
            <dd className="font-mono">{values.sourceSandboxName}</dd>
          </>
        ) : null}
        {values.alias ? (
          <>
            <dt className="text-muted-foreground">Alias</dt>
            <dd className="font-mono">{values.alias}</dd>
          </>
        ) : null}
        {values.saveAsEnvironment ? (
          <>
            <dt className="text-muted-foreground">Environment</dt>
            <dd>{values.label.trim()}</dd>
          </>
        ) : null}
      </dl>
      <p className="text-xs text-muted-foreground">The sandbox uses one of the production org&apos;s sandbox licenses.</p>
      {error ? <ErrorNotice error={error} fallback="Could not start the sandbox creation." /> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" disabled={isSubmitting} onClick={onBack}>
          Back
        </Button>
        <Button disabled={isSubmitting} onClick={onConfirm}>
          {isSubmitting ? 'Starting…' : 'Create sandbox'}
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Refresh and delete dialogs (R11.1, R11.5, R11.7, R11.9, R11.11)

function SandboxActionDialog({
  target,
  productionOrg,
  onClose,
  onStarted,
  onReconnected,
}: {
  target: ActionTarget | null
  productionOrg: string
  onClose: () => void
  onStarted: (action: SandboxAction, name: string) => Promise<void>
  onReconnected: () => Promise<void>
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {target?.action === 'delete' ? 'Delete' : 'Refresh'} sandbox {target?.row.name}
          </DialogTitle>
          <DialogDescription>Type the sandbox name to confirm.</DialogDescription>
        </DialogHeader>
        {target ? (
          <SandboxActionContainer
            key={`${target.action}:${target.row.name}`}
            target={target}
            productionOrg={productionOrg}
            onClose={onClose}
            onStarted={onStarted}
            onReconnected={onReconnected}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function SandboxActionContainer({
  target,
  productionOrg,
  onClose,
  onStarted,
  onReconnected,
}: {
  target: ActionTarget
  productionOrg: string
  onClose: () => void
  onStarted: (action: SandboxAction, name: string) => Promise<void>
  onReconnected: () => Promise<void>
}) {
  const { action, row } = target
  const [typed, setTyped] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const serverNotAuthorized = error instanceof ApiRequestError && error.code === 'sandbox_not_authorized'
  // R11.7: a deletion needs the sandbox authorized in the Salesforce_CLI.
  const reconnect =
    action === 'delete' && (row.username === null || serverNotAuthorized) ? sandboxReconnect(productionOrg, row.name) : null

  async function submit() {
    // R11.9: nothing is sent unless the typed name matches exactly.
    if (!isTypedNameConfirmed(typed, row.name)) return
    setIsSubmitting(true)
    setError(null)
    try {
      await requestJson<OrgOperation>(
        action === 'refresh' ? refreshSandboxEndpoint(row.name) : deleteSandboxEndpoint(row.name),
        { method: action === 'refresh' ? 'POST' : 'DELETE', body: JSON.stringify(sandboxActionBody(productionOrg, typed)) },
        action === 'refresh' ? 'Could not start the sandbox refresh.' : 'Could not start the sandbox deletion.',
      )
      await onStarted(action, row.name)
    } catch (caught) {
      setError(caught)
      setIsSubmitting(false)
    }
  }

  return (
    <SandboxActionForm
      action={action}
      name={row.name}
      typed={typed}
      isSubmitting={isSubmitting}
      error={serverNotAuthorized ? null : error}
      reconnect={reconnect}
      onTypedChange={setTyped}
      onSubmit={submit}
      onClose={onClose}
      onReconnected={async () => {
        setError(null)
        await onReconnected()
      }}
    />
  )
}

/**
 * The typed-confirmation form for a refresh or deletion. The confirm button
 * stays disabled until the typed text equals the Sandbox_Name exactly
 * (R11.1, R11.5, R11.9). A deletion of a sandbox that is not connected shows
 * why and a Reconnect button instead (R11.7). Salesforce errors are shown as
 * reported (R11.11).
 */
export function SandboxActionForm({
  action,
  name,
  typed,
  isSubmitting,
  error,
  reconnect,
  onTypedChange,
  onSubmit,
  onClose,
  onReconnected,
}: {
  action: SandboxAction
  name: string
  typed: string
  isSubmitting: boolean
  error: unknown
  /** Set when a deletion needs the sandbox connected first. */
  reconnect: { username: string; plan: ReconnectPlan } | null
  onTypedChange: (typed: string) => void
  onSubmit: () => void
  onClose: () => void
  onReconnected: () => Promise<void> | void
}) {
  const inputId = useId()
  const confirmed = isTypedNameConfirmed(typed, name)
  const verb = action === 'refresh' ? 'Refresh' : 'Delete'

  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
        {sandboxActionWarning(action, name)}
      </p>

      {reconnect ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
          <p>
            The sandbox {name} must be connected to the Salesforce CLI before it can be deleted. Reconnect it as{' '}
            <span className="font-mono text-xs">{reconnect.username}</span>.
          </p>
          <ReconnectButton
            plan={reconnect.plan}
            username={reconnect.username}
            label={name}
            onReconnected={onReconnected}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-xs font-medium">
            Type <span className="font-mono">{name}</span> to confirm
          </label>
          <input
            id={inputId}
            value={typed}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onTypedChange(event.target.value)}
            className={INPUT_CLASS}
          />
        </div>
      )}

      {error ? <ErrorNotice error={error} fallback={`Could not ${verb.toLowerCase()} the sandbox.`} /> : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={reconnect !== null || !confirmed || isSubmitting}>
          {isSubmitting ? 'Starting…' : `${verb} sandbox`}
        </Button>
      </div>
    </form>
  )
}
