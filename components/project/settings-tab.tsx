'use client'

import { GitBranch } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { IdentityPrompt, RemoteList } from '@/components/git-panel'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { StatusPill } from '@/components/ui/status-pill'
import { requestJson } from '@/lib/environments/settings-view'
import type { GitPanelData } from '@/lib/projects/git-view'
import { versionControlBadge } from '@/lib/projects/projects-view'
import type { LocalProjectView } from '@/lib/projects/registry'

const PANEL_CLASS = 'flex flex-col gap-3 rounded-lg border p-4'
const LINK_CLASS = 'w-fit rounded-md border px-3 py-1.5 text-sm underline-offset-4 hover:underline'

type VcBody = { kind: 'init'; identity?: { name: string; email: string } } | { kind: 'adopt' } | { kind: 'off' }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * The Settings tab: the project's label and folder, the Version_Control setting, the Remotes, and
 * the remove project action (R3.6). `git` is the Git panel data, present only with Version_Control.
 */
export function SettingsTab({
  project,
  available,
  git,
  onChanged,
  onRemoved,
}: {
  project: LocalProjectView
  available: boolean
  git: GitPanelData | null
  onChanged: () => void
  onRemoved: () => void
}) {
  const api = `/api/projects/${encodeURIComponent(project.id)}`
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsIdentity, setNeedsIdentity] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const remote = git?.remotes[0] ?? null

  async function setVersionControl(body: VcBody, fallback: string) {
    setBusy(true)
    setError(null)
    try {
      await requestJson(`${api}/vc`, { method: 'POST', body: JSON.stringify(body) }, fallback)
      setNeedsIdentity(false)
      onChanged()
    } catch (caught) {
      if (body.kind === 'init' && (caught as { code?: string }).code === 'identity_required') setNeedsIdentity(true)
      else setError(errorMessage(caught, fallback))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    setError(null)
    try {
      await requestJson(api, { method: 'DELETE' }, 'Could not remove the project.')
      setConfirmingRemove(false)
      onRemoved()
    } catch (caught) {
      setConfirmingRemove(false)
      setError(errorMessage(caught, 'Could not remove the project.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Project" data-slot="settings-project-panel" className={PANEL_CLASS}>
        <h3 className="text-sm font-semibold">Project</h3>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-y-3">
          <dt className="text-muted-foreground">Label</dt>
          <dd className="truncate">{project.label}</dd>
          <dt className="text-muted-foreground">Project folder</dt>
          <dd className="truncate font-mono text-xs leading-5" title={project.root}>
            {project.root}
          </dd>
          <dt className="text-muted-foreground">Default package directory</dt>
          <dd className="truncate font-mono text-xs leading-5">{project.defaultPackageDir}</dd>
          <dt className="text-muted-foreground">Version control</dt>
          <dd>
            <StatusPill tone={project.versionControl ? 'info' : 'neutral'} icon={GitBranch}>
              {versionControlBadge(project.versionControl)}
            </StatusPill>
          </dd>
          {project.versionControl ? (
            <>
              <dt className="text-muted-foreground">Branch</dt>
              <dd className="truncate font-mono text-xs leading-5">{git?.currentBranch ?? '—'}</dd>
              <dt className="text-muted-foreground">Remote</dt>
              <dd className="truncate font-mono text-xs leading-5" title={remote?.fetchUrl ?? undefined}>
                {git ? (remote ? [remote.name, remote.fetchUrl].filter(Boolean).join(' · ') : 'None') : '—'}
              </dd>
            </>
          ) : null}
        </dl>
      </section>

      <section aria-label="Version control" data-slot="settings-vc-panel" className={PANEL_CLASS}>
        <h3 className="text-sm font-semibold">Version control</h3>
        {project.versionControl ? (
          <>
            <p className="text-sm text-muted-foreground">
              Turning version control off hides the Git, User stories, and Pipeline tabs. The repository stays on disk.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void setVersionControl({ kind: 'off' }, 'Could not turn off version control.')}
              >
                Turn off Git
              </Button>
              <Link href={`/projects/${encodeURIComponent(project.id)}/pipeline/setup`} className={LINK_CLASS}>
                Pipeline setup
              </Link>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Initialize a new Git repository in the project folder, or adopt the one already there.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !available}
                onClick={() => void setVersionControl({ kind: 'init' }, 'Could not initialize Git.')}
              >
                Initialize Git
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !available}
                onClick={() => void setVersionControl({ kind: 'adopt' }, 'Could not adopt the Git repository.')}
              >
                Adopt existing repo
              </Button>
            </div>
            {needsIdentity ? (
              <IdentityPrompt
                message="Git needs a name and email for the first commit. Enter them to continue."
                disabled={busy}
                onSubmit={(identity) => void setVersionControl({ kind: 'init', identity }, 'Could not initialize Git.')}
              />
            ) : null}
          </>
        )}
      </section>

      <section aria-label="Remote" data-slot="settings-remote-panel" className={PANEL_CLASS}>
        <h3 className="text-sm font-semibold">Remote</h3>
        {!project.versionControl ? (
          <p className="text-sm text-muted-foreground">Turn on version control to use a Remote.</p>
        ) : git ? (
          <>
            <RemoteList remotes={git.remotes} />
            <p className="text-xs text-muted-foreground">
              Remotes come from the repository&apos;s Git configuration. Fetch, pull, and push from the Git tab.
            </p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Loading Remotes…</p>
        )}
      </section>

      <section aria-label="Remove project" data-slot="settings-remove-panel" className={PANEL_CLASS}>
        <h3 className="text-sm font-semibold">Remove project</h3>
        <p className="text-sm text-muted-foreground">
          OpenDeployer forgets this project. The folder and its files, including any Git history, stay on disk.
        </p>
        <div>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => setConfirmingRemove(true)}>
            Remove project
          </Button>
        </div>
      </section>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <Dialog open={confirmingRemove} onOpenChange={setConfirmingRemove}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {project.label}?</DialogTitle>
            <DialogDescription>
              OpenDeployer forgets this project. The folder and its files, including any Git history, stay on disk.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
              Remove
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
