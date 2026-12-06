import type { DiffLine } from '@/lib/line-diff'
import { cn } from '@/lib/utils'

const LINE_PREFIX = {
  same: ' ',
  added: '+',
  removed: '-',
} as const

const LINE_CLASS = {
  same: 'text-muted-foreground',
  added: 'bg-muted text-foreground',
  removed: 'bg-destructive/10 text-destructive',
} as const

type ChangeDiffViewProps = {
  lines: DiffLine[]
}

export function ChangeDiffView({ lines }: ChangeDiffViewProps) {
  const changedCount = lines.filter((line) => line.kind !== 'same').length

  return (
    <details className="rounded-md border">
      <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground">
        View differences ({changedCount} changed {changedCount === 1 ? 'line' : 'lines'})
      </summary>
      <pre className="overflow-x-auto border-t py-2 font-mono text-xs leading-relaxed">
        {lines.map((line, index) => (
          <span
            key={index}
            className={cn('block px-3 whitespace-pre', LINE_CLASS[line.kind])}
          >
            {LINE_PREFIX[line.kind]} {line.text}
          </span>
        ))}
      </pre>
    </details>
  )
}
