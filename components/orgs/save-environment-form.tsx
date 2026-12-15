'use client'

import { useId, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import { ENVIRONMENTS_ENDPOINT } from '@/lib/orgs/screen-view'
import { errorMessage, INPUT_CLASS } from './shared'

/**
 * Saves an Authorized_Org as an Environment with a label (R1.12). After a save
 * the form shows the saved label; `onSaved` lets the caller reload its lists.
 */
export function SaveEnvironmentForm({
  username,
  defaultLabel,
  savedLabel = null,
  onSaved,
}: {
  username: string
  defaultLabel: string
  /** Label of the Environment already saved for this org, if any. */
  savedLabel?: string | null
  onSaved: (label: string) => Promise<void> | void
}) {
  const inputId = useId()
  const errorId = useId()
  const [label, setLabel] = useState(defaultLabel)
  const [saved, setSaved] = useState<string | null>(savedLabel)
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  async function save(event: FormEvent) {
    event.preventDefault()
    setIsSaving(true)
    setError(null)
    try {
      await requestJson(
        ENVIRONMENTS_ENDPOINT,
        { method: 'POST', body: JSON.stringify({ username, label }) },
        'Could not save the environment.',
      )
      setSaved(label)
      await onSaved(label)
    } catch (caught) {
      setError(errorMessage(caught, 'Could not save the environment.'))
    } finally {
      setIsSaving(false)
    }
  }

  if (saved !== null) {
    return (
      <p className="text-sm">
        Saved as environment <span className="font-medium">{saved}</span>.
      </p>
    )
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-medium">
        Environment label
      </label>
      <div className="flex gap-2">
        <input
          id={inputId}
          value={label}
          placeholder="e.g. QA"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setLabel(event.target.value)}
          className={INPUT_CLASS}
        />
        <Button type="submit" size="sm" className="h-8 shrink-0" disabled={isSaving}>
          {isSaving ? 'Saving…' : 'Save as environment'}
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
