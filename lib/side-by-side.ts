import type { DiffLine } from './line-diff'

export type SideBySideCell = {
  lineNumber: number
  text: string
  kind: DiffLine['kind']
}

export type SideBySideRow = {
  left: SideBySideCell | null
  right: SideBySideCell | null
}

// Pairs each run of removed and added lines into one row so the two sides line up.
export function toSideBySideRows(lines: DiffLine[]): SideBySideRow[] {
  const rows: SideBySideRow[] = []
  let leftLineNumber = 0
  let rightLineNumber = 0
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    if (line.kind === 'same') {
      leftLineNumber += 1
      rightLineNumber += 1
      rows.push({
        left: { lineNumber: leftLineNumber, text: line.text, kind: 'same' },
        right: { lineNumber: rightLineNumber, text: line.text, kind: 'same' },
      })
      index += 1
      continue
    }

    const removed: string[] = []
    const added: string[] = []
    while (index < lines.length && lines[index].kind !== 'same') {
      const changed = lines[index]
      if (changed.kind === 'removed') {
        removed.push(changed.text)
      } else {
        added.push(changed.text)
      }
      index += 1
    }

    const rowCount = Math.max(removed.length, added.length)
    for (let offset = 0; offset < rowCount; offset += 1) {
      const leftText = removed[offset]
      const rightText = added[offset]

      if (leftText !== undefined) leftLineNumber += 1
      if (rightText !== undefined) rightLineNumber += 1

      rows.push({
        left:
          leftText === undefined
            ? null
            : { lineNumber: leftLineNumber, text: leftText, kind: 'removed' },
        right:
          rightText === undefined
            ? null
            : { lineNumber: rightLineNumber, text: rightText, kind: 'added' },
      })
    }
  }

  return rows
}
