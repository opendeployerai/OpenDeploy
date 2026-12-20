import * as React from "react"
import type { LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * Tones for a StatusPill. They map to the existing color tokens:
 * - `success`: available, added, retrieve succeeded
 * - `warning`: running, attention needed (the amber used elsewhere in the app)
 * - `danger`: unavailable, deleted, retrieve failed
 * - `info`: Version_Control on, other neutral-positive states
 * - `neutral`: modified, off, unknown
 */
export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral"

const TONE_CLASSES: Record<StatusTone, string> = {
  success: "border-success/40 bg-success/10 text-success",
  warning:
    "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  danger: "border-destructive/40 bg-destructive/10 text-destructive",
  info: "border-primary/30 bg-primary/10 text-primary",
  neutral: "border-border bg-muted text-muted-foreground",
}

const DOT_CLASSES: Record<StatusTone, string> = {
  success: "bg-success",
  warning: "bg-amber-500",
  danger: "bg-destructive",
  info: "bg-primary",
  neutral: "bg-muted-foreground",
}

export type StatusPillProps = Omit<React.ComponentProps<"span">, "children"> & {
  tone?: StatusTone
  /** An icon shown before the label. It is hidden from assistive technology. */
  icon?: LucideIcon
  /** Shows a small colored dot before the label (ignored when `icon` is set). */
  dot?: boolean
  /** Spins the icon, for in-progress states. */
  spin?: boolean
  children: React.ReactNode
}

/**
 * A small rounded label for a status. It is not interactive; wrap it in a
 * button or link when it needs to be (those carry their own focus ring).
 */
function StatusPill({
  tone = "neutral",
  icon: Icon,
  dot = false,
  spin = false,
  className,
  children,
  ...props
}: StatusPillProps) {
  return (
    <span
      data-slot="status-pill"
      data-tone={tone}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-medium whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
        TONE_CLASSES[tone],
        className
      )}
      {...props}
    >
      {Icon ? (
        <Icon aria-hidden="true" className={cn(spin && "animate-spin")} />
      ) : dot ? (
        <span
          aria-hidden="true"
          className={cn("size-1.5 rounded-full", DOT_CLASSES[tone])}
        />
      ) : null}
      {children}
    </span>
  )
}

export { StatusPill }
