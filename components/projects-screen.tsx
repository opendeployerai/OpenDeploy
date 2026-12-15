'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent } from 'react'
import useSWR from 'swr'
import { Plus } from 'lucide-react'
import { ApprovalsLink } from '@/components/approvals-link'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { requestJson } from '@/lib/environments/settings-view'
import {
  ADD_PROJECT_KIND_LABELS,
  availabilityBadge,
  buildAddProjectBody,
  versionControlBadge,
  type AddProjectKind,
} from '@/lib/projects/projects-view'
import type { LocalProjectView } from '@/lib/projects/registry'
import { cn } from '@/lib/utils'

const PROJECTS_ENDPOINT = '/api/projects'
const DASHBOARD_PATH = '/dashboard'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

type ProjectsResponse = { projects: LocalProjectView[] }

function fetchProjects(url: string): Promise<ProjectsResponse> {
  return requestJson<ProjectsResponse>(url, {}, 'Could not load projects from OpenDeployer.')
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function ProjectsScreen() {
  const { data, error, isLoading, mutate } = useSWR<ProjectsResponse>(PROJECTS_ENDPOINT, fetchProjects)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<LocalProjectView | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  async function confirmRemove() {
    if (!removing) return
    setActionError(null)
    try {
      await requestJson(
        `${PROJECTS_ENDPOINT}/${encodeURIComponent(removing.id)}`,
        { method: 'DELETE' },
        'Could not remove the project.',
      )
      setRemoving(null)
      await mutate()
    } catch (caught) {
      setRemoving(null)
      setActionError(errorMessage(caught, 'Could not remove the project.'))
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h1 className="text-xl font-semibold tracking-tight">Projects</h1>
              <p className="text-sm text-muted-foreground">
                Salesforce DX project folders on this computer. Removing a project never deletes its files.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <ApprovalsLink />
              <Button size="sm" onClick={() => setAdding(true)}>
                <Plus aria-hidden />
                Add project
              </Button>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 px-6 py-8 md:px-10">
        {actionError ? (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        ) : null}
        <ProjectsList
          projects={data?.projects ?? null}
          isLoading={isLoading}
          error={error ? errorMessage(error, 'Could not load projects from OpenDeployer.') : null}
          onChanged={() => mutate()}
          onRemove={setRemoving}
        />
      </main>

      <AddProjectDialog open={adding} onOpenChange={setAdding} onAdded={() => mutate()} />

      <Dialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.label}?</DialogTitle>
            <DialogDescription>
              OpenDeployer forgets this project. The folder and its files, including any Git history, stay on disk.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant="destructive" onClick={confirmRemove}>
              Remove
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The loading, error, empty, and populated states of the list. */
export function ProjectsList({
  projects,
  isLoading,
  error,
  onChanged,
  onRemove,
}: {
  projects: readonly LocalProjectView[] | null
  isLoading: boolean
  error: string | null
  onChanged: () => void
  onRemove: (project: LocalProjectView) => void
}) {
  return (
    <section aria-labelledby="projects-heading" className="flex flex-col gap-3">
      <h2 id="projects-heading" className="sr-only">
        Registered projects
      </h2>
      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {isLoading && !projects ? <p className="text-sm text-muted-foreground">Loading projects…</p> : null}
      {projects && projects.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No projects yet. Use Add project to create a new Salesforce DX project, register a folder you already have, or
          clone one from a Remote.
        </p>
      ) : null}
      {projects && projects.length > 0 ? (
        <ul className="divide-y rounded-lg border">
          {projects.map((project) => (
            <ProjectRow key={project.id} project={project} onChanged={onChanged} onRemove={() => onRemove(project)} />
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function ProjectRow({
  project,
  onChanged,
  onRemove,
}: {
  project: LocalProjectView
  onChanged: () => void
  onRemove: () => void
}) {
  const badge = availabilityBadge(project.availability)
  const hintId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsIdentity, setNeedsIdentity] = useState(false)

  async function setVersionControl(body: Record<string, unknown>, fallback: string): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await requestJson(`${PROJECTS_ENDPOINT}/${encodeURIComponent(project.id)}/vc`, { method: 'POST', body: JSON.stringify(body) }, fallback)
      setNeedsIdentity(false)
      onChanged()
      return true
    } catch (caught) {
      if (body.kind === 'init' && (caught as { code?: string }).code === 'identity_required') {
        setNeedsIdentity(true)
      } else {
        setError(errorMessage(caught, fallback))
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Link href={`/projects/${encodeURIComponent(project.id)}`} className="truncate text-sm font-medium underline-offset-4 hover:underline">
            {project.label}
          </Link>
          <span className="truncate font-mono text-xs text-muted-foreground" title={project.root}>
            {project.root}
          </span>
          <span className="truncate font-mono text-xs text-muted-foreground">
            Default package directory: {project.defaultPackageDir}
          </span>
        </div>

        <span
          className={cn('shrink-0 text-xs font-medium', badge.available ? 'text-muted-foreground' : 'text-destructive')}
          aria-describedby={badge.hint ? hintId : undefined}
        >
          {badge.text}
        </span>
        <span className="shrink-0 rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
          {versionControlBadge(project.versionControl)}
        </span>

        <div className="flex shrink-0 flex-wrap gap-1">
          {project.versionControl ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={`Turn off version control for ${project.label}`}
              onClick={() => setVersionControl({ kind: 'off' }, 'Could not turn off version control.')}
            >
              Turn off Git
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || !badge.available}
                aria-label={`Initialize Git for ${project.label}`}
                onClick={() => setVersionControl({ kind: 'init' }, 'Could not initialize Git.')}
              >
                Initialize Git
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || !badge.available}
                aria-label={`Adopt existing Git repository for ${project.label}`}
                onClick={() => setVersionControl({ kind: 'adopt' }, 'Could not adopt the Git repository.')}
              >
                Adopt existing repo
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" className="text-destructive" aria-label={`Remove ${project.label}`} onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>

      {badge.hint ? (
        <p id={hintId} className="text-xs text-destructive">
          {badge.hint} Its files are not touched. Restore the folder or remove the project.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {needsIdentity ? (
        <IdentityForm
          disabled={busy}
          onSubmit={(identity) => setVersionControl({ kind: 'init', identity }, 'Could not initialize Git.')}
        />
      ) : null}
    </li>
  )
}

/** Asks for the Git identity the first commit needs (R24.2). */
function IdentityForm({
  disabled,
  onSubmit,
}: {
  disabled: boolean
  onSubmit: (identity: { name: string; email: string }) => void
}) {
  const nameId = useId()
  const emailId = useId()
  const errorId = useId()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() === '') return setError('Enter your name.')
    if (!email.includes('@')) return setError('Enter a valid email address.')
    setError(null)
    onSubmit({ name: name.trim(), email: email.trim() })
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2 rounded-lg border p-3">
      <p className="text-sm">Git needs a name and email for the first commit. Enter them to continue.</p>
      <div className="flex flex-wrap gap-2">
        <label htmlFor={nameId} className="sr-only">
          Git user name
        </label>
        <input
          id={nameId}
          value={name}
          placeholder="Name"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setName(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-56')}
        />
        <label htmlFor={emailId} className="sr-only">
          Git user email
        </label>
        <input
          id={emailId}
          type="email"
          value={email}
          placeholder="Email"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setEmail(event.target.value)}
          className={cn(INPUT_CLASS, 'max-w-56')}
        />
        <Button type="submit" size="sm" disabled={disabled}>
          Save and initialize
        </Button>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}

function AddProjectDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdded: () => void
}) {
  const ids = useId()
  const [kind, setKind] = useState<AddProjectKind>('create')
  const [label, setLabel] = useState('')
  const [path, setPath] = useState('')
  const [remoteUrl, setRemoteUrl] = useState('')
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  function reset() {
    setLabel('')
    setPath('')
    setRemoteUrl('')
    setFieldError(null)
    setError(null)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const checked = buildAddProjectBody({ kind, label, path, remoteUrl })
    if (!checked.ok) {
      setFieldError({ field: checked.field, message: checked.message })
      return
    }
    setFieldError(null)
    setIsSaving(true)
    try {
      await requestJson(
        PROJECTS_ENDPOINT,
        { method: 'POST', body: JSON.stringify(checked.body) },
        'Could not add the project.',
      )
      reset()
      onOpenChange(false)
      onAdded()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not add the project.'))
    } finally {
      setIsSaving(false)
    }
  }

  const labelId = `${ids}-label`
  const pathId = `${ids}-path`
  const remoteId = `${ids}-remote`
  const errorFor = (field: string) => (fieldError?.field === field ? fieldError.message : null)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add project</DialogTitle>
          <DialogDescription>
            Create a new Salesforce DX project, register an existing folder, or clone one from a Remote.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          <fieldset className="flex flex-wrap gap-4">
            <legend className="sr-only">How to add the project</legend>
            {(Object.keys(ADD_PROJECT_KIND_LABELS) as AddProjectKind[]).map((option) => (
              <label key={option} className="flex items-center gap-1.5 text-sm">
                <input
                  type="radio"
                  name={`${ids}-kind`}
                  checked={kind === option}
                  onChange={() => {
                    setKind(option)
                    setFieldError(null)
                  }}
                />
                {ADD_PROJECT_KIND_LABELS[option]}
              </label>
            ))}
          </fieldset>

          <Field id={labelId} label="Label" value={label} onChange={setLabel} error={errorFor('label')} />
          <Field
            id={pathId}
            label={kind === 'register' ? 'Project folder' : 'Parent folder'}
            value={path}
            onChange={setPath}
            error={errorFor('path')}
            placeholder={kind === 'register' ? 'C:\\work\\my-project' : 'C:\\work'}
          />
          {kind === 'clone' ? (
            <Field id={remoteId} label="Remote URL" value={remoteUrl} onChange={setRemoteUrl} error={errorFor('remoteUrl')} />
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="submit" disabled={isSaving}>
              {isSaving ? 'Adding…' : 'Add project'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Field({
  id,
  label,
  value,
  onChange,
  error,
  placeholder,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  error: string | null
  placeholder?: string
}) {
  const errorId = `${id}-error`
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      <input
        id={id}
        value={value}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      />
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
