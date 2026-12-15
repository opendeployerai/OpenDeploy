'use client'

import { useId, useState, type ReactNode } from 'react'
import { ErrorNotice, INPUT_CLASS } from '@/components/orgs/shared'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { typedLabelMatches } from '@/lib/data-migration/run-panel-view'

export type ConfirmActionDialogProps = {
  title: string
  description: ReactNode
  /** Extra content above the typed-label field, such as the Rollback preview. */
  children?: ReactNode
  /** The Production_Environment label the Local_User must type, or `null` when none is needed (R13.2). */
  requiredLabel: string | null
  confirmText: string
  busyText: string
  busy: boolean
  error: unknown
  errorFallback: string
  /** Disables the confirm button, for example while the preview loads. */
  confirmDisabled?: boolean
  /** Gets the typed label, or `null` when none was required. */
  onConfirm: (typedLabel: string | null) => void
  onClose: () => void
}

/**
 * A confirmation for a Migration_Run, Retry_Run, or Rollback. For a
 * Production_Environment target the confirm button stays disabled until the
 * typed text equals the target label exactly, including capitals and spaces
 * (R13.2, R13.3), as on the deployment review screen. The server checks the
 * label again.
 */
export function ConfirmActionDialog({
  title,
  description,
  children,
  requiredLabel,
  confirmText,
  busyText,
  busy,
  error,
  errorFallback,
  confirmDisabled = false,
  onConfirm,
  onClose,
}: ConfirmActionDialogProps) {
  const inputId = useId()
  const [typed, setTyped] = useState('')
  const needsLabel = requiredLabel !== null
  const matches = !needsLabel || typedLabelMatches(typed, requiredLabel)
  const mismatch = needsLabel && typed !== '' && !matches

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!matches || confirmDisabled || busy) return
            onConfirm(needsLabel ? typed : null)
          }}
        >
          {children}
          {needsLabel ? (
            <div className="flex flex-col gap-1">
              <label htmlFor={inputId} className="text-xs text-muted-foreground">
                {requiredLabel} is a production org. Type <strong className="font-mono text-foreground">{requiredLabel}</strong> to
                confirm.
              </label>
              <input
                id={inputId}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                aria-invalid={mismatch ? true : undefined}
                className={`${INPUT_CLASS} font-mono`}
              />
              {mismatch ? (
                <p className="text-xs text-muted-foreground">
                  The label must match {requiredLabel} exactly, including capitals and spaces.
                </p>
              ) : null}
            </div>
          ) : null}
          {error ? <ErrorNotice error={error} fallback={errorFallback} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={!matches || confirmDisabled || busy}>
              {busy ? busyText : confirmText}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
