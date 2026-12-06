'use client'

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
import {
  getEnvironmentLabel,
  type DeploymentView,
  type EnvironmentId,
} from '@/lib/deployment-types'
import { readErrorMessage } from '@/lib/fetch-json'
import { EnvironmentStep } from './environment-step'

const INPUT_CLASS =
  'h-9 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

const NAME_MAX_LENGTH = 80

export function NewDeploymentDialog() {
  const router = useRouter()
  const nameId = useId()
  const [isOpen, setIsOpen] = useState(false)
  const [source, setSource] = useState<EnvironmentId>('dev')
  const [target, setTarget] = useState<EnvironmentId>('qa')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  const defaultName = `${getEnvironmentLabel(source)} to ${getEnvironmentLabel(target)}`
  const canContinue = source !== target && !isSubmitting

  function handleOpenChange(open: boolean) {
    setIsOpen(open)
    if (open) return
    setName('')
    setError(null)
  }

  async function handleContinue() {
    setIsSubmitting(true)
    setError(null)
    try {
      const response = await fetch('/api/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim() || defaultName,
          source,
          target,
        }),
      })

      if (!response.ok) {
        setError(await readErrorMessage(response, 'Could not create the deployment.'))
        return
      }

      const { deployment } = (await response.json()) as { deployment: DeploymentView }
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

        <div className="flex flex-col gap-4">
          <EnvironmentStep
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
