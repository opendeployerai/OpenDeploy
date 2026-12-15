import type { ReactNode } from 'react'
import { ApiRequestError, cliErrorTitle, requestJson } from '@/lib/environments/settings-view'
import { cn } from '@/lib/utils'

/** Text input style shared by the Orgs_Screen forms (same as the environment settings screen). */
export const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

export function fetchApi<T>(url: string): Promise<T> {
  return requestJson<T>(url, {}, 'Could not load data from OpenDeployer.')
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

type BadgeTone = 'neutral' | 'primary' | 'warning' | 'destructive'

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'border-border text-muted-foreground',
  primary: 'border-primary/40 bg-primary/10 text-primary',
  warning: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
  destructive: 'border-destructive/40 bg-destructive/10 text-destructive',
}

/** A small label next to an org, such as "Dev Hub" or "Expired". */
export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[0.7rem] font-medium whitespace-nowrap',
        BADGE_TONES[tone],
      )}
    >
      {children}
    </span>
  )
}

/** An API or CLI error, with the CLI install link when the server sent one. */
export function ErrorNotice({ error, fallback }: { error: unknown; fallback: string }) {
  const message = errorMessage(error, fallback)
  const apiError = error instanceof ApiRequestError ? error : null
  const title = cliErrorTitle(apiError?.code ?? null)
  return (
    <div role="alert" className="flex flex-col gap-1 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
      {title ? <p className="font-medium text-destructive">{title}</p> : null}
      <p className={cn(!title && 'text-destructive')}>{message}</p>
      {apiError?.installUrl ? (
        <a
          href={apiError.installUrl}
          target="_blank"
          rel="noreferrer"
          className="w-fit text-primary underline-offset-4 hover:underline"
        >
          Install the Salesforce CLI
        </a>
      ) : null}
    </div>
  )
}

/** Heading and description for one Orgs_Screen section. */
export function SectionHeader({
  id,
  title,
  description,
  actions,
}: {
  id: string
  title: string
  description: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-sm font-medium">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  )
}
