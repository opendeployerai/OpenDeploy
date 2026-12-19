'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import type { DeploymentResource } from '@/lib/deployments/view'
import { defaultPair, selectableOr, sortByPosition } from '@/lib/environments/pipeline'
import { readErrorMessage } from '@/lib/fetch-json'
import { EnvironmentStep } from './environment-step'
import { OrgDetailStatus } from './org-detail-status'
import { ENVIRONMENT_SETTINGS_PATH, useEnvironments } from './use-environments'

const INPUT_CLASS =
  'h-9 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const NAME_MAX_LENGTH = 80

export function NewDeploymentDialog() {
  const router = useRouter()
  const nameId = useId()
  const [isOpen, setIsOpen] = useState(false)
  const { environments: loaded, view, refresh } = useEnvironments()
  const [chosenSource, setSource] = useState<string | null>(null)
  const [chosenTarget, setTarget] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  // Only saved, active Environments are offered (Req 6.5). A choice that is no
  // longer available falls back to the default pair.
  const environments = loaded ? sortByPosition(loaded) : []
  const defaults = defaultPair(environments)
  const source = selectableOr(chosenSource, environments, defaults.source)
  const target = selectableOr(chosenTarget, environments, defaults.target)
  const labelOf = (id: string | null) =>
    environments.find((environment) => environment.id === id)?.label ?? ''

  const defaultName =
    source && target ? `${labelOf(source)} to ${labelOf(target)}` : 'New deployment'
  const canContinue =
    source !== null && target !== null && source !== target && !isSubmitting

  function handleOpenChange(open: boolean) {
    setIsOpen(open)
    if (open) return
    setName('')
    setError(null)
  }

  async function handleContinue() {
    if (source === null || target === null) return
    setIsSubmitting(true)
    setError(null)
    try {
      const response = await fetch('/api/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim() || defaultName,
          sourceEnvId: source,
          targetEnvId: target,
        }),
      })

      if (!response.ok) {
        setError(await readErrorMessage(response, 'Could not create the deployment.'))
        return
      }

      const { deployment } = (await response.json()) as { deployment: DeploymentResource }
      handleOpenChange(false)
      router.push(`/deployments/${deployment.id}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button />}>New deployment</DialogTrigger>

      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New deployment</DialogTitle>
          <DialogDescription>
            Name the deployment and choose the environments it moves between.
          </DialogDescription>
        </DialogHeader>

        <OrgDetailStatus view={view} onRefresh={refresh} label="environments" />

        {loaded === null ? (
          // A failure with nothing loaded is shown by OrgDetailStatus with a Retry control (R7.3).
          view.kind === 'error' ? null : <p className="text-sm text-muted-foreground">Loading environments…</p>
        ) : environments.length === 0 ? (
          <div className="flex flex-col gap-2 text-sm">
            <p className="text-muted-foreground">
              No environments are saved yet. Save at least two authorized orgs to create a
              deployment.
            </p>
            <Link
              href={ENVIRONMENT_SETTINGS_PATH}
              className="w-fit underline underline-offset-4"
              onClick={() => handleOpenChange(false)}
            >
              Set up environments
            </Link>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <EnvironmentStep
              environments={environments}
              source={source}
              target={target}
              onSourceChange={setSource}
              onTargetChange={setTarget}
            />

            <div className="flex flex-col gap-1.5">
              <label htmlFor={nameId} className="text-sm font-medium">
                Deployment name
              </label>
              <input
                id={nameId}
                value={name}
                maxLength={NAME_MAX_LENGTH}
                placeholder={defaultName}
                onChange={(event) => setName(event.target.value)}
                className={INPUT_CLASS}
              />
            </div>
          </div>
        )}

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <Button disabled={!canContinue} onClick={handleContinue}>
            {isSubmitting ? 'Creating…' : 'Select changes'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
