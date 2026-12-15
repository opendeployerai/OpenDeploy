'use client'

import { useId, useState, type FormEvent } from 'react'
import { ErrorNotice, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { comparisonCopyEndpoint, typedLabelMatches } from '@/lib/data-migration/compare-view'
import { requestDataJson } from '@/lib/data-migration/screen-view'
import type { MigrationRun } from '@/lib/data-migration/types'

const COPY_FALLBACK = 'Could not start copying the missing records.'

/**
 * Confirms "Copy missing records" (R16.1). The run loads only the records
 * found only in the source, with the plan's rules and safety checks (R16.2,
 * R16.5). A production target needs its label typed exactly (R13.2).
 */
export function CopyMissingDialog({
  open,
  onOpenChange,
  comparisonId,
  count,
  sourceLabel,
  targetLabel,
  requiresTypedLabel,
  onStarted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  comparisonId: string
  /** Records only in the source, over every object. */
  count: number
  sourceLabel: string | null
  targetLabel: string | null
  requiresTypedLabel: boolean
  onStarted: (run: MigrationRun) => void
}) {
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [isStarting, setIsStarting] = useState(false)

  function close(next: boolean) {
    if (!next) {
      setTyped('')
      setError(null)
    }
    onOpenChange(next)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (requiresTypedLabel && !typedLabelMatches(typed, targetLabel)) return
    setError(null)
    setIsStarting(true)
    try {
      const run = await requestDataJson<MigrationRun>(
        comparisonCopyEndpoint(comparisonId),
        { method: 'POST', body: JSON.stringify(requiresTypedLabel ? { typedLabel: typed } : {}) },
        COPY_FALLBACK,
      )
      close(false)
      onStarted(run)
    } catch (caught) {
      setError(caught)
    } finally {
      setIsStarting(false)
    }
  }

  const target = targetLabel ?? 'the target org'
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Copy missing records?</DialogTitle>
          <DialogDescription>
            {count} {count === 1 ? 'record' : 'records'} found only in {sourceLabel ?? 'the source org'} will be created
            in {target}. The plan&apos;s masking and lookup rules apply, and records matched by the comparison are added
            to the ID map first so copied children can point to them.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3">
          {requiresTypedLabel ? (
            <TypedLabelInput label={targetLabel} value={typed} onChange={setTyped} disabled={isStarting} />
          ) : null}
          {error ? <ErrorNotice error={error} fallback={COPY_FALLBACK} /> : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button
              type="submit"
              variant={requiresTypedLabel ? 'destructive' : 'default'}
              disabled={isStarting || (requiresTypedLabel && !typedLabelMatches(typed, targetLabel))}
            >
              {isStarting ? 'Starting…' : 'Copy records'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The typed confirmation for a Production_Environment target: the Local_User
 * types the Environment's label exactly (R13.2). Kept local to the Compare
 * tab so it does not depend on the run panel's dialog.
 */
export function TypedLabelInput({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string | null
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const id = useId()
  const hintId = useId()
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium">
        The target is a production org. Type <span className="font-mono">{label ?? ''}</span> to confirm.
      </label>
      <input
        id={id}
        value={value}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled || label === null}
        aria-describedby={hintId}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT_CLASS}
      />
      <p id={hintId} className="text-xs text-muted-foreground">
        The label must match exactly, including capital letters.
      </p>
    </div>
  )
}
