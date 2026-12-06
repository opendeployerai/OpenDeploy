export type DiffLine = {
  kind: 'same' | 'added' | 'removed'
  text: string
}

// Longest-common-subsequence diff. Metadata bodies are small, so the quadratic table is fine.
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const rows = before.length
  const columns = after.length
  const lcs = Array.from({ length: rows + 1 }, () => new Array<number>(columns + 1).fill(0))

  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      lcs[i][j] =
        before[i] === after[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }

  const result: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < rows && j < columns) {
    if (before[i] === after[j]) {
      result.push({ kind: 'same', text: before[i] })
      i++
      j++
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      result.push({ kind: 'removed', text: before[i] })
      i++
    } else {
      result.push({ kind: 'added', text: after[j] })
      j++
    }
  }
  while (i < rows) {
    result.push({ kind: 'removed', text: before[i++] })
  }
  while (j < columns) {
    result.push({ kind: 'added', text: after[j++] })
  }

  return result
}
