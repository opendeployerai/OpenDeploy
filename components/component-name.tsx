import { cn } from '@/lib/utils'

type NamespaceBadgeProps = {
  namespace: string
  className?: string
}

/** The Namespace of a component as a separate badge (pipeline-project-ux-and-org-tracking R6.3). */
export function NamespaceBadge({ namespace, className }: NamespaceBadgeProps) {
  return (
    <span
      data-slot="namespace-badge"
      aria-label={`Namespace ${namespace}`}
      className={cn(
        'inline-flex shrink-0 items-center rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium text-muted-foreground',
        className,
      )}
    >
      {namespace}
    </span>
  )
}

type ComponentNameProps = {
  /** The Display_Name: the full name without the namespace prefix. */
  displayName: string
  /** The component's Namespace, or null when it has none. */
  namespace: string | null
  /** The full name, shown in the tooltip. Defaults to the Display_Name. */
  fullName?: string
  className?: string
  /** Classes for the name text, such as `truncate text-sm font-medium`. */
  nameClassName?: string
}

/**
 * A component's Display_Name as the main text with its Namespace as a badge.
 * The full name is in the tooltip (R6.3). Selection, retrieval, and storage
 * keep the full `Type:FullName` id; this only changes what is shown (R6.5).
 */
export function ComponentName({ displayName, namespace, fullName, className, nameClassName }: ComponentNameProps) {
  const title = fullName ?? displayName
  return (
    <span data-slot="component-name" title={title} className={cn('flex min-w-0 items-center gap-1.5', className)}>
      {namespace ? <NamespaceBadge namespace={namespace} /> : null}
      <span className={cn('min-w-0 truncate', nameClassName)}>{displayName}</span>
      {title !== displayName ? <span className="sr-only">{`(full name ${title})`}</span> : null}
    </span>
  )
}
