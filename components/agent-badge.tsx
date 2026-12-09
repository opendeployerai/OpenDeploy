import type { StartedByView } from '@/lib/agent/origins'
import { cn } from '@/lib/utils'

/** The label text: "Agent · <client name>" (R25.5). */
export function agentBadgeText(origin: { client: string }): string {
  const name = origin.client.trim()
  return name === '' ? 'Agent' : `Agent · ${name}`
}

/**
 * Marks a deployment, Promotion, or User_Story an Agent created (R25.5).
 * Renders nothing for a record the Local_User created. The client name is
 * rendered as text, so React escapes it.
 */
export function AgentBadge({ startedBy, className }: { startedBy: StartedByView | undefined; className?: string }) {
  if (!startedBy || startedBy.kind !== 'agent') return null
  const text = agentBadgeText(startedBy)
  return (
    <span
      data-testid="agent-badge"
      title={startedBy.version ? `${text} ${startedBy.version}` : text}
      className={cn(
        'inline-flex w-fit max-w-64 shrink-0 items-center truncate rounded-md border border-violet-500/40 bg-violet-500/10 px-2 py-0.5 text-xs font-medium text-violet-700 dark:text-violet-300',
        className,
      )}
    >
      {text}
    </span>
  )
}
