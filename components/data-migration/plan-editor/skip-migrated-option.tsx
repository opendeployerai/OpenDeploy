'use client'

export type SkipMigratedOptionProps = {
  id: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}

/** The "Skip migrated records" run option of a plan (R11.2), on for new plans (R11.5). */
export function SkipMigratedOption({ id, checked, disabled, onChange }: SkipMigratedOptionProps) {
  const hintId = `${id}-hint`
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-4" data-slot="skip-migrated-option">
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={hintId}
          onChange={(event) => onChange(event.target.checked)}
        />
        <label htmlFor={id} className="text-sm font-medium">
          Skip migrated records
        </label>
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        Each run leaves out source records that an earlier run already copied between these two orgs, if they still exist in the target org.
      </p>
    </div>
  )
}
