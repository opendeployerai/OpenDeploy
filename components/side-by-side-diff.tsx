import type { SideBySideCell, SideBySideRow } from '@/lib/side-by-side'
import { cn } from '@/lib/utils'

const CELL_TONE = {
  same: '',
  added: 'bg-success/10',
  removed: 'bg-destructive/10',
} as const

type SideBySideDiffProps = {
  rows: SideBySideRow[]
  leftLabel: string
  rightLabel: string
}

export function SideBySideDiff({ rows, leftLabel, rightLabel }: SideBySideDiffProps) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-[40rem] border-collapse font-mono text-xs leading-relaxed">
        <caption className="sr-only">{`Differences between ${leftLabel} and ${rightLabel}`}</caption>
        <thead className="bg-muted/50 font-sans text-muted-foreground">
          <tr>
            <th scope="col" colSpan={2} className="px-3 py-2 text-left font-medium">
              {leftLabel}
            </th>
            <th scope="col" colSpan={2} className="border-l px-3 py-2 text-left font-medium">
              {rightLabel}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              <DiffCell cell={row.left} />
              <DiffCell cell={row.right} divided />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

type DiffCellProps = {
  cell: SideBySideCell | null
  divided?: boolean
}

function DiffCell({ cell, divided = false }: DiffCellProps) {
  if (!cell) {
    return (
      <>
        <td className={cn('w-12 bg-muted/40', divided && 'border-l')} />
        <td className="bg-muted/40" />
      </>
    )
  }

  return (
    <>
      <td
        className={cn(
          'w-12 select-none px-2 text-right tabular-nums text-muted-foreground',
          CELL_TONE[cell.kind],
          divided && 'border-l',
        )}
      >
        {cell.lineNumber}
      </td>
      <td
        className={cn(
          'whitespace-pre px-3',
          cell.kind === 'same' ? 'text-muted-foreground' : 'text-foreground',
          CELL_TONE[cell.kind],
        )}
      >
        {cell.text || ' '}
      </td>
    </>
  )
}
